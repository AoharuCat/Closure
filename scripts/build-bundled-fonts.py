#!/usr/bin/env python3
"""Rebuild Closure's complete, version-pinned bundled fonts (no subsetting).

Dependencies: fonttools==4.51.0 Brotli==1.0.9 (Python 3.12 tested).
Run from any directory: python scripts/build-bundled-fonts.py
Use --check to verify assets/licenses against cached or downloaded source fonts
without changing bundled files. Downloads go to the ignored .scratch directory.
Rebuilds prepare and validate every output before publication. Failed publication
restores prior files; failed rollback reports the retained recovery-backup path.
"""

# SPDX-License-Identifier: AGPL-3.0-or-later

import argparse
import hashlib
import importlib.metadata
import json
import os
import shutil
import tempfile
from io import BytesIO
from pathlib import Path
from urllib.request import Request, urlopen
from zipfile import ZipFile

from fontTools.ttLib import TTFont
from fontTools.ttLib.woff2 import compress, decompress


ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "apps/desktop/client/ui/src/shared/assets/fonts"
LICENSES = ROOT / "LICENSES/fonts"
TOOL_VERSIONS = {"fonttools": "4.51.0", "Brotli": "1.0.9"}

# Release archives are pinned by SHA-256; raw files also use immutable commits.
DOWNLOADS = {
    "GoogleSans-v14.000.zip": {
        "url": "https://github.com/googlefonts/googlesans/releases/download/v14.000/GoogleSans-v14.000.zip",
        "bytes": 34886516,
        "sha256": "d338f0e74f5eabead86a85b87edf4cc50cd6561196dbe173d1db4139e95b3ca7",
    },
    "NotoSansSC-VF.ttf": {
        "url": "https://raw.githubusercontent.com/notofonts/noto-cjk/523d033d6cb47f4a80c58a35753646f5c3608a78/Sans/Variable/TTF/Subset/NotoSansSC-VF.ttf",
        "bytes": 17773132,
        "sha256": "d68bafcb48a2707749396aa12bbbd833cb70401f3a9a689fd2902c7e0d295964",
        "git_blob_sha1": "5371a543be5fc670c7cdee9760c03554ee3e9b8e",
    },
    "GoogleSansCode-v7.001.zip": {
        "url": "https://github.com/googlefonts/googlesans-code/releases/download/v7.001/GoogleSansCode-v7.001.zip",
        "bytes": 248337,
        "sha256": "eebba2a438882396e8530cad6d6cb80182b0afb6e9e0ad07b7340359a53ba2e9",
    },
    "GoogleSans-OFL.txt": {
        "url": "https://raw.githubusercontent.com/googlefonts/googlesans/5c8f512c5fb42a7be099b951a7c097f96209c78e/OFL.txt",
        "bytes": 4397,
        "sha256": "831b6e041705873c3e6efb18c4c96202bc41c8be42a456d3d26c47abf14816d0",
    },
    "GoogleSans-TRADEMARKS.txt": {
        "url": "https://raw.githubusercontent.com/googlefonts/googlesans/5c8f512c5fb42a7be099b951a7c097f96209c78e/TRADEMARKS.txt",
        "bytes": 1471,
        "sha256": "9b75a5efcc2de1e1aa214a896c4d58a5544c1d88cb1e3fb7a42281404ff10708",
    },
    "NotoSansSC-OFL.txt": {
        "url": "https://raw.githubusercontent.com/notofonts/noto-cjk/523d033d6cb47f4a80c58a35753646f5c3608a78/LICENSE",
        "bytes": 4301,
        "sha256": "6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2",
    },
}

FONTS = [
    {
        "file": "google-sans.woff2",
        "family": "Google Sans",
        "version": "14.000",
        "style": "normal",
        "release_tag": "v14.000",
        "source_commit": "5c8f512c5fb42a7be099b951a7c097f96209c78e",
        "download": "GoogleSans-v14.000.zip",
        "member": "build/GoogleSans/variable/GoogleSans[GRAD,opsz,wght].ttf",
        "source_bytes": 4974940,
        "source_sha256": "d0a87d835a944b8b40d0e82a5651bb59ab97b936a2aeed5946eb57e7b2a3a90a",
        "license": "GoogleSans-OFL.txt",
    },
    {
        "file": "google-sans-italic.woff2",
        "family": "Google Sans",
        "version": "14.000",
        "style": "italic",
        "release_tag": "v14.000",
        "source_commit": "5c8f512c5fb42a7be099b951a7c097f96209c78e",
        "download": "GoogleSans-v14.000.zip",
        "member": "build/GoogleSans/variable/GoogleSans-Italic[GRAD,opsz,wght].ttf",
        "source_bytes": 5079424,
        "source_sha256": "b6662abd2131cad1b248750149a7f2b644f871ebcc9af7fe4cd1135cd290b6d1",
        "license": "GoogleSans-OFL.txt",
    },
    {
        "file": "noto-sans-sc.woff2",
        "family": "Noto Sans SC",
        "version": "2.004",
        "style": "normal",
        "release_tag": "Sans2.004",
        "source_commit": "523d033d6cb47f4a80c58a35753646f5c3608a78",
        "download": "NotoSansSC-VF.ttf",
        "member": None,
        "source_bytes": 17773132,
        "source_sha256": "d68bafcb48a2707749396aa12bbbd833cb70401f3a9a689fd2902c7e0d295964",
        "license": "NotoSansSC-OFL.txt",
    },
    {
        "file": "google-sans-code.woff2",
        "family": "Google Sans Code",
        "version": "7.001",
        "style": "normal",
        "release_tag": "v7.001",
        "source_commit": "f9e36cea20d34ecc9b61c09609fe02e1438364fc",
        "download": "GoogleSansCode-v7.001.zip",
        "member": "GoogleSansCode[MONO,wght].ttf",
        "source_bytes": 268264,
        "source_sha256": "74642762fae66d5883077794a763e1086394b8cb72f2623e456e06359dc5c64b",
        "license": "GoogleSansCode-OFL.txt",
    },
    {
        "file": "google-sans-code-italic.woff2",
        "family": "Google Sans Code",
        "version": "7.001",
        "style": "italic",
        "release_tag": "v7.001",
        "source_commit": "f9e36cea20d34ecc9b61c09609fe02e1438364fc",
        "download": "GoogleSansCode-v7.001.zip",
        "member": "GoogleSansCode-Italic[MONO,wght].ttf",
        "source_bytes": 284556,
        "source_sha256": "57d0d5fb5868b33a5802fed8a36197197f95014dd775836e176045cf81e60dfe",
        "license": "GoogleSansCode-OFL.txt",
    },
]


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def fetch(name, spec, cache):
    path = cache / name
    if path.exists():
        data = path.read_bytes()
    else:
        print(f"Downloading {name}", flush=True)
        request = Request(spec["url"], headers={"User-Agent": "Closure-bundled-fonts/1.0"})
        with urlopen(request, timeout=60) as response:
            data = response.read()
    if len(data) != spec["bytes"] or sha256(data) != spec["sha256"]:
        raise ValueError(f"Pinned source verification failed: {name}")
    if "git_blob_sha1" in spec:
        blob_sha = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        if blob_sha != spec["git_blob_sha1"]:
            raise ValueError(f"Git blob verification failed: {name}")
    if not path.exists():
        path.write_bytes(data)
    return data


def normalized_head(data):
    # WOFF2 sets head.flags bit 11 and recalculates the SFNT checksum adjustment.
    # Neither field changes outlines, metrics, names, coverage, or layout.
    data = bytearray(data)
    data[8:12] = b"\0" * 4
    flags = int.from_bytes(data[16:18], "big") & ~(1 << 11)
    data[16:18] = flags.to_bytes(2, "big")
    return bytes(data)


def verify_roundtrip(source, encoded):
    decoded = BytesIO()
    decompress(BytesIO(encoded), decoded)
    with TTFont(BytesIO(source), lazy=True) as original, TTFont(decoded, lazy=True) as restored:
        tables = sorted(original.reader.keys())
        omitted_tables = {}
        # FontTools drops DSIG because a signature cannot authenticate converted
        # bytes. The pinned Noto font has the canonical empty DSIG, no signatures.
        if "DSIG" in tables and "DSIG" not in restored.reader:
            if original.reader["DSIG"] != b"\x00\x00\x00\x01\x00\x00\x00\x00":
                raise ValueError("Refusing to discard a non-empty digital-signature table")
            tables.remove("DSIG")
            omitted_tables["DSIG"] = "Empty signature table (version 1, zero signatures); dropped by WOFF2 encoder"
        if tables != sorted(restored.reader.keys()):
            raise ValueError("WOFF2 round trip changed the font table set")
        for tag in tables:
            before, after = original.reader[tag], restored.reader[tag]
            if tag == "head":
                before, after = normalized_head(before), normalized_head(after)
            if before != after:
                raise ValueError(f"WOFF2 round trip changed table: {tag}")
        return tables, omitted_tables


def metadata(source, spec):
    with TTFont(BytesIO(source)) as font:
        names = {
            str(name_id): sorted({record.toUnicode() for record in font["name"].names if record.nameID == name_id})
            for name_id in (0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 13, 14, 16, 17)
        }
        if spec["family"] not in names["1"]:
            raise ValueError(f"Unexpected font family: {spec['file']}")
        if not any(value.startswith(f"Version {spec['version']}") for value in names["5"]):
            raise ValueError(f"Unexpected font version: {spec['file']}")
        axes = [
            {"tag": axis.axisTag, "min": axis.minValue, "default": axis.defaultValue, "max": axis.maxValue}
            for axis in font["fvar"].axes
        ]
        cmap = font.getBestCmap()
        if spec["family"] == "Noto Sans SC":
            if font["maxp"].numGlyphs != 31036 or len(cmap) != 30890:
                raise ValueError("Noto Sans SC full regional repertoire changed")
            if any(ord(char) not in cmap for char in "星轨观测者，。“”你好世界"):
                raise ValueError("Noto Sans SC Chinese/punctuation coverage missing")
        if spec["family"] == "Google Sans Code":
            widths = {font["hmtx"][cmap[codepoint]][0] for codepoint in range(32, 127)}
            if len(widths) != 1:
                raise ValueError("Default Google Sans Code ASCII advances are not monospace")
        return {
            "names": names,
            "font_revision": font["head"].fontRevision,
            "units_per_em": font["head"].unitsPerEm,
            "glyph_count": font["maxp"].numGlyphs,
            "best_cmap_codepoints": len(cmap),
            "axes": axes,
        }


def check_outputs(outputs):
    for path, data in outputs.items():
        if not path.exists() or path.read_bytes() != data:
            raise ValueError(f"Bundled file differs or is missing: {path.relative_to(ROOT)}")


def publish_outputs(outputs):
    # Keep staging and backups on the destination filesystem for atomic replaces.
    for path in outputs:
        path.relative_to(ROOT)
        path.resolve().relative_to(ROOT)
        if path.is_symlink():
            raise ValueError(f"Refusing to replace a bundled-file symlink: {path}")
    transaction = Path(tempfile.mkdtemp(prefix=".bundled-fonts-", dir=ROOT))
    prepared = transaction / "prepared"
    backups = transaction / "backups"
    files = []
    published = []
    keep_backups = False
    try:
        # Finish every staged write and backup before touching any bundled file.
        for destination, data in outputs.items():
            relative = destination.relative_to(ROOT)
            staged = prepared / relative
            staged.parent.mkdir(parents=True, exist_ok=True)
            staged.write_bytes(data)
            if staged.read_bytes() != data:
                raise ValueError(f"Staged bundled file differs: {relative}")
            backup = None
            if destination.exists():
                backup = backups / relative
                backup.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(destination, backup)
                if backup.read_bytes() != destination.read_bytes():
                    raise ValueError(f"Bundled-file backup differs: {relative}")
            files.append((destination, staged, backup))
        try:
            for destination, staged, backup in files:
                destination.parent.mkdir(parents=True, exist_ok=True)
                # Register first so an interruption just after replace is recoverable.
                published.append((destination, backup))
                os.replace(staged, destination)
        except BaseException as error:
            failed_destination = destination
            rollback_errors = []
            for destination, backup in reversed(published):
                try:
                    if backup is None:
                        destination.unlink(missing_ok=True)
                    elif (
                        destination == failed_destination
                        and destination.exists()
                        and destination.read_bytes() == backup.read_bytes()
                        and destination.stat().st_mtime_ns == backup.stat().st_mtime_ns
                    ):
                        # A rejected atomic replace can leave the original untouched.
                        continue
                    else:
                        os.replace(backup, destination)
                except BaseException as rollback_error:
                    rollback_errors.append(f"{destination}: {rollback_error}")
            if rollback_errors:
                keep_backups = True
                raise RuntimeError(
                    f"Bundled-font publication failed at {failed_destination}: {error}. "
                    f"Rollback failed: {'; '.join(rollback_errors)}. "
                    f"Recovery directory retained at {transaction}"
                ) from error
            raise RuntimeError(
                f"Bundled-font publication failed at {failed_destination}: {error}; "
                "previous bundled files restored"
            ) from error
    finally:
        if keep_backups:
            shutil.rmtree(prepared)
        else:
            shutil.rmtree(transaction)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", type=Path, default=ROOT / ".scratch/bundled-fonts")
    parser.add_argument("--check", action="store_true", help="Verify only; do not rewrite bundled assets/licenses")
    args = parser.parse_args()
    for package, expected in TOOL_VERSIONS.items():
        if importlib.metadata.version(package) != expected:
            raise ValueError(f"Reproduction requires {package}=={expected}; use a local virtual environment")
    args.cache_dir.mkdir(parents=True, exist_ok=True)
    downloads = {name: fetch(name, spec, args.cache_dir) for name, spec in DOWNLOADS.items()}
    licenses = {name: downloads[name] for name in ("GoogleSans-OFL.txt", "GoogleSans-TRADEMARKS.txt", "NotoSansSC-OFL.txt")}
    with ZipFile(BytesIO(downloads["GoogleSansCode-v7.001.zip"])) as archive:
        licenses["GoogleSansCode-OFL.txt"] = archive.read("OFL.txt")

    outputs = {}
    entries = []
    notices = [
        "Closure bundled fonts: upstream embedded notices",
        "===============================================",
        "",
        "All font software is distributed under SIL Open Font License 1.1.",
        "Complete upstream license files and Google Sans trademark terms are in this directory.",
        "Name-table text below is copied verbatim from the selected original fonts.",
        "Upstream notices are preserved even where copyright headers differ.",
        "Closure converts the complete TTFs to WOFF2; no glyph subsetting, renaming,",
        "axis instancing, outline edits, or layout/metric changes are performed.",
        "Noto's empty digital-signature table is omitted by the WOFF2 encoder.",
        "Noto Sans SC retains the entire upstream SC regional font, not the full CJK collection.",
        "",
    ]
    for spec in FONTS:
        download = downloads[spec["download"]]
        if spec["member"] is None:
            source = download
        else:
            with ZipFile(BytesIO(download)) as archive:
                source = archive.read(spec["member"])
        if len(source) != spec["source_bytes"] or sha256(source) != spec["source_sha256"]:
            raise ValueError(f"Selected TTF verification failed: {spec['file']}")
        details = metadata(source, spec)
        print(f"{'Verifying' if args.check else 'Converting'} {spec['file']}", flush=True)
        path = ASSETS / spec["file"]
        if args.check:
            encoded = path.read_bytes()
        else:
            output = BytesIO()
            # Disabling WOFF2 table transforms preserves every raw SFNT table.
            compress(BytesIO(source), output, transform_tables=[])
            encoded = output.getvalue()
        preserved_tables, omitted_tables = verify_roundtrip(source, encoded)
        outputs[path] = encoded
        entries.append({
            **spec,
            "source_url": DOWNLOADS[spec["download"]]["url"],
            "woff2_bytes": len(encoded),
            "woff2_sha256": sha256(encoded),
            **details,
            "verification": {
                "whole_font_no_subsetting": True,
                "all_retained_sfnt_tables_byte_identical": preserved_tables,
                "omitted_tables": omitted_tables,
                "head_exceptions": ["checkSumAdjustment", "flags bit 11 (WOFF2 compression flag)"],
                "ascii_default_advances_monospace": spec["family"] == "Google Sans Code",
            },
        })
        notices += [f"{spec['file']} — {spec['family']} {spec['version']} ({spec['style']})", "-" * 72]
        for name_id, label in ((0, "Copyright"), (7, "Trademark"), (8, "Manufacturer"), (9, "Designer"), (13, "License"), (14, "License URL")):
            values = details["names"][str(name_id)]
            if values:
                notices += [f"{label} (name ID {name_id}):", *values, ""]
        notices.append("")
        print(f"OK {spec['file']}: {len(encoded):,} bytes; {len(preserved_tables)} tables preserved", flush=True)

    licenses["FONT-NOTICES.txt"] = ("\n".join(notices).rstrip() + "\n").encode("utf-8")
    for filename, data in licenses.items():
        outputs[LICENSES / filename] = data
    license_entries = []
    for filename, data in licenses.items():
        item = {"file": f"LICENSES/fonts/{filename}", "bytes": len(data), "sha256": sha256(data)}
        if filename in DOWNLOADS:
            item["source_url"] = DOWNLOADS[filename]["url"]
        elif filename == "GoogleSansCode-OFL.txt":
            item["source_url"] = DOWNLOADS["GoogleSansCode-v7.001.zip"]["url"]
            item["archive_member"] = "OFL.txt"
        else:
            item["source"] = "Original fonts' embedded name tables; copied verbatim"
        license_entries.append(item)
    manifest = {
        "schema_version": 1,
        "conversion": {
            "script": "scripts/build-bundled-fonts.py",
            "dependencies": TOOL_VERSIONS,
            "woff2_table_transforms": [],
            "subsetting": False,
            "font_names_unchanged": True,
            "timestamp_recalculation": False,
            "command": "python scripts/build-bundled-fonts.py",
        },
        "downloads": DOWNLOADS,
        "fonts": entries,
        "licenses": license_entries,
        "totals": {
            "selected_ttf_bytes": sum(item["source_bytes"] for item in entries),
            "woff2_bytes": sum(item["woff2_bytes"] for item in entries),
        },
    }
    outputs[ASSETS / "MANIFEST.json"] = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if args.check:
        check_outputs(outputs)
    else:
        publish_outputs(outputs)
    print(json.dumps(manifest["totals"]), flush=True)


if __name__ == "__main__":
    main()
