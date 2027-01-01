#!/usr/bin/env python3
"""Structured verifier for China Unicom ZTE ZXHN G7615V2 FerroOS artifacts.

Parses decompiled DTS node blocks with a brace-aware parser (no fragile
regex escapes) and optionally validates fwtool metadata and FIT kernel size.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tarfile
from pathlib import Path

FIT_KERNEL_HARD_LIMIT = 15 * 1024 * 1024

EXPECTED_COMPATIBLE = '"zte,g7615v2", "zte,zxhn-g7615v2", "zte,zx279133"'
EXPECTED_PARTITIONS = [
    ("u-boot", (0x0, 0x300000)),
    ("others", (0x300000, 0x200000)),
    ("parameter tags", (0x500000, 0x200000)),
    ("wlan", (0x700000, 0x200000)),
    ("usercfg", (0x900000, 0x800000)),
    ("preplugin", (0x1100000, 0x600000)),
    ("kernel", (0x1700000, 0x1000000)),
    ("ubi", (0x2700000, 0xD800000)),
    ("bbt_reserved", (0xFF00000, 0x100000)),
]


def parse_dts_nodes(text: str) -> dict[str, str]:
    """Return mapping of full node path -> raw node body text (excluding child nodes' inner braces)."""
    nodes: dict[str, str] = {}
    stack: list[tuple[str, int]] = []
    pos = 0
    length = len(text)
    header_re = re.compile(r"([a-zA-Z0-9_,@.\-/]+)\s*\{")
    while pos < length:
        nxt_open = text.find("{", pos)
        nxt_close = text.find("}", pos)
        if nxt_open == -1 and nxt_close == -1:
            break
        if nxt_open != -1 and (nxt_close == -1 or nxt_open < nxt_close):
            prefix = text[max(0, nxt_open - 128) : nxt_open]
            line_tail = prefix.splitlines()[-1] if prefix else ""
            m = header_re.search(line_tail + "{")
            name = m.group(1) if m else "<anon>"
            if name == "/":
                full = "/"
            elif stack and stack[-1][0] == "/":
                full = f"/{name}"
            elif stack:
                full = f"{stack[-1][0]}/{name}"
            else:
                full = name
            stack.append((full, nxt_open + 1))
            pos = nxt_open + 1
        else:
            if stack:
                full, start = stack.pop()
                nodes[full] = text[start:nxt_close]
            pos = nxt_close + 1
    return nodes


def find_nodes_by_name(nodes: dict[str, str], name: str) -> list[tuple[str, str]]:
    return [(k, v) for k, v in nodes.items() if k == name or k.endswith(f"/{name}")]


def parse_reg_ints(body: str) -> list[int] | None:
    m = re.search(r"^\s*reg\s*=\s*<([^>]+)>\s*;", body, re.M)
    if not m:
        return None
    vals = []
    for tok in m.group(1).split():
        vals.append(int(tok, 0))
    return vals


def direct_props_only(body: str) -> str:
    """Strip nested child node blocks so property checks only inspect the node itself."""
    out = []
    depth = 0
    for line in body.splitlines():
        opens = line.count("{")
        closes = line.count("}")
        if depth == 0 and opens == 0 and closes == 0:
            out.append(line)
        depth += opens - closes
    return "\n".join(out)


def verify_dts(dts_path: Path) -> list[str]:
    text = dts_path.read_text(encoding="utf-8")
    nodes = parse_dts_nodes(text)
    errors: list[str] = []

    root_body = nodes.get("/", "")
    root_props = direct_props_only(root_body)
    if f"compatible = {EXPECTED_COMPATIBLE};" not in root_props:
        errors.append(f"root compatible mismatch (expected {EXPECTED_COMPATIBLE})")

    # Verify Unicom 12-MTD partition layout by label + (offset, size).
    part_map: dict[str, tuple[int, int]] = {}
    for path, body in nodes.items():
        if "/partitions/" not in path:
            continue
        props = direct_props_only(body)
        lm = re.search(r'^\s*label\s*=\s*"([^"]+)"\s*;', props, re.M)
        reg = parse_reg_ints(props)
        if lm and reg and len(reg) == 2:
            part_map[lm.group(1)] = (reg[0], reg[1])
    for label, expected in EXPECTED_PARTITIONS:
        got = part_map.get(label)
        if got != expected:
            errors.append(f"partition '{label}' mismatch: got={got} expected={expected}")

    # Verify 32 MiB WOE reserved-memory region was reclaimed (not reserved).
    woe_hits = [parse_reg_ints(direct_props_only(b)) for _, b in find_nodes_by_name(nodes, "buffer@93000000")]
    if woe_hits:
        errors.append(f"buffer@93000000 should be absent after WOE reclamation: got={woe_hits}")
    woe_nodes = find_nodes_by_name(nodes, "woe@19200000")
    for _, body in woe_nodes:
        props = direct_props_only(body)
        if 'status = "okay";' in props:
            errors.append("woe@19200000 must not have status = \"okay\";")

    # Verify ZX279201 + FTTR properties.
    if 'compatible = "zte,zx279201";' not in text:
        errors.append("missing compatible = \"zte,zx279201\";")
    if "zte,split-write;" not in text:
        errors.append("missing zte,split-write;")
    if "zte,companion-fttr;" not in text:
        errors.append("missing zte,companion-fttr;")
    if "zte,woe-ext-desc-32b;" in text:
        errors.append("forbidden zte,woe-ext-desc-32b; present")

    # Verify p0-8/p0-9 belong exclusively to i2c1 and CPU OPPs stay capped at 1200 MHz.
    for node_name in ("pwm@14f10000", "regulator-cpu", "opp-1300000000", "opp-1400000000"):
        hits = find_nodes_by_name(nodes, node_name)
        if not hits:
            errors.append(f"missing DTS node '{node_name}'")
            continue
        props = direct_props_only(hits[0][1])
        if 'status = "disabled";' not in props:
            errors.append(f"node '{node_name}' must have status = \"disabled\";")

    pwm_pins = find_nodes_by_name(nodes, "pwm-pins")
    if not pwm_pins:
        errors.append("missing DTS node 'pwm-pins'")
    else:
        props = direct_props_only(pwm_pins[0][1])
        if re.search(r'"p0-[89]"', props):
            errors.append("pwm-pins must not claim p0-8 or p0-9")

    for cpu_name in ("cpu@0", "cpu@1"):
        hits = find_nodes_by_name(nodes, cpu_name)
        if not hits:
            errors.append(f"missing DTS node '{cpu_name}'")
            continue
        props = direct_props_only(hits[0][1])
        if re.search(r"^\s*cpu-supply\s*=", props, re.M):
            errors.append(f"node '{cpu_name}' must not retain cpu-supply")

    return errors


def verify_fwtool_meta(meta_path: Path) -> list[str]:
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    errors: list[str] = []
    if meta.get("compat_version") != "1.0":
        errors.append(f"fwtool compat_version mismatch: {meta.get('compat_version')!r}")
    if "zte,g7615v2" not in meta.get("supported_devices", []):
        errors.append(f"fwtool supported_devices missing zte,g7615v2: {meta.get('supported_devices')!r}")
    return errors


def verify_sysupgrade_kernel_size(sysup_path: Path) -> tuple[list[str], int]:
    with tarfile.open(sysup_path, "r:*") as tf:
        km = next((m for m in tf.getmembers() if m.name.endswith("/kernel")), None)
        if km is None:
            return [f"missing */kernel inside {sysup_path}"], 0
        if not (0 < km.size <= FIT_KERNEL_HARD_LIMIT):
            return [f"kernel FIT size out of bounds: {km.size} bytes (limit {FIT_KERNEL_HARD_LIMIT})"], km.size
        return [], km.size


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify G7615V2 FerroOS DTS and image artifacts.")
    parser.add_argument("--dts", type=Path, required=True, help="Path to dtc-decompiled g7615v2-final.dts")
    parser.add_argument("--meta", type=Path, help="Path to fwtool-meta.json")
    parser.add_argument("--sysupgrade", type=Path, help="Path to squashfs-sysupgrade.bin")
    args = parser.parse_args()

    errors = verify_dts(args.dts)
    if args.meta:
        errors.extend(verify_fwtool_meta(args.meta))
    kernel_size = 0
    if args.sysupgrade:
        k_errs, kernel_size = verify_sysupgrade_kernel_size(args.sysupgrade)
        errors.extend(k_errs)

    if errors:
        print("VERIFICATION FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(f"OK: DTS verified ({args.dts.name})")
    if args.meta:
        print(f"OK: fwtool metadata verified ({args.meta.name})")
    if args.sysupgrade:
        print(f"OK: FIT kernel size verified: {kernel_size} bytes (<= {FIT_KERNEL_HARD_LIMIT})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
