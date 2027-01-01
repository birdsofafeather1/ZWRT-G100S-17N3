#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Unit tests for tools/multi-board/gen-multi-ota-manifest.py."""

from __future__ import annotations

import gzip
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import struct
import tempfile
import unittest
import zlib


def _load_module():
    mod_path = Path(__file__).with_name("gen-multi-ota-manifest.py")
    spec = importlib.util.spec_from_file_location("gen_multi_ota_manifest", mod_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    import sys
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


MOD = _load_module()
SAMPLE_BUILD_ID = "512fc856deadbeef0123456789abcdef01234567"
SAMPLE_NOW = "2026-12-27T06:00:00Z"


def append_fwtool_record(payload: bytes, kind: int, body: bytes) -> bytes:
    header = bytes(8)
    prefix = payload + header + body
    crc = zlib.crc32(prefix) ^ 0xFFFFFFFF
    length = 8 + len(body) + 16
    trailer = struct.pack(">4I", MOD.FWTOOL_MAGIC, crc, kind, length)
    return prefix + trailer


def make_fwtool_image(
    path: Path,
    *,
    payload: bytes,
    supported_devices: list[str],
    compat_version: str = "1.0",
    use_new_supported: bool = False,
    target: str = "zte/zx279133",
    board_profile: str | None = None,
    with_dummy_sig: bool = False,
) -> Path:
    meta: dict[str, object] = {
        "metadata_version": "1.1",
        "compat_version": compat_version,
        "version": {"target": target},
    }
    if board_profile is not None:
        meta["version"]["board"] = board_profile  # type: ignore[index]
    if use_new_supported:
        meta["new_supported_devices"] = supported_devices
    else:
        meta["supported_devices"] = supported_devices

    raw = append_fwtool_record(payload, MOD.FWTOOL_TYPE_INFO, json.dumps(meta).encode("utf-8"))
    if with_dummy_sig:
        raw = append_fwtool_record(raw, MOD.FWTOOL_TYPE_SIGNATURE, b"dummy-ucert-sig-payload")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(raw)
    return path


def make_gzip_bytes(inner: bytes = b"FERROOS-DISK-IMAGE") -> bytes:
    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode="wb", mtime=0) as gz:
        gz.write(inner)
    return buf.getvalue()


class MultiBoardOtaManifestTests(unittest.TestCase):
    def test_unified_manifest_all_six_platform_families_and_zte_ota_v1_compat(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            # 1. ZTE ZX279133 (G100S-17N3 compat 2.0 + alias normalization + outer sig record)
            make_fwtool_image(
                root / "zte" / "FerroOS-G100-17N3-6.1.5.bin",
                payload=b"ZTE-17N3-SYSUPGRADE-TAR" * 64,
                supported_devices=["zte,g100s-17n3", "zte,zxen-g100s-17n3"],
                compat_version="2.0",
                use_new_supported=True,
                target="zte/zx279133",
                board_profile="zte_g100s-17n3",
                with_dummy_sig=True,
            )
            # 2. ZTE ZX279132 (G7615A Syzygy Dual-UBI compat 1.0)
            make_fwtool_image(
                root / "zte" / "ferroos-zte-zx279132-zte_g7615a-squashfs-sysupgrade.bin",
                payload=b"ZTE-G7615A-SYZYGY-TAR" * 64,
                supported_devices=["zte,g7615a", "zte,zxhn-g7615a"],
                compat_version="1.0",
                target="zte/zx279133",
            )
            # 3. Realtek Taurus (TYFZA1 fitblk .itb < 48 MiB, FDT magic)
            make_fwtool_image(
                root / "taurus" / "ferroos-taurus-generic-tianyi_tyfza1_2p5g-squashfs-sysupgrade.itb",
                payload=MOD.FDT_MAGIC + b"\x00" * 4096,
                supported_devices=["tianyi,tyfza1-2p5g"],
                compat_version="1.0",
                target="taurus/generic",
            )
            # 4a. MediaTek Filogic FIT (Banana Pi BPI-R4 .itb compat 1.1)
            make_fwtool_image(
                root / "filogic" / "ferroos-mediatek-filogic-bananapi_bpi-r4-squashfs-sysupgrade.itb",
                payload=MOD.FDT_MAGIC + b"\x00" * 4096,
                supported_devices=["bananapi,bpi-r4"],
                compat_version="1.1",
                target="mediatek/filogic",
            )
            # 4b. MediaTek Filogic eMMC (GL.iNet GL-MT6000 .bin compat 1.0)
            make_fwtool_image(
                root / "filogic" / "ferroos-mediatek-filogic-glinet_gl-mt6000-squashfs-sysupgrade.bin",
                payload=b"MT6000-EMMC-TAR" * 64,
                supported_devices=["glinet,gl-mt6000"],
                compat_version="1.0",
                target="mediatek/filogic",
            )
            # 5. Rockchip ARMv8 (NanoPi R6S SD/eMMC compressed block image)
            make_fwtool_image(
                root / "rockchip" / "ferroos-rockchip-armv8-friendlyarm_nanopi-r6s-squashfs-sysupgrade.img.gz",
                payload=make_gzip_bytes(b"NANOPI-R6S-IMG" * 128),
                supported_devices=["friendlyarm,nanopi-r6s"],
                compat_version="1.0",
                target="rockchip/armv8",
            )
            # 6. Universal x86_64 (combined-efi.img.gz WITHOUT fwtool trailer — stock OpenWrt x86/64!)
            x86_path = root / "x86_64" / "ferroos-x86-64-generic-squashfs-combined-efi.img.gz"
            x86_path.parent.mkdir(parents=True, exist_ok=True)
            x86_path.write_bytes(make_gzip_bytes(b"X86-EFI-GPT-DISK" * 128))
            # Also drop a BIOS-only combined.img.gz to verify EFI is preferred without duplicate error
            (root / "x86_64" / "ferroos-x86-64-generic-squashfs-combined.img.gz").write_bytes(
                make_gzip_bytes(b"X86-BIOS-DISK" * 128)
            )
            # Non-OTA recovery / transit / factory artifacts MUST be cleanly ignored during scan
            (root / "zte" / "FerroOS-G100-17N3-6.1.5-transit.itb").write_bytes(MOD.FDT_MAGIC + b"\x00" * 64)
            (root / "taurus" / "ferroos-taurus-generic-tianyi_tyfza1_2p5g-initramfs-recovery.itb").write_bytes(
                MOD.FDT_MAGIC + b"\x00" * 64
            )
            (root / "filogic" / "ferroos-mediatek-filogic-glinet_gl-mt6000-squashfs-factory.bin").write_bytes(b"FAC" * 64)

            manifest = MOD.build_multi_manifest(
                release_dir=root,
                tag="v6.1.5",
                channel="stable",
                notes="FerroOS 6.1.5 multi-platform release",
                build_id=SAMPLE_BUILD_ID,
                sequence=615,
                now_iso=SAMPLE_NOW,
            )

            # Strict zte-ota v1 top-level schema compatibility
            self.assertEqual(manifest["schema"], "zwrt-ota-manifest/v1")
            self.assertEqual(manifest["generated_at"], SAMPLE_NOW)
            self.assertIsNone(manifest["channels"]["beta"])

            stable = manifest["channels"]["stable"]
            self.assertEqual(stable["version"], "6.1.5")
            self.assertEqual(stable["build_id"], SAMPLE_BUILD_ID)
            self.assertEqual(stable["release_sequence"], 615)
            self.assertGreater(stable["expires_at"], 1798351200)

            boards = stable["boards"]
            self.assertEqual(
                set(boards.keys()),
                {
                    "zte,g100s-17n3",
                    "zte,g7615a",
                    "tianyi,tyfza1-2p5g",
                    "bananapi,bpi-r4",
                    "glinet,gl-mt6000",
                    "friendlyarm,nanopi-r6s",
                    "x86,generic",
                },
            )
            self.assertEqual(boards["zte,g100s-17n3"]["flash_topology"], "single_ubi_no_rescue")
            self.assertEqual(boards["zte,g100s-17n3"]["support_tier"], "verified")
            self.assertEqual(boards["zte,g7615a"]["flash_topology"], "syzygy_dual_ubi_104m")
            self.assertEqual(boards["tianyi,tyfza1-2p5g"]["flash_topology"], "fitblk_single_ubi")
            self.assertEqual(boards["bananapi,bpi-r4"]["flash_topology"], "fit_sysupgrade")
            self.assertEqual(boards["bananapi,bpi-r4"]["compat_version"], "1.1")
            self.assertEqual(boards["glinet,gl-mt6000"]["flash_topology"], "emmc_gpt")
            self.assertEqual(boards["friendlyarm,nanopi-r6s"]["flash_topology"], "block_image_sd_emmc")
            self.assertEqual(boards["x86,generic"]["flash_topology"], "block_image_efi")
            self.assertEqual(boards["x86,generic"]["filename"], "ferroos-x86-64-generic-squashfs-combined-efi.img.gz")

            # Verify every single board entry satisfies all zte-ota/src/json.rs invariants
            for bkey, entry in boards.items():
                for req in ("filename", "size", "sha256", "compat_version", "url"):
                    self.assertIn(req, entry, f"{bkey} missing {req}")
                self.assertTrue(entry["url"].startswith("https://github.com/Heroicus/FerroOS/releases/download/v6.1.5/"))
                self.assertTrue(entry["url"].endswith("/" + entry["filename"]))
                self.assertEqual(len(entry["sha256"]), 64)
                self.assertGreater(entry["size"], 0)
                self.assertLessEqual(entry["size"], MOD.DEFAULT_MAX_IMAGE_BYTES)

            # Write & round-trip verify via CLI main()
            out_json = root / "ota" / "latest.json"
            rc = MOD.main(
                [
                    "--release-dir",
                    str(root),
                    "--tag",
                    "v6.1.5",
                    "--build-id",
                    SAMPLE_BUILD_ID,
                    "--sequence",
                    "615",
                    "--output",
                    str(out_json),
                ]
            )
            self.assertEqual(rc, 0)
            self.assertEqual(MOD.main(["--verify", str(out_json)]), 0)

    def test_syzygy_brick_guard_rejects_cmcc_and_hx5(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad = make_fwtool_image(
                Path(tmp) / "ferroos-zte-g7615-cmcc-sysupgrade.bin",
                payload=b"BAD-CMCC" * 32,
                supported_devices=["zte,g7615-cmcc"],
                compat_version="1.0",
            )
            with self.assertRaisesRegex(MOD.ManifestError, "Syzygy anti-brick guard"):
                MOD.inspect_firmware_image(bad)

    def test_taurus_enforces_48mib_cap_and_fdt_magic(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            # Non-FDT payload must fail
            bad_magic = make_fwtool_image(
                Path(tmp) / "ferroos-taurus-tianyi_tyfza1_2p5g-squashfs-sysupgrade.itb",
                payload=b"NOT-A-FIT-IMAGE" * 64,
                supported_devices=["tianyi,tyfza1-2p5g"],
                compat_version="1.0",
                target="taurus/generic",
            )
            with self.assertRaisesRegex(MOD.ManifestError, "FDT magic"):
                MOD.inspect_firmware_image(bad_magic)

            # Size == 48 MiB must fail strict `< 48 MiB` U-Boot staging guard
            fake_manifest = {
                "schema": "zwrt-ota-manifest/v1",
                "generated_at": SAMPLE_NOW,
                "channels": {
                    "stable": {
                        "version": "6.1.5",
                        "published_at": SAMPLE_NOW,
                        "notes": "",
                        "min_version": "1.0.0",
                        "build_id": SAMPLE_BUILD_ID,
                        "release_sequence": 615,
                        "expires_at": 1900000000,
                        "boards": {
                            "tianyi,tyfza1-2p5g": {
                                "filename": "ferroos-taurus-tyfza1-squashfs-sysupgrade.itb",
                                "size": MOD.TAURUS_ITB_HARD_LIMIT_BYTES,
                                "sha256": "a" * 64,
                                "compat_version": "1.0",
                                "url": "https://github.com/Heroicus/FerroOS/releases/download/v6.1.5/ferroos-taurus-tyfza1-squashfs-sysupgrade.itb",
                            }
                        },
                    },
                    "beta": None,
                },
            }
            with self.assertRaisesRegex(MOD.ManifestError, "violates <"):
                MOD.validate_manifest(fake_manifest)

    def test_zte_rejects_itb_and_wrong_compat(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad_ext = make_fwtool_image(
                Path(tmp) / "FerroOS-G100-17N3-6.1.5-sysupgrade.itb",
                payload=MOD.FDT_MAGIC + b"\x00" * 512,
                supported_devices=["zte,g100s-17n3"],
                compat_version="2.0",
                use_new_supported=True,
            )
            with self.assertRaisesRegex(MOD.ManifestError, "requires .bin"):
                MOD.inspect_firmware_image(bad_ext)

            bad_compat = make_fwtool_image(
                Path(tmp) / "FerroOS-G100-17N6-6.1.5.bin",
                payload=b"N6-TAR" * 64,
                supported_devices=["zte,g100p-17n6"],
                compat_version="1.0",
            )
            with self.assertRaisesRegex(MOD.ManifestError, "compat_version"):
                MOD.inspect_firmware_image(bad_compat)

    def test_sha256sums_verification_and_mismatch_rejection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            img = make_fwtool_image(
                root / "ferroos-nanopi-r5s-squashfs-sysupgrade.img.gz",
                payload=make_gzip_bytes(b"NANOPI-R5S" * 64),
                supported_devices=["friendlyarm,nanopi-r5s"],
                compat_version="1.0",
                target="rockchip/armv8",
            )
            good_sha = hashlib.sha256(img.read_bytes()).hexdigest()
            (root / "SHA256SUMS.txt").write_text(f"{good_sha}  {img.name}\n", encoding="utf-8")

            m = MOD.build_multi_manifest(
                release_dir=root,
                tag="v6.1.5",
                build_id=SAMPLE_BUILD_ID,
                sequence=615,
                now_iso=SAMPLE_NOW,
            )
            self.assertEqual(m["channels"]["stable"]["boards"]["friendlyarm,nanopi-r5s"]["sha256"], good_sha)

            # Corrupt SHA256SUMS.txt -> must fail
            (root / "SHA256SUMS.txt").write_text(f"{'0' * 64}  {img.name}\n", encoding="utf-8")
            with self.assertRaisesRegex(MOD.ManifestError, "SHA-256 mismatch"):
                MOD.build_multi_manifest(
                    release_dir=root,
                    tag="v6.1.5",
                    build_id=SAMPLE_BUILD_ID,
                    sequence=615,
                    now_iso=SAMPLE_NOW,
                )

    def test_merge_existing_preserves_other_channel_and_minimal_v1_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            s_dir = root / "stable"
            b_dir = root / "beta"
            make_fwtool_image(
                s_dir / "FerroOS-G100-17N3-6.1.5.bin",
                payload=b"STABLE-17N3" * 64,
                supported_devices=["zte,g100s-17n3"],
                compat_version="2.0",
                use_new_supported=True,
            )
            make_fwtool_image(
                b_dir / "ferroos-glinet_gl-mt3600be-squashfs-sysupgrade.bin",
                payload=b"BETA-MT3600BE" * 64,
                supported_devices=["glinet,gl-mt3600be"],
                compat_version="1.0",
                target="mediatek/filogic",
            )

            stable_path = root / "latest-stable.json"
            m1 = MOD.build_multi_manifest(
                release_dir=s_dir,
                tag="v6.1.5",
                channel="stable",
                build_id=SAMPLE_BUILD_ID,
                sequence=615,
                now_iso=SAMPLE_NOW,
                minimal_v1=True,
            )
            self.assertEqual(
                set(m1["channels"]["stable"]["boards"]["zte,g100s-17n3"].keys()),
                {"filename", "size", "sha256", "compat_version", "url"},
            )
            MOD.write_bytes_atomic(stable_path, (json.dumps(m1, indent=2) + "\n").encode("utf-8"))

            m2 = MOD.build_multi_manifest(
                release_dir=b_dir,
                tag="v6.2.0-rc1",
                channel="beta",
                build_id=SAMPLE_BUILD_ID,
                sequence=620,
                now_iso=SAMPLE_NOW,
                merge_existing=stable_path,
            )
            self.assertEqual(m2["channels"]["stable"]["version"], "6.1.5")
            self.assertEqual(m2["channels"]["beta"]["version"], "6.2.0-rc1")
            self.assertIn("glinet,gl-mt3600be", m2["channels"]["beta"]["boards"])

    def test_corrupted_fwtool_crc_and_missing_dt_fwtool_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = make_fwtool_image(
                Path(tmp) / "ferroos-asus-zenwifi-bt8-squashfs-sysupgrade.bin",
                payload=b"BT8-PAYLOAD" * 64,
                supported_devices=["asus,zenwifi-bt8"],
                compat_version="1.0",
                target="mediatek/filogic",
            )
            data = bytearray(p.read_bytes())
            data[0] ^= 0xFF  # Flip payload byte -> fwtool CRC32 mismatch
            p.write_bytes(bytes(data))
            with self.assertRaisesRegex(MOD.ManifestError, "CRC"):
                MOD.inspect_firmware_image(p)

            # Missing fwtool on a DT board must fail even with explicit board override
            raw_bin = Path(tmp) / "ferroos-gl-mt6000-sysupgrade.bin"
            raw_bin.write_bytes(b"RAW-NO-FWTOOL" * 64)
            with self.assertRaisesRegex(MOD.ManifestError, "requires a verified OpenWrt fwtool"):
                MOD.inspect_firmware_image(raw_bin, explicit_board="glinet,gl-mt6000")

    def test_rejects_duplicate_board_images_and_http_urls(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_fwtool_image(
                root / "a-redmi-ax6000-sysupgrade.itb",
                payload=MOD.FDT_MAGIC + b"\x00" * 512,
                supported_devices=["xiaomi,redmi-router-ax6000-ubootmod"],
                compat_version="1.0",
                target="mediatek/filogic",
            )
            make_fwtool_image(
                root / "b-redmi-ax6000-sysupgrade.itb",
                payload=MOD.FDT_MAGIC + b"\x00" * 512,
                supported_devices=["xiaomi,redmi-router-ax6000-ubootmod"],
                compat_version="1.0",
                target="mediatek/filogic",
            )
            with self.assertRaisesRegex(MOD.ManifestError, "Duplicate OTA image"):
                MOD.build_multi_manifest(
                    release_dir=root,
                    tag="v6.1.5",
                    build_id=SAMPLE_BUILD_ID,
                    sequence=615,
                    now_iso=SAMPLE_NOW,
                )

            with self.assertRaisesRegex(MOD.ManifestError, "https://"):
                MOD.validate_https_url("http://example.com/fw.bin")

    def test_user_six_zte_soc_models_and_zxboot_concat_ubi_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            make_fwtool_image(
                root / "zte" / "ferroos-zte-zx279133-zte_f7005tv3-squashfs-sysupgrade.bin",
                payload=b"F7005TV3-TAR" * 64,
                supported_devices=["zte,f7005tv3", "zte,zxhn-f7005tv3"],
                compat_version="1.0",
                target="zte/zx279133",
            )
            make_fwtool_image(
                root / "zte" / "ferroos-zte-zx279133-zte_g7615v2-squashfs-sysupgrade.bin",
                payload=b"G7615V2-TAR" * 64,
                supported_devices=["zte,g7615v2", "zte,zxhn-g7615v2"],
                compat_version="1.0",
                target="zte/zx279133",
            )
            make_fwtool_image(
                root / "zte" / "ferroos-zte-zx279132-zte_g7615-squashfs-sysupgrade.bin",
                payload=b"G7615-SYZYGY-TAR" * 64,
                supported_devices=["zte,g7615", "zte,g7615-cu", "zte,g7615-ct"],
                compat_version="1.0",
                target="zte/zx279133",
            )
            make_fwtool_image(
                root / "zte" / "ferroos-zte-zx279133-skyworth_sk-d840n-squashfs-sysupgrade.bin",
                payload=b"SK-D840N-TAR" * 64,
                supported_devices=["skyworth,sk-d840n"],
                compat_version="1.0",
                target="zte/zx279133",
            )
            make_fwtool_image(
                root / "zte" / "ferroos-zte-zx279133-star_sg350h-squashfs-sysupgrade.bin",
                payload=b"SG350H-TAR" * 64,
                supported_devices=[
                    "star,sg350h",
                    "zte,sg351-sg350-v1.1",
                    "zte,zxslc-sg351-sg350-v1_1",
                ],
                compat_version="1.0",
                target="zte/zx279133",
            )

            manifest = MOD.build_multi_manifest(
                release_dir=root,
                tag="v6.1.5",
                channel="stable",
                notes="User 6 ZTE-SoC models",
                build_id=SAMPLE_BUILD_ID,
                sequence=615,
                now_iso=SAMPLE_NOW,
            )
            MOD.validate_manifest(manifest)
            boards = manifest["channels"]["stable"]["boards"]
            self.assertEqual(
                set(boards.keys()),
                {
                    "zte,f7005tv3",
                    "zte,g7615v2",
                    "zte,g7615",
                    "skyworth,sk-d840n",
                    "star,sg350h",
                },
            )
            self.assertEqual(boards["zte,f7005tv3"]["flash_topology"], "single_ubi_no_rescue")
            self.assertEqual(boards["zte,g7615v2"]["flash_topology"], "single_ubi_no_rescue")
            self.assertEqual(boards["zte,g7615"]["flash_topology"], "syzygy_dual_ubi_104m")
            self.assertEqual(boards["skyworth,sk-d840n"]["flash_topology"], "zxboot_concat_ubi")
            self.assertEqual(boards["star,sg350h"]["flash_topology"], "zxboot_concat_ubi")


if __name__ == "__main__":
    unittest.main()
