#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Generate and validate unified multi-platform FerroOS OTA manifests.

Emits `zwrt-ota-manifest/v1` JSON that is 100% backward-compatible with
deployed `zte-ota` routers (`OtaManifest::parse` in `package/zte/zte-rs/crates/zte-ota/src/json.rs`)
while covering all FerroOS hardware platforms:
  - ZTE ZX279133 (`single_ubi_no_rescue` / `single_ubi_with_rescue` / `zxboot_concat_ubi`, `.bin`)
  - ZTE ZX279132 (`syzygy_dual_ubi_104m`, `.bin`, Syzygy anti-brick guard)
  - Realtek Taurus (`fitblk_single_ubi`, `*-sysupgrade.itb` strictly < 48 MiB)
  - MediaTek Filogic (`fit_sysupgrade` `.itb`, `emmc_gpt` `.bin`, `nand_sysupgrade` `.bin`)
  - Rockchip ARMv8 (`block_image_sd_emmc`, `*-sysupgrade.img.gz`)
  - Universal x86_64 (`block_image_efi`, `*-combined-efi.img.gz` / `*-combined.img.gz`)
"""

from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
import zlib

SCHEMA_VERSION = "zwrt-ota-manifest/v1"
DEFAULT_BASE_URL_TEMPLATE = "https://github.com/Heroicus/FerroOS/releases/download/{tag}"
VALID_CHANNELS = ("stable", "beta")

MAX_MANIFEST_BYTES = 256 * 1024
MAX_SIGNATURE_BYTES = 4096
DEFAULT_MAX_IMAGE_BYTES = 64 * 1024 * 1024  # Matches zte-ota/src/transport.rs MAX_IMAGE_BYTES
TAURUS_ITB_HARD_LIMIT_BYTES = 48 * 1024 * 1024  # Matches rtl9617c-uboot 0x05000000..0x08000000

FWTOOL_MAGIC = 0x46577830  # "FWx0"
FWTOOL_TYPE_SIGNATURE = 0x00000000
FWTOOL_TYPE_INFO = 0x01000000
FWTOOL_HEADER_SIZE = 8
FWTOOL_TRAILER_SIZE = 16
FWTOOL_MIN_RECORD_SIZE = FWTOOL_HEADER_SIZE + FWTOOL_TRAILER_SIZE

FDT_MAGIC = b"\xd0\x0d\xfe\xed"
GZIP_MAGIC = b"\x1f\x8b"

SEMVER_RE = re.compile(r"^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$")
TWO_PART_SEMVER_RE = re.compile(r"^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(-[0-9A-Za-z.-]+)?$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
BUILD_ID_RE = re.compile(r"^[0-9a-f]{40}$")
COMPAT_RE = re.compile(r"^\d+\.\d+$")
BOARD_RE = re.compile(r"^[a-z0-9][a-z0-9._-]*,[a-z0-9][a-z0-9._-]*$")
FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.+~-]*\.(?:bin|itb|img\.gz)$")
CHECKSUM_LINE_RE = re.compile(
    r"^([0-9a-fA-F]{64}) [ *](?:\./)?([A-Za-z0-9_][A-Za-z0-9_.+~-]*)$"
)
ISO8601_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$"
)
UNSAFE_URL_CHARS = set(" \t\r\n'\"`$;|&<>\\(){}*?!")

# Syzygy brick-prevention guard: NEVER emit routine OTA entries for incompatible stock-partition boards.
FORBIDDEN_BOARDS = frozenset({
    "zte,g7615-cmcc",
    "zte_g7615-cmcc",
    "zte,hx5-fm1pro",
    "zte_hx5-fm1pro",
    "zte,hx5_fm1pro",
    "zte_hx5_fm1pro",
})


@dataclass(frozen=True)
class BoardSpec:
    board: str
    platform: str
    flash_topology: str
    image_format: str  # "sysupgrade_bin" | "fit_itb" | "block_img_gz"
    arch: str
    allowed_compat: tuple[str, ...]
    support_tier: str  # "verified" | "community"
    max_image_bytes: int = DEFAULT_MAX_IMAGE_BYTES
    strict_less_than_cap: bool = False
    require_fwtool: bool = True


BOARD_REGISTRY: dict[str, BoardSpec] = {
    # --- Category 1: ZTE ZX279133 (Single-UBI SPI-NAND) ---
    "zte,g100s-17n3": BoardSpec(
        board="zte,g100s-17n3",
        platform="zte_zx279133",
        flash_topology="single_ubi_no_rescue",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("2.0", "3.0"),
        support_tier="verified",
    ),
    "zte,g100p-17n6": BoardSpec(
        board="zte,g100p-17n6",
        platform="zte_zx279133",
        flash_topology="single_ubi_no_rescue",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("2.0",),
        support_tier="verified",
    ),
    "zte,g100p-17n3-256m": BoardSpec(
        board="zte,g100p-17n3-256m",
        platform="zte_zx279133",
        flash_topology="single_ubi_no_rescue",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="verified",
    ),
    "zte,g7715v5": BoardSpec(
        board="zte,g7715v5",
        platform="zte_zx279133",
        flash_topology="single_ubi_no_rescue",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "zte,f7015tv3": BoardSpec(
        board="zte,f7015tv3",
        platform="zte_zx279133",
        flash_topology="single_ubi_no_rescue",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "zte,f7715tv3": BoardSpec(
        board="zte,f7715tv3",
        platform="zte_zx279133",
        flash_topology="single_ubi_no_rescue",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "zte,g7615v2": BoardSpec(
        board="zte,g7615v2",
        platform="zte_zx279133",
        flash_topology="single_ubi_no_rescue",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "zte,g7615av5": BoardSpec(
        board="zte,g7615av5",
        platform="zte_zx279133",
        flash_topology="single_ubi_no_rescue",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "zte,f7615tv3": BoardSpec(
        board="zte,f7615tv3",
        platform="zte_zx279133",
        flash_topology="single_ubi_no_rescue",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "zte,f7005tv3": BoardSpec(
        board="zte,f7005tv3",
        platform="zte_zx279133",
        flash_topology="single_ubi_no_rescue",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "skyworth,sk-d840n": BoardSpec(
        board="skyworth,sk-d840n",
        platform="zte_zx279133",
        flash_topology="zxboot_concat_ubi",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "star,sg350h": BoardSpec(
        board="star,sg350h",
        platform="zte_zx279133",
        flash_topology="zxboot_concat_ubi",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    # --- Category 2: ZTE ZX279132 (Syzygy prod-single-104 Dual-UBI) ---
    "zte,g7615": BoardSpec(
        board="zte,g7615",
        platform="zte_zx279132",
        flash_topology="syzygy_dual_ubi_104m",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "zte,g7615a": BoardSpec(
        board="zte,g7615a",
        platform="zte_zx279132",
        flash_topology="syzygy_dual_ubi_104m",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    # --- Category 3: Realtek Taurus RTL9617C / RTL9607DM / RTL9607DQ (fitblk Single-UBI, < 48 MiB) ---
    "tianyi,tyfza1-2p5g": BoardSpec(
        board="tianyi,tyfza1-2p5g",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    "tianyi,tyfza1-2p5g-asic": BoardSpec(
        board="tianyi,tyfza1-2p5g-asic",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    "tianyi,tyfza1-4ge": BoardSpec(
        board="tianyi,tyfza1-4ge",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    "tianyi,tyfza1-4ge-asic": BoardSpec(
        board="tianyi,tyfza1-4ge-asic",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    "tianyi,tyfca1-2p5g": BoardSpec(
        board="tianyi,tyfca1-2p5g",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    "youhua,pt1500-h10-2p5g": BoardSpec(
        board="youhua,pt1500-h10-2p5g",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    "youhua,pt1500-h01-2p5g": BoardSpec(
        board="youhua,pt1500-h01-2p5g",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    "youhua,pt1570-h10-ct-2p5g": BoardSpec(
        board="youhua,pt1570-h10-ct-2p5g",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    "youhua,pt1570-h10-cu-2p5g": BoardSpec(
        board="youhua,pt1570-h10-cu-2p5g",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    "youhua,pt1570-r10-4ge": BoardSpec(
        board="youhua,pt1570-r10-4ge",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    "vsol,hg325ax30": BoardSpec(
        board="vsol,hg325ax30",
        platform="realtek_taurus",
        flash_topology="fitblk_single_ubi",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
        max_image_bytes=TAURUS_ITB_HARD_LIMIT_BYTES,
        strict_less_than_cap=True,
    ),
    # --- Category 4: MediaTek Filogic (FIT .itb / eMMC GPT / SPI-NAND .bin) ---
    "bananapi,bpi-r4": BoardSpec(
        board="bananapi,bpi-r4",
        platform="mediatek_filogic",
        flash_topology="fit_sysupgrade",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0", "1.1"),
        support_tier="community",
    ),
    "bananapi,bpi-r4-poe": BoardSpec(
        board="bananapi,bpi-r4-poe",
        platform="mediatek_filogic",
        flash_topology="fit_sysupgrade",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0", "1.1"),
        support_tier="community",
    ),
    "glinet,gl-mt6000": BoardSpec(
        board="glinet,gl-mt6000",
        platform="mediatek_filogic",
        flash_topology="emmc_gpt",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "xiaomi,redmi-router-ax6000-ubootmod": BoardSpec(
        board="xiaomi,redmi-router-ax6000-ubootmod",
        platform="mediatek_filogic",
        flash_topology="fit_sysupgrade",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0", "1.1"),
        support_tier="community",
    ),
    "xiaomi,redmi-router-ax6000-stock": BoardSpec(
        board="xiaomi,redmi-router-ax6000-stock",
        platform="mediatek_filogic",
        flash_topology="nand_sysupgrade",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "asus,zenwifi-bt8": BoardSpec(
        board="asus,zenwifi-bt8",
        platform="mediatek_filogic",
        flash_topology="nand_sysupgrade",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "asus,zenwifi-bt8-ubootmod": BoardSpec(
        board="asus,zenwifi-bt8-ubootmod",
        platform="mediatek_filogic",
        flash_topology="fit_sysupgrade",
        image_format="fit_itb",
        arch="aarch64",
        allowed_compat=("1.0", "1.1"),
        support_tier="community",
    ),
    "glinet,gl-mt3600be": BoardSpec(
        board="glinet,gl-mt3600be",
        platform="mediatek_filogic",
        flash_topology="nand_sysupgrade",
        image_format="sysupgrade_bin",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    # --- Category 5: Rockchip ARMv8 (SD / eMMC Compressed Block Image) ---
    "friendlyarm,nanopi-r6s": BoardSpec(
        board="friendlyarm,nanopi-r6s",
        platform="rockchip_armv8",
        flash_topology="block_image_sd_emmc",
        image_format="block_img_gz",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "friendlyarm,nanopi-r6c": BoardSpec(
        board="friendlyarm,nanopi-r6c",
        platform="rockchip_armv8",
        flash_topology="block_image_sd_emmc",
        image_format="block_img_gz",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    "friendlyarm,nanopi-r5s": BoardSpec(
        board="friendlyarm,nanopi-r5s",
        platform="rockchip_armv8",
        flash_topology="block_image_sd_emmc",
        image_format="block_img_gz",
        arch="aarch64",
        allowed_compat=("1.0",),
        support_tier="community",
    ),
    # --- Category 6: Universal x86_64 (UEFI GPT / BIOS Combined SquashFS Block Image) ---
    "x86,generic": BoardSpec(
        board="x86,generic",
        platform="x86_64",
        flash_topology="block_image_efi",
        image_format="block_img_gz",
        arch="x86_64",
        allowed_compat=("1.0",),
        support_tier="community",
        require_fwtool=False,  # Stock OpenWrt x86/64 leaves SUPPORTED_DEVICES empty (no fwtool trailer)
    ),
}

BOARD_ALIASES: dict[str, str] = {
    # ZTE ZX279133
    "zte,zxen-g100s-17n3": "zte,g100s-17n3",
    "zte_zxen-g100s-17n3": "zte,g100s-17n3",
    "zte_g100s-17n3": "zte,g100s-17n3",
    "zte_g100p-17n3-256m": "zte,g100p-17n3-256m",
    "zte,zxen-g100p-17n6": "zte,g100p-17n6",
    "zte_zxen-g100p-17n6": "zte,g100p-17n6",
    "zte_g100p-17n6": "zte,g100p-17n6",
    "zte_g7715v5": "zte,g7715v5",
    "zte,zxhn-g7715v5": "zte,g7715v5",
    "zte_zxhn-g7715v5": "zte,g7715v5",
    "zte,zx279133-g7715v5": "zte,g7715v5",
    "zte_f7015tv3": "zte,f7015tv3",
    "zte,zxhn-f7015tv3": "zte,f7015tv3",
    "zte_f7715tv3": "zte,f7715tv3",
    "zte_g7615v2": "zte,g7615v2",
    "zte,zxhn-g7615v2": "zte,g7615v2",
    "zte_zxhn-g7615v2": "zte,g7615v2",
    "zte_g7615av5": "zte,g7615av5",
    "zte_f7615tv3": "zte,f7615tv3",
    "zte_f7005tv3": "zte,f7005tv3",
    "zte,zxhn-f7005tv3": "zte,f7005tv3",
    "zte_zxhn-f7005tv3": "zte,f7005tv3",
    "skyworth_sk-d840n": "skyworth,sk-d840n",
    "star_sg350h": "star,sg350h",
    "zte,sg351-sg350-v1.1": "star,sg350h",
    "zte_sg351-sg350-v1.1": "star,sg350h",
    "zte,zxslc-sg351-sg350-v1_1": "star,sg350h",
    "zte_zxslc-sg351-sg350-v1_1": "star,sg350h",
    # ZTE ZX279132 (strictly excluding zte,g7615-cmcc and zte,hx5-fm1pro!)
    "zte_g7615": "zte,g7615",
    "zte,g7615-cu": "zte,g7615",
    "zte_g7615-cu": "zte,g7615",
    "zte,g7615-ct": "zte,g7615",
    "zte_g7615-ct": "zte,g7615",
    "zte_g7615a": "zte,g7615a",
    "zte,zxhn-g7615a": "zte,g7615a",
    "zte_zxhn-g7615a": "zte,g7615a",
    # Realtek Taurus
    "tianyi_tyfza1_2p5g": "tianyi,tyfza1-2p5g",
    "chinatelecom,tyfza1-2p5g": "tianyi,tyfza1-2p5g",
    "tianyi,tyfza1": "tianyi,tyfza1-2p5g",
    "tianyi_tyfza1_2p5g_asic": "tianyi,tyfza1-2p5g-asic",
    "tianyi_tyfza1_4ge": "tianyi,tyfza1-4ge",
    "tianyi_tyfza1_4ge_asic": "tianyi,tyfza1-4ge-asic",
    "tianyi_tyfca1_2p5g": "tianyi,tyfca1-2p5g",
    "tianyi,tyfca1": "tianyi,tyfca1-2p5g",
    "youhua_pt1500_h10_2p5g": "youhua,pt1500-h10-2p5g",
    "youhua_pt1500_h01_2p5g": "youhua,pt1500-h01-2p5g",
    "youhua_pt1570_h10_ct_2p5g": "youhua,pt1570-h10-ct-2p5g",
    "youhua_pt1570_h10_cu_2p5g": "youhua,pt1570-h10-cu-2p5g",
    "youhua_pt1570_r10_4ge": "youhua,pt1570-r10-4ge",
    "youhua,pt1570-r10": "youhua,pt1570-r10-4ge",
    "vsol_hg325ax30": "vsol,hg325ax30",
    # MediaTek Filogic
    "bananapi_bpi-r4": "bananapi,bpi-r4",
    "bananapi_bpi-r4-poe": "bananapi,bpi-r4-poe",
    "bananapi,bpi-r4-2g5": "bananapi,bpi-r4-poe",
    "bananapi_bpi-r4-2g5": "bananapi,bpi-r4-poe",
    "glinet_gl-mt6000": "glinet,gl-mt6000",
    "xiaomi_redmi-router-ax6000-ubootmod": "xiaomi,redmi-router-ax6000-ubootmod",
    "xiaomi_redmi-router-ax6000-stock": "xiaomi,redmi-router-ax6000-stock",
    "asus_zenwifi-bt8": "asus,zenwifi-bt8",
    "asus_zenwifi-bt8-ubootmod": "asus,zenwifi-bt8-ubootmod",
    "glinet_gl-mt3600be": "glinet,gl-mt3600be",
    # Rockchip ARMv8
    "friendlyarm_nanopi-r6s": "friendlyarm,nanopi-r6s",
    "friendlyarm_nanopi-r6c": "friendlyarm,nanopi-r6c",
    "friendlyarm_nanopi-r5s": "friendlyarm,nanopi-r5s",
    # Universal x86_64
    "generic": "x86,generic",
    "x86-64": "x86,generic",
    "x86_64": "x86,generic",
    "x86/64": "x86,generic",
    "x86-64-generic": "x86,generic",
    "generic,x86-64": "x86,generic",
}

VALID_PLATFORMS = frozenset({spec.platform for spec in BOARD_REGISTRY.values()})
VALID_TOPOLOGIES = frozenset(
    {spec.flash_topology for spec in BOARD_REGISTRY.values()} | {"single_ubi_with_rescue"}
)
VALID_IMAGE_FORMATS = frozenset({"sysupgrade_bin", "fit_itb", "block_img_gz"})
VALID_ARCHS = frozenset({"aarch64", "x86_64"})
VALID_TIERS = frozenset({"verified", "community"})


class ManifestError(ValueError):
    """Raised when firmware inspection, anti-brick validation, or manifest checks fail."""


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ManifestError(message)


def unique_object_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
    obj: dict[str, object] = {}
    for key, value in pairs:
        require(key not in obj, f"Duplicate JSON key: {key!r}")
        obj[key] = value
    return obj


def normalize_version(raw: str, label: str = "version") -> str:
    require(isinstance(raw, str) and bool(raw.strip()), f"Empty {label}")
    ver = raw.strip()
    if ver.startswith(("v", "V")):
        ver = ver[1:]
    if not SEMVER_RE.fullmatch(ver):
        match = TWO_PART_SEMVER_RE.fullmatch(ver)
        require(match is not None, f"Invalid semver for {label}: {raw!r}")
        ver = f"{match.group(1)}.0{match.group(2) or ''}"
    return ver


def normalize_board(raw: str) -> str:
    require(isinstance(raw, str) and bool(raw.strip()), "Empty board identifier")
    token = raw.strip().lower()
    require(
        token not in FORBIDDEN_BOARDS,
        f"Forbidden board {token!r} blocked by Syzygy anti-brick guard",
    )
    board = BOARD_ALIASES.get(token, token)
    require(
        board not in FORBIDDEN_BOARDS,
        f"Forbidden board {board!r} blocked by Syzygy anti-brick guard",
    )
    require(bool(BOARD_RE.fullmatch(board)), f"Invalid board identifier: {board!r}")
    return board


def validate_https_url(url: str, label: str = "url", allow_root_path: bool = False) -> str:
    require(isinstance(url, str) and bool(url), f"Missing or empty {label}")
    require(len(url) <= 2048, f"{label} exceeds 2048 characters")
    for ch in url:
        code = ord(ch)
        require(
            0x21 <= code <= 0x7E and ch not in UNSAFE_URL_CHARS,
            f"Unsafe character in {label}: {url!r}",
        )
    require(url.startswith("https://"), f"{label} must start with https://: {url!r}")
    parsed = urlsplit(url)
    require(parsed.scheme == "https", f"{label} must use https:// scheme: {url!r}")
    require(
        bool(parsed.netloc)
        and "@" not in parsed.netloc
        and not parsed.netloc.startswith(("-", "."))
        and bool(parsed.hostname),
        f"Invalid host in {label}: {url!r}",
    )
    require(not parsed.fragment, f"Fragment not allowed in {label}: {url!r}")
    if not allow_root_path:
        require(bool(parsed.path) and parsed.path != "/", f"Missing path in {label}: {url!r}")
    segments = [seg for seg in parsed.path.split("/") if seg]
    require(".." not in segments and "." not in segments, f"Path traversal in {label}: {url!r}")
    return url


def validate_timestamp(value: str, label: str) -> datetime:
    require(isinstance(value, str) and bool(ISO8601_RE.fullmatch(value)), f"Invalid {label}: {value!r}")
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ManifestError(f"Invalid ISO-8601 {label}: {value!r}") from exc


def parse_sha256sums(path: Path) -> dict[str, str]:
    entries: dict[str, str] = {}
    for lineno, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw_line.rstrip("\r")
        if not line:
            continue
        match = CHECKSUM_LINE_RE.fullmatch(line)
        require(match is not None, f"Invalid SHA256SUMS.txt entry at line {lineno}: {line!r}")
        digest, name = match.groups()
        require(name not in entries, f"Duplicate SHA256SUMS.txt entry: {name}")
        entries[name] = digest.lower()
    return entries


def _crc32_prefix(path: Path, byte_count: int) -> int:
    crc = 0
    remaining = byte_count
    with path.open("rb") as fh:
        while remaining > 0:
            chunk = fh.read(min(262144, remaining))
            if not chunk:
                break
            crc = zlib.crc32(chunk, crc)
            remaining -= len(chunk)
    require(remaining == 0, f"Unexpected EOF while computing CRC32 for {path.name}")
    return crc ^ 0xFFFFFFFF


def _try_parse_fwtool(path: Path, size: int, eof_crc: int) -> dict | None:
    """Parse trailing OpenWrt fwtool FWx0 metadata records, returning None if no FWx0 magic exists."""
    if size <= FWTOOL_MIN_RECORD_SIZE:
        return None
    with path.open("rb") as fh:
        end = size
        saw_fwtool = False
        while end >= FWTOOL_TRAILER_SIZE:
            fh.seek(end - FWTOOL_TRAILER_SIZE)
            trailer = fh.read(FWTOOL_TRAILER_SIZE)
            magic, expected_crc, kind, length = struct.unpack(">4I", trailer)
            if magic != FWTOOL_MAGIC:
                if not saw_fwtool:
                    return None
                raise ManifestError(
                    f"Corrupted fwtool trailer chain in {path.name}: unexpected magic 0x{magic:08x}"
                )
            saw_fwtool = True
            require(
                FWTOOL_MIN_RECORD_SIZE <= length <= end,
                f"Invalid fwtool trailer length in {path.name}: {length}",
            )
            actual_crc = eof_crc if end == size else _crc32_prefix(path, end - FWTOOL_TRAILER_SIZE)
            require(
                actual_crc == expected_crc,
                f"Invalid fwtool trailer CRC in {path.name}: "
                f"expected 0x{expected_crc:08x}, got 0x{actual_crc:08x}",
            )
            if kind == FWTOOL_TYPE_INFO:
                payload_len = length - FWTOOL_HEADER_SIZE - FWTOOL_TRAILER_SIZE
                require(payload_len > 0, f"Empty fwtool metadata payload in {path.name}")
                fh.seek(end - length + FWTOOL_HEADER_SIZE)
                raw_json = fh.read(payload_len)
                try:
                    meta = json.loads(raw_json.decode("utf-8"), object_pairs_hook=unique_object_pairs)
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    raise ManifestError(f"Malformed fwtool JSON in {path.name}: {exc}") from exc
                require(isinstance(meta, dict), f"fwtool metadata must be JSON object in {path.name}")
                return meta
            if kind == FWTOOL_TYPE_SIGNATURE:
                end -= length
                continue
            raise ManifestError(f"Unsupported fwtool trailer type in {path.name}: 0x{kind:08x}")
    raise ManifestError(f"fwtool signature found without FWIMAGE_INFO record in {path.name}")


def is_candidate_ota_filename(name: str) -> bool:
    """Return True if filename is an OTA sysupgrade/combined candidate (excluding transit/recovery/factory/sdcard)."""
    lower = name.lower()
    if any(
        bad in lower
        for bad in (
            "transit",
            "recovery",
            "initramfs",
            "factory",
            "sdcard",
            "preloader",
            "bl31",
            "rootfs.img",
            "u-boot",
            "rescue",
        )
    ):
        return False
    if lower.startswith("ferroos-g100-") and lower.endswith(".bin"):
        return True
    if lower.endswith(("-sysupgrade.bin", "-sysupgrade.itb", "-sysupgrade.img.gz")):
        return True
    if lower.endswith(("-combined-efi.img.gz", "-combined.img.gz")):
        return True
    return False


def _looks_like_x86_combined(name: str) -> bool:
    lower = name.lower()
    return ("x86" in lower or "generic" in lower) and lower.endswith(
        ("-combined-efi.img.gz", "-combined.img.gz")
    )


def validate_filename_for_spec(filename: str, spec: BoardSpec) -> None:
    require(bool(FILENAME_RE.fullmatch(filename)), f"Unsupported OTA filename: {filename!r}")
    lower = filename.lower()
    for banned in ("transit", "recovery", "initramfs", "factory", "sdcard", "preloader", "bl31"):
        require(
            banned not in lower,
            f"Forbidden non-OTA recovery/factory image {filename!r} for board {spec.board}",
        )
    if spec.image_format == "sysupgrade_bin":
        require(
            lower.endswith(".bin"),
            f"Board {spec.board} ({spec.flash_topology}) requires .bin OTA image, got {filename!r}",
        )
    elif spec.image_format == "fit_itb":
        require(
            lower.endswith("-sysupgrade.itb"),
            f"Board {spec.board} ({spec.flash_topology}) requires *-sysupgrade.itb image, got {filename!r}",
        )
    elif spec.image_format == "block_img_gz":
        if spec.platform == "x86_64":
            require(
                lower.endswith(("-combined-efi.img.gz", "-combined.img.gz")),
                f"Board {spec.board} requires *-combined[-efi].img.gz image, got {filename!r}",
            )
        else:
            require(
                lower.endswith("-sysupgrade.img.gz"),
                f"Board {spec.board} requires *-sysupgrade.img.gz image, got {filename!r}",
            )
    else:
        raise ManifestError(f"Unknown image format {spec.image_format!r}")


def inspect_firmware_image(
    path: Path,
    *,
    explicit_board: str | None = None,
    max_block_image_bytes: int = DEFAULT_MAX_IMAGE_BYTES,
) -> dict:
    """Inspect a multi-platform firmware image: SHA-256, magic header, fwtool metadata, and anti-brick invariants."""
    require(path.is_file(), f"Not a regular file: {path}")
    size = path.stat().st_size
    require(size > 16, f"Firmware image too small: {path.name}")

    # Single streaming pass: head magic + SHA-256 + EOF fwtool CRC32
    sha = hashlib.sha256()
    crc = 0
    crc_remaining = max(0, size - FWTOOL_TRAILER_SIZE)
    head = b""
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(262144)
            if not chunk:
                break
            if len(head) < 16:
                head += chunk[: 16 - len(head)]
            sha.update(chunk)
            if crc_remaining > 0:
                if len(chunk) <= crc_remaining:
                    crc = zlib.crc32(chunk, crc)
                    crc_remaining -= len(chunk)
                else:
                    crc = zlib.crc32(chunk[:crc_remaining], crc)
                    crc_remaining = 0

    sha256_hex = sha.hexdigest()
    eof_crc = crc ^ 0xFFFFFFFF

    meta = _try_parse_fwtool(path, size, eof_crc)
    board: str
    compat_version: str

    if meta is not None:
        devices = meta.get("new_supported_devices") or meta.get("supported_devices")
        if isinstance(devices, list) and devices:
            require(
                all(isinstance(d, str) for d in devices),
                f"Invalid supported_devices entries in {path.name}",
            )
            identities = {normalize_board(d) for d in devices}
            require(len(identities) == 1, f"Ambiguous supported devices in {path.name}: {sorted(identities)}")
            board = identities.pop()
        elif isinstance(meta.get("version"), dict) and meta["version"].get("target") == "x86/64":
            board = "x86,generic"
        else:
            raise ManifestError(f"Missing supported_devices in fwtool metadata for {path.name}")

        if isinstance(meta.get("version"), dict) and "board" in meta["version"]:
            v_board = meta["version"]["board"]
            if v_board and not (board == "x86,generic" and v_board == "generic"):
                require(
                    normalize_board(v_board) == board,
                    f"Conflicting board profile in {path.name}: version.board={v_board!r} != {board!r}",
                )

        if explicit_board is not None:
            require(
                normalize_board(explicit_board) == board,
                f"Explicit board {explicit_board!r} disagrees with fwtool board {board!r} in {path.name}",
            )

        raw_compat = meta.get("compat_version", "1.0")
        require(isinstance(raw_compat, str), f"Invalid compat_version in {path.name}: {raw_compat!r}")
        compat_version = raw_compat.strip()
        require(bool(COMPAT_RE.fullmatch(compat_version)), f"Invalid compat_version in {path.name}: {compat_version!r}")
    else:
        if explicit_board is not None:
            board = normalize_board(explicit_board)
        elif _looks_like_x86_combined(path.name):
            board = "x86,generic"
        else:
            raise ManifestError(
                f"Missing OpenWrt fwtool metadata trailer in {path.name} "
                "(required for all DeviceTree boards to prevent cross-board bricking)"
            )
        spec_check = BOARD_REGISTRY.get(board)
        require(
            spec_check is not None and not spec_check.require_fwtool,
            f"Board {board!r} requires a verified OpenWrt fwtool metadata trailer in {path.name}",
        )
        compat_version = "1.0"

    spec = BOARD_REGISTRY.get(board)
    require(
        spec is not None,
        f"Unregistered board {board!r} in {path.name}; add BoardSpec to BOARD_REGISTRY first",
    )

    # Validate filename convention & forbidden transit/recovery artifacts
    validate_filename_for_spec(path.name, spec)

    # Validate compat_version against known board topology
    require(
        compat_version in spec.allowed_compat,
        f"compat_version {compat_version!r} not allowed for {board} (expected one of {spec.allowed_compat})",
    )

    # Validate container header magic
    if spec.image_format == "fit_itb":
        require(
            head.startswith(FDT_MAGIC),
            f"FIT .itb image {path.name} for {board} does not start with FDT magic 0xd00dfeed",
        )
    elif spec.image_format == "block_img_gz":
        require(
            head.startswith(GZIP_MAGIC),
            f"Compressed block image {path.name} for {board} does not start with gzip magic 0x1f8b",
        )

    # Enforce per-platform image size ceilings
    cap = max_block_image_bytes if spec.image_format == "block_img_gz" else spec.max_image_bytes
    if spec.strict_less_than_cap:
        require(
            size < cap,
            f"Image {path.name} for {board} is {size} B, violating strict cap < {cap} B",
        )
    else:
        require(
            size <= cap,
            f"Image {path.name} for {board} is {size} B, exceeding cap {cap} B",
        )

    topology = spec.flash_topology
    if board == "zte,g100s-17n3" and compat_version == "3.0":
        topology = "single_ubi_with_rescue"

    return {
        "board": board,
        "filename": path.name,
        "size": size,
        "sha256": sha256_hex,
        "compat_version": compat_version,
        "platform": spec.platform,
        "flash_topology": topology,
        "image_format": spec.image_format,
        "arch": spec.arch,
        "support_tier": spec.support_tier,
    }


def _wire_usign(data: bytes, expected_len: int) -> bytes:
    require(isinstance(data, bytes) and 0 < len(data) <= MAX_SIGNATURE_BYTES, "Invalid usign record length")
    lines = data.splitlines()
    require(len(lines) == 2 and lines[0].startswith(b"untrusted comment: "), "Invalid usign header")
    raw = base64.b64decode(lines[1], validate=True)
    require(
        len(raw) == expected_len and raw[:2] == b"Ed" and base64.b64encode(raw) == lines[1],
        "Invalid usign Ed25519 record",
    )
    return raw


def verify_usign_bytes(data: bytes, signature: bytes, public: bytes) -> None:
    key = _wire_usign(public, 42)
    sig = _wire_usign(signature, 74)
    require(sig[:10] == key[:10], "Signature key identifier mismatch")
    try:
        from nacl.exceptions import BadSignatureError
        from nacl.signing import VerifyKey
    except ImportError:
        exe = shutil.which("usign")
        require(bool(exe), "Need PyNaCl or usign in PATH to verify signatures")
        with tempfile.TemporaryDirectory() as tmp:
            msg, pub, sgn = Path(tmp) / "m", Path(tmp) / "p", Path(tmp) / "s"
            msg.write_bytes(data)
            pub.write_bytes(public)
            sgn.write_bytes(signature)
            res = subprocess.run([exe, "-V", "-p", str(pub), "-m", str(msg), "-x", str(sgn)], capture_output=True, timeout=30)
            require(res.returncode == 0, "usign signature verification failed")
    else:
        try:
            VerifyKey(key[10:]).verify(data, sig[10:])
        except BadSignatureError as exc:
            raise ManifestError("Invalid Ed25519 signature") from exc


def sign_usign_bytes(data: bytes, secret: Path, public: bytes, backend: str = "usign") -> bytes:
    key = _wire_usign(public, 42)
    require(0 < len(data) <= MAX_MANIFEST_BYTES, "Invalid signing payload length")
    if backend == "usign":
        exe = shutil.which("usign")
        require(bool(exe), "usign is not installed")
        with tempfile.TemporaryDirectory() as tmp:
            msg, sig = Path(tmp) / "m", Path(tmp) / "s"
            msg.write_bytes(data)
            res = subprocess.run([exe, "-S", "-s", str(secret.resolve()), "-m", str(msg), "-x", str(sig)], capture_output=True, timeout=30)
            require(res.returncode == 0, "usign signing failed")
            result = sig.read_bytes()
    else:
        require(backend == "pynacl", f"Unsupported signing backend: {backend!r}")
        from nacl.signing import SigningKey

        raw = secret.read_bytes()
        if len(raw) not in (32, 64):
            blob = _wire_usign(raw, 104)
            require(blob[2:8] == b"BK" + bytes(4) and blob[32:40] == key[2:10], "Mismatched usign secret key")
            raw = blob[40:]
            require(hashlib.sha512(raw).digest()[:8] == blob[24:32], "Secret key checksum mismatch")
        signer = SigningKey(raw[:32])
        require(bytes(signer.verify_key) == key[10:], "Public and secret key mismatch")
        encoded = base64.b64encode(key[:10] + signer.sign(data).signature)
        result = b"untrusted comment: signed by key " + key[2:10].hex().encode() + b"\n" + encoded + b"\n"
    verify_usign_bytes(data, result, public)
    return result


def validate_channel(channel_name: str, channel: object, *, max_block_image_bytes: int = DEFAULT_MAX_IMAGE_BYTES) -> None:
    if channel is None:
        return
    require(isinstance(channel, dict), f"Channel {channel_name!r} must be an object or null")

    # All required fields enforced by Rust zte-ota/src/json.rs OtaManifest::parse
    for req_key in (
        "version",
        "published_at",
        "notes",
        "min_version",
        "boards",
        "build_id",
        "release_sequence",
        "expires_at",
    ):
        require(req_key in channel, f"Channel {channel_name!r} missing required zte-ota field {req_key!r}")

    ver = channel["version"]
    require(isinstance(ver, str) and bool(SEMVER_RE.fullmatch(ver)), f"Invalid semver version: {ver!r}")
    pub_dt = validate_timestamp(channel["published_at"], f"channels.{channel_name}.published_at")
    require(isinstance(channel["notes"], str), f"Channel {channel_name!r} notes must be a string")
    min_ver = channel["min_version"]
    require(isinstance(min_ver, str) and bool(SEMVER_RE.fullmatch(min_ver)), f"Invalid min_version: {min_ver!r}")

    build_id = channel["build_id"]
    require(
        isinstance(build_id, str) and bool(BUILD_ID_RE.fullmatch(build_id)) and build_id != "0" * 40,
        f"Channel {channel_name!r} has invalid build_id: {build_id!r}",
    )
    for int_key in ("release_sequence", "expires_at"):
        val = channel[int_key]
        require(type(val) is int and 0 < val < 2**63, f"Channel {channel_name!r} has invalid {int_key}: {val!r}")
    require(
        channel["expires_at"] > pub_dt.timestamp(),
        f"Channel {channel_name!r} expires_at predates published_at",
    )

    boards = channel["boards"]
    require(isinstance(boards, dict) and len(boards) > 0, f"Channel {channel_name!r} must have non-empty boards map")

    seen_norm: set[str] = set()
    for board_name, info in boards.items():
        require(isinstance(board_name, str) and bool(BOARD_RE.fullmatch(board_name)), f"Invalid board key: {board_name!r}")
        require(board_name not in FORBIDDEN_BOARDS, f"Forbidden board key: {board_name!r}")
        require(
            board_name not in BOARD_ALIASES,
            f"Non-canonical board alias {board_name!r}; use {BOARD_ALIASES.get(board_name)!r}",
        )
        norm = normalize_board(board_name)
        require(norm not in seen_norm, f"Duplicate normalized board in {channel_name!r}: {norm!r}")
        seen_norm.add(norm)

        require(isinstance(info, dict), f"Board entry {board_name!r} must be an object")
        for field in ("filename", "size", "sha256", "compat_version", "url"):
            require(field in info, f"Board {board_name!r} missing required zte-ota field {field!r}")

        filename = info["filename"]
        require(isinstance(filename, str) and bool(FILENAME_RE.fullmatch(filename)), f"Invalid filename for {board_name!r}: {filename!r}")
        size = info["size"]
        require(type(size) is int and size > 0, f"Invalid size for {board_name!r}: {size!r}")
        sha256 = info["sha256"]
        require(isinstance(sha256, str) and bool(SHA256_RE.fullmatch(sha256)), f"Invalid sha256 for {board_name!r}: {sha256!r}")
        compat = info["compat_version"]
        require(isinstance(compat, str) and bool(COMPAT_RE.fullmatch(compat)), f"Invalid compat_version for {board_name!r}: {compat!r}")
        url = validate_https_url(info["url"], label=f"boards.{board_name}.url")
        require(url.endswith("/" + filename), f"URL for {board_name!r} must end with /{filename}")

        spec = BOARD_REGISTRY.get(board_name)
        if spec is not None:
            validate_filename_for_spec(filename, spec)
            require(compat in spec.allowed_compat, f"Board {board_name!r} compat_version {compat!r} not in {spec.allowed_compat}")
            cap = max_block_image_bytes if spec.image_format == "block_img_gz" else spec.max_image_bytes
            if spec.strict_less_than_cap:
                require(size < cap, f"Board {board_name!r} image size {size} violates < {cap}")
            else:
                require(size <= cap, f"Board {board_name!r} image size {size} exceeds {cap}")
        else:
            require(size <= max_block_image_bytes, f"Board {board_name!r} image size {size} exceeds {max_block_image_bytes}")

        # Validate optional additive multi-board metadata if present
        if "platform" in info:
            require(info["platform"] in VALID_PLATFORMS, f"Unknown platform for {board_name!r}: {info['platform']!r}")
        if "flash_topology" in info:
            require(info["flash_topology"] in VALID_TOPOLOGIES, f"Unknown flash_topology for {board_name!r}: {info['flash_topology']!r}")
        if "image_format" in info:
            require(info["image_format"] in VALID_IMAGE_FORMATS, f"Unknown image_format for {board_name!r}: {info['image_format']!r}")
        if "arch" in info:
            require(info["arch"] in VALID_ARCHS, f"Unknown arch for {board_name!r}: {info['arch']!r}")
        if "support_tier" in info:
            require(info["support_tier"] in VALID_TIERS, f"Unknown support_tier for {board_name!r}: {info['support_tier']!r}")


def validate_manifest(data: object, *, max_block_image_bytes: int = DEFAULT_MAX_IMAGE_BYTES) -> None:
    require(isinstance(data, dict), "Manifest root must be a JSON object")
    require(
        data.get("schema") == SCHEMA_VERSION,
        f"Unsupported schema {data.get('schema')!r} (expected {SCHEMA_VERSION!r} for zte-ota compatibility)",
    )
    require("generated_at" in data, "Manifest missing generated_at")
    validate_timestamp(data["generated_at"], "generated_at")

    channels = data.get("channels")
    require(isinstance(channels, dict), "Manifest missing channels object")
    unknown = set(channels.keys()) - set(VALID_CHANNELS)
    require(not unknown, f"Unknown manifest channels: {sorted(unknown)}")
    for ch in VALID_CHANNELS:
        require(ch in channels, f"Manifest channels missing key {ch!r}")
        validate_channel(ch, channels[ch], max_block_image_bytes=max_block_image_bytes)

    require(
        any(channels[ch] is not None for ch in VALID_CHANNELS),
        "Manifest must contain at least one non-null channel (stable or beta)",
    )


def load_manifest(path: Path, *, max_block_image_bytes: int = DEFAULT_MAX_IMAGE_BYTES) -> dict:
    require(path.is_file(), f"Manifest file not found: {path}")
    require(path.stat().st_size <= MAX_MANIFEST_BYTES, f"Manifest exceeds {MAX_MANIFEST_BYTES} bytes")
    try:
        data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object_pairs)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ManifestError(f"Invalid JSON in {path}: {exc}") from exc
    validate_manifest(data, max_block_image_bytes=max_block_image_bytes)
    return data


def _collect_release_images(release_dir: Path, recursive: bool = True) -> list[Path]:
    it = release_dir.rglob("*") if recursive else release_dir.iterdir()
    found = [p for p in sorted(it) if p.is_file() and is_candidate_ota_filename(p.name)]
    # Prefer *-combined-efi.img.gz over BIOS-only *-combined.img.gz if both exist for x86,generic
    has_efi = any(p.name.lower().endswith("-combined-efi.img.gz") for p in found)
    if has_efi:
        found = [
            p
            for p in found
            if not (p.name.lower().endswith("-combined.img.gz") and not p.name.lower().endswith("-combined-efi.img.gz"))
        ]
    return found


def build_multi_manifest(
    release_dir: Path | None,
    tag: str,
    *,
    channel: str = "stable",
    base_url: str | None = None,
    notes: str = "",
    min_version: str = "1.0.0",
    build_id: str,
    sequence: int,
    expires_at: int | None = None,
    ttl_days: int = 180,
    merge_existing: Path | None = None,
    now_iso: str | None = None,
    explicit_images: list[tuple[str | None, Path]] | None = None,
    recursive: bool = True,
    minimal_v1: bool = False,
    max_block_image_bytes: int = DEFAULT_MAX_IMAGE_BYTES,
) -> dict:
    require(channel in VALID_CHANNELS, f"Unsupported channel: {channel!r}")
    clean_tag = tag.strip()
    require(bool(clean_tag), "Empty --tag")
    version = normalize_version(clean_tag, label="--tag")
    norm_min_version = normalize_version(min_version, label="--min-version")

    require(
        isinstance(build_id, str) and bool(BUILD_ID_RE.fullmatch(build_id)) and build_id != "0" * 40,
        f"Invalid --build-id (must be 40-char lowercase non-zero git SHA): {build_id!r}",
    )
    require(type(sequence) is int and 0 < sequence < 2**63, f"Invalid --sequence: {sequence!r}")

    resolved_base_url = (
        base_url.strip() if base_url is not None else DEFAULT_BASE_URL_TEMPLATE.format(tag=clean_tag)
    ).rstrip("/")
    validate_https_url(resolved_base_url, label="--base-url", allow_root_path=True)

    if now_iso is None:
        now_dt = datetime.now(timezone.utc).replace(microsecond=0)
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    else:
        now_dt = validate_timestamp(now_iso, "timestamp")

    if expires_at is None:
        require(ttl_days > 0, "--ttl-days must be positive")
        expires_at = int((now_dt + timedelta(days=ttl_days)).timestamp())
    else:
        require(type(expires_at) is int and expires_at > now_dt.timestamp(), "--expires-at must be after publication time")

    candidates: list[tuple[str | None, Path]] = []
    expected_sums: dict[str, str] | None = None

    if release_dir is not None:
        require(release_dir.is_dir(), f"Release directory not found: {release_dir}")
        sums_path = release_dir / "SHA256SUMS.txt"
        if sums_path.is_file():
            expected_sums = parse_sha256sums(sums_path)
        for img_path in _collect_release_images(release_dir, recursive=recursive):
            candidates.append((None, img_path))

    if explicit_images:
        candidates.extend(explicit_images)

    require(bool(candidates), "No OTA firmware candidate images found")

    inspected: dict[str, dict] = {}
    for explicit_board, image_path in candidates:
        info = inspect_firmware_image(
            image_path,
            explicit_board=explicit_board,
            max_block_image_bytes=max_block_image_bytes,
        )
        if expected_sums is not None and release_dir is not None:
            try:
                image_path.resolve().relative_to(release_dir.resolve())
                in_release_dir = True
            except ValueError:
                in_release_dir = False
            if in_release_dir:
                require(
                    image_path.name in expected_sums,
                    f"Image {image_path.name!r} is missing from SHA256SUMS.txt",
                )
                require(
                    info["sha256"] == expected_sums[image_path.name],
                    f"SHA-256 mismatch for {image_path.name}: "
                    f"computed {info['sha256']} != SHA256SUMS.txt {expected_sums[image_path.name]}",
                )

        board = info["board"]
        if board in inspected:
            raise ManifestError(
                f"Duplicate OTA image for board {board!r}: "
                f"{inspected[board]['filename']} and {info['filename']}"
            )

        entry: dict[str, object] = {
            "filename": info["filename"],
            "size": info["size"],
            "sha256": info["sha256"],
            "compat_version": info["compat_version"],
            "url": f"{resolved_base_url}/{info['filename']}",
        }
        if not minimal_v1:
            entry.update(
                {
                    "platform": info["platform"],
                    "flash_topology": info["flash_topology"],
                    "image_format": info["image_format"],
                    "arch": info["arch"],
                    "support_tier": info["support_tier"],
                }
            )
        inspected[board] = entry

    boards_sorted = {board: inspected[board] for board in sorted(inspected)}
    channel_payload = {
        "version": version,
        "published_at": now_iso,
        "notes": notes,
        "min_version": norm_min_version,
        "build_id": build_id,
        "release_sequence": sequence,
        "expires_at": expires_at,
        "boards": boards_sorted,
    }

    channels_map: dict[str, dict | None] = {"stable": None, "beta": None}
    if merge_existing is not None:
        prev = load_manifest(merge_existing, max_block_image_bytes=max_block_image_bytes)
        other = "beta" if channel == "stable" else "stable"
        channels_map[other] = prev["channels"][other]

    channels_map[channel] = channel_payload

    manifest = {
        "schema": SCHEMA_VERSION,
        "generated_at": now_iso,
        "channels": channels_map,
    }
    validate_manifest(manifest, max_block_image_bytes=max_block_image_bytes)
    payload_bytes = (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    require(len(payload_bytes) <= MAX_MANIFEST_BYTES, f"Generated manifest exceeds {MAX_MANIFEST_BYTES} bytes")
    return manifest


def write_bytes_atomic(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".multi-ota-", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def format_summary(manifest: dict) -> str:
    parts = []
    for ch in VALID_CHANNELS:
        entry = manifest["channels"][ch]
        if entry is None:
            parts.append(f"{ch}=null")
        else:
            platforms = sorted({b.get("platform", "v1") for b in entry["boards"].values()})
            parts.append(f"{ch}={entry['version']} ({len(entry['boards'])} boards; platforms={','.join(platforms)})")
    return f"schema={manifest['schema']}, " + ", ".join(parts)


def parse_explicit_image_arg(raw: str) -> tuple[str | None, Path]:
    if "=" in raw:
        board_part, path_part = raw.split("=", 1)
        return board_part.strip(), Path(path_part.strip())
    return None, Path(raw.strip())


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Generate and validate unified multi-platform FerroOS OTA manifests (zwrt-ota-manifest/v1)."
    )
    parser.add_argument("--verify", type=Path, metavar="LATEST_JSON", help="Validate an existing latest.json and exit.")
    parser.add_argument("--release-dir", type=Path, help="Directory containing staged multi-board firmware images.")
    parser.add_argument(
        "--image",
        action="append",
        default=[],
        metavar="[BOARD=]PATH",
        help="Add an explicit firmware image path (optional BOARD= prefix for x86,generic or cross-check).",
    )
    parser.add_argument("--no-recursive", action="store_true", help="Do not recurse into subdirectories of --release-dir.")
    parser.add_argument("--tag", help="Release tag (e.g. v6.1.5).")
    parser.add_argument("--channel", choices=VALID_CHANNELS, default="stable", help="Target channel (default: stable).")
    parser.add_argument("--output", type=str, help="Output path (omit or '-' for stdout).")
    parser.add_argument("--base-url", help="HTTPS download URL prefix (default: GitHub Releases for Heroicus/FerroOS).")
    notes_group = parser.add_mutually_exclusive_group()
    notes_group.add_argument("--notes", help="Release notes text.")
    notes_group.add_argument("--notes-file", type=Path, help="UTF-8 file containing release notes.")
    parser.add_argument("--min-version", default="1.0.0", help="Minimum OTA version (default: 1.0.0).")
    parser.add_argument("--build-id", help="40-char lowercase git commit SHA (required for zte-ota compatibility).")
    parser.add_argument("--sequence", type=int, help="Monotonic integer release_sequence (e.g. 615).")
    parser.add_argument("--expires-at", type=int, help="UTC Unix timestamp expiry (default: published_at + --ttl-days).")
    parser.add_argument("--ttl-days", type=int, default=180, help="Expiry TTL in days when --expires-at omitted (default: 180).")
    parser.add_argument("--merge-existing", type=Path, metavar="PREV_LATEST_JSON", help="Preserve the other channel from an existing manifest.")
    parser.add_argument("--minimal-v1", action="store_true", help="Emit only bare zte-ota v1 keys per board (omit additive platform metadata).")
    parser.add_argument(
        "--max-block-image-mb",
        type=int,
        default=64,
        help="Max compressed block image size in MiB for Rockchip/x86_64 (default: 64 to match zte-ota MAX_IMAGE_BYTES).",
    )
    parser.add_argument("--public", type=Path, help="Trusted usign public key for signature verify/sign.")
    parser.add_argument("--secret", type=Path, help="Offline usign secret key to also emit <output>.sig.")
    parser.add_argument("--backend", choices=("usign", "pynacl"), default="usign", help="Signing backend when --secret is provided.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    max_block_bytes = args.max_block_image_mb * 1024 * 1024
    require(max_block_bytes > 0, "--max-block-image-mb must be positive")

    if args.verify is not None:
        require(args.secret is None, "--secret cannot be used with --verify")
        if args.public is not None:
            sig_path = Path(str(args.verify) + ".sig")
            require(sig_path.is_file(), f"Signature file not found: {sig_path}")
            verify_usign_bytes(args.verify.read_bytes(), sig_path.read_bytes(), args.public.read_bytes())
        manifest = load_manifest(args.verify, max_block_image_bytes=max_block_bytes)
        print(f"OK: {args.verify} ({format_summary(manifest)})")
        return 0

    if args.tag is None or (args.release_dir is None and not args.image):
        parser.error("--tag and at least one of --release-dir or --image are required unless --verify is used")
    if args.build_id is None or args.sequence is None:
        parser.error("--build-id and --sequence are required for zte-ota v1 compatibility")
    if args.secret is not None:
        require(args.public is not None and args.public.is_file(), "--secret requires --public")
        require(args.output is not None and args.output != "-", "--secret requires a file path in --output")

    if args.notes_file is not None:
        require(args.notes_file.is_file(), f"Notes file not found: {args.notes_file}")
        notes = args.notes_file.read_text(encoding="utf-8").strip()
    elif args.notes is not None:
        notes = args.notes
    else:
        notes = ""

    explicit_images = [parse_explicit_image_arg(item) for item in args.image]
    manifest = build_multi_manifest(
        release_dir=args.release_dir,
        tag=args.tag,
        channel=args.channel,
        base_url=args.base_url,
        notes=notes,
        min_version=args.min_version,
        build_id=args.build_id,
        sequence=args.sequence,
        expires_at=args.expires_at,
        ttl_days=args.ttl_days,
        merge_existing=args.merge_existing,
        explicit_images=explicit_images,
        recursive=not args.no_recursive,
        minimal_v1=args.minimal_v1,
        max_block_image_bytes=max_block_bytes,
    )

    payload = (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    if args.output is None or args.output == "-":
        sys.stdout.write(payload.decode("utf-8"))
    else:
        out_path = Path(args.output)
        if args.secret is not None:
            sig_bytes = sign_usign_bytes(payload, args.secret, args.public.read_bytes(), args.backend)
            write_bytes_atomic(out_path, payload)
            write_bytes_atomic(Path(str(out_path) + ".sig"), sig_bytes)
            print(f"Wrote {out_path} and {out_path}.sig ({format_summary(manifest)})")
        else:
            write_bytes_atomic(out_path, payload)
            print(f"Wrote {out_path} ({format_summary(manifest)})")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, struct.error) as exc:
        sys.stderr.write(f"ERROR: {exc}\n")
        raise SystemExit(1)
