#!/usr/bin/env python3
"""Build Closure Unified Research Engine Sidecar with Nuitka --standalone.

Run with unbuffered output (`python -u scripts/research-engine/build-research-engine.py`).
Compiles `scripts/research-engine/server.py` into a standalone bundle containing
SearXNG + Trafilatura + curl_cffi and places it into the output directory
(default: `~/.cache/closure-local-runtimes/research-engine-0.5.0`).
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path

VERSION = "0.5.0"
SCRIPT_DIR = Path(__file__).resolve().parent
SERVER_PY = SCRIPT_DIR / "server.py"
SETTINGS_YML = SCRIPT_DIR / "settings.yml"
DEFAULT_OUTPUT_DIR = Path.home() / ".cache" / "closure-local-runtimes" / f"research-engine-{VERSION}"

LICENSES_NOTICE = """Closure Unified Research Engine Sidecar — Third-Party Licenses
================================================================

This sidecar bundles the following open-source components:

1. SearXNG — GNU Affero General Public License v3.0 (AGPL-3.0-only)
   https://github.com/searxng/searxng

2. Trafilatura — Apache License 2.0 (Apache-2.0)
   https://github.com/adbar/trafilatura

3. curl_cffi — MIT License
   https://github.com/lexiforest/curl_cffi

4. charset-normalizer — MIT License
   https://github.com/Ousret/charset_normalizer
"""


def _log(msg: str) -> None:
    print(f"[build-research-engine] {msg}", flush=True)


def _format_size(num_bytes: int) -> str:
    mib = num_bytes / (1024 * 1024)
    return f"{mib:.2f} MiB ({num_bytes:,} B)"


def _measure_dir(root: Path) -> tuple[int, int]:
    """Fast directory size walk using os.scandir (no per-file realpath)."""
    files = 0
    total_bytes = 0
    stack = [str(root)]
    while stack:
        cur = stack.pop()
        with os.scandir(cur) as it:
            for entry in it:
                try:
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(entry.path)
                    elif entry.is_file(follow_symlinks=False):
                        files += 1
                        total_bytes += entry.stat(follow_symlinks=False).st_size
                except OSError:
                    continue
    return files, total_bytes


def _create_zip(source_dir: Path, zip_path: Path) -> int:
    zip_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        stack = [str(source_dir)]
        while stack:
            cur = stack.pop()
            with os.scandir(cur) as it:
                for entry in it:
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(entry.path)
                    elif entry.is_file(follow_symlinks=False):
                        arcname = os.path.relpath(entry.path, str(source_dir)).replace("\\", "/")
                        zf.write(entry.path, arcname)
    return zip_path.stat().st_size


CURATED_SEARX_ENGINE_FILES = (
    "__init__.py",
    "arxiv.py",
    "baidu.py",
    "bing.py",
    "brave.py",
    "duckduckgo.py",
    "github.py",
    "mediawiki.py",
    "qwant.py",
    "sogou.py",
    "startpage.py",
    "wikidata.py",
    "wikipedia.py",
)


def _locate_searx_package_dir(python_exe: str) -> Path:
    probe = subprocess.run(
        [python_exe, "-c", "import searx, pathlib; print(pathlib.Path(searx.__file__).resolve().parent)"],
        capture_output=True,
        text=True,
        check=True,
    )
    return Path(probe.stdout.strip())


def _copy_searx_runtime_assets(searx_src_dir: Path, dist_dir: Path) -> None:
    """Copy SearXNG disk-loaded runtime assets (curated engines/*.py, settings.yml, data/).

    SearXNG dynamically loads engines via `load_module(name + '.py', ENGINE_DIR)` from
    filesystem paths and reads `settings.yml` + `data/*.json` relative to `searx.__file__`.
    Copying only the curated engine files + data/ skips unused 300+ engines, static/,
    templates/, and translations/ (~10 MiB savings + much faster Nuitka builds).
    """
    dst_searx = dist_dir / "searx"
    dst_searx.mkdir(parents=True, exist_ok=True)

    # 1. Default settings.yml + empty static/ and templates/ dirs required by searx.settings_loader
    default_settings = searx_src_dir / "settings.yml"
    if default_settings.is_file():
        shutil.copy2(default_settings, dst_searx / "settings.yml")
    for placeholder_dir in ("static", "templates"):
        pdir = dst_searx / placeholder_dir
        pdir.mkdir(parents=True, exist_ok=True)
        (pdir / ".keep").write_text("", encoding="utf-8")

    # 2. Curated engines/*.py loaded via load_module()
    src_engines = searx_src_dir / "engines"
    dst_engines = dst_searx / "engines"
    dst_engines.mkdir(parents=True, exist_ok=True)
    copied_engines = 0
    for fname in CURATED_SEARX_ENGINE_FILES:
        src_file = src_engines / fname
        if src_file.is_file():
            shutil.copy2(src_file, dst_engines / fname)
            copied_engines += 1

    # 3. searx/data/*, searx/answerers/*, searx/plugins/* (scanned via filesystem in SearXNG)
    for subdir_name in ("data", "answerers", "plugins"):
        src_sub = searx_src_dir / subdir_name
        dst_sub = dst_searx / subdir_name
        if src_sub.is_dir():
            shutil.copytree(
                src_sub,
                dst_sub,
                dirs_exist_ok=True,
                ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
            )

    _log(f"copied SearXNG runtime assets: {copied_engines} curated engine .py files + data/ + answerers/ + plugins/ + settings.yml")


def _build_nuitka_command(python_exe: str, build_dir: Path, extra_args: list[str]) -> list[str]:
    is_win = sys.platform == "win32"
    exe_name = "closure-research-engine.exe" if is_win else "closure-research-engine"

    cmd = [
        python_exe,
        "-u",
        "-m",
        "nuitka",
        "--standalone",
        "--assume-yes-for-downloads",
        f"--output-dir={build_dir}",
        f"--output-filename={exe_name}",
        # SearXNG core packages (curated engines/*.py are copied on disk for load_module())
        "--include-module=searx",
        "--include-module=searx._settings",
        "--include-module=searx.brand",
        "--include-module=searx.cache",
        "--include-module=searx.exceptions",
        "--include-module=searx.extended_types",
        "--include-module=searx.external_bang",
        "--include-module=searx.external_urls",
        "--include-module=searx.locales",
        "--include-module=searx.openmetrics",
        "--include-module=searx.results",
        "--include-module=searx.settings_defaults",
        "--include-module=searx.settings_loader",
        "--include-module=searx.sqlitedb",
        "--include-module=searx.sxng_locales",
        "--include-module=searx.utils",
        "--include-module=searx.version",
        "--include-module=searx.weather",
        "--include-module=searx.wikidata",
        "--include-module=searx.wikidata_properties",
        "--include-module=searx.wikidata_units",
        "--include-module=searx.engines",
        "--include-module=searx.engines.wikipedia",
        "--include-package=searx.answerers",
        "--include-package=searx.data",
        "--include-package=searx.enginelib",
        "--include-package=searx.metrics",
        "--include-package=searx.network",
        "--include-package=searx.plugins",
        "--include-package=searx.result_types",
        "--include-package=searx.search",
        # Core fetch & extraction packages
        "--include-package=trafilatura",
        "--include-package=curl_cffi",
        "--include-package=charset_normalizer",
        "--include-package=lxml",
        "--include-package=courlan",
        "--include-package=htmldate",
        "--include-package=certifi",
        "--include-package=babel",
        "--include-package=flask",
        "--include-package=flask_babel",
        "--include-package=markdown_it",
        "--include-package=msgspec",
        "--include-module=pygments",
        "--include-module=pygments.formatter",
        "--include-module=pygments.formatters",
        "--include-module=pygments.formatters._mapping",
        "--include-module=pygments.formatters.html",
        "--include-module=pygments.lexers",
        "--include-module=pygments.lexers._mapping",
        "--include-module=pygments.modeline",
        "--include-module=pygments.plugin",
        "--include-module=pygments.styles",
        "--include-module=pygments.styles._mapping",
        "--include-module=pygments.styles.default",
        "--include-module=pygments.token",
        "--include-module=pygments.util",
        "--include-package=isodate",
        "--include-package=dateutil",
        "--include-package-data=curl_cffi",
        "--include-package-data=certifi",
        "--include-package-data=trafilatura",
        "--include-package-data=courlan",
        "--include-package-data=htmldate",
        "--include-package-data=babel",
        f"--include-data-file={SETTINGS_YML}=settings.yml",
        # Prune heavy unused dev/GUI/ML/webapp/valkey modules to keep bundle lean.
        "--nofollow-import-to=tkinter",
        "--nofollow-import-to=matplotlib",
        "--nofollow-import-to=numpy",
        "--nofollow-import-to=scipy",
        "--nofollow-import-to=pandas",
        "--nofollow-import-to=PIL",
        "--nofollow-import-to=pytest",
        "--nofollow-import-to=IPython",
        "--nofollow-import-to=valkey",
        "--nofollow-import-to=redis",
        "--nofollow-import-to=uvloop",
        "--nofollow-import-to=searx.webapp",
        "--nofollow-import-to=searx.botdetection",
        "--nofollow-import-to=searx.valkeydb",
        "--nofollow-import-to=searx.valkeylib",
        "--nofollow-import-to=searx.limiter",
        "--nofollow-import-to=searx.favicons",
    ]
    if is_win:
        # Console subsystem hidden by Electron `windowsHide: true` while preserving stdio pipes.
        cmd.append("--windows-console-mode=force")
    cmd.extend(extra_args)
    cmd.append(str(SERVER_PY))
    return cmd


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(line_buffering=True)
        except Exception:
            pass

    parser = argparse.ArgumentParser(description="Build Closure Research Engine standalone binary with Nuitka.")
    parser.add_argument("--python", default=sys.executable, help="Python executable inside isolated build venv")
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR, help="Final standalone output directory")
    parser.add_argument("--zip-out", type=Path, default=None, help="Optional zip archive output path")
    parser.add_argument("--timeout", type=int, default=2400, help="Hard timeout in seconds (default: 2400)")
    parser.add_argument("--keep-build-dir", action="store_true", help="Keep temporary Nuitka build directory")
    parser.add_argument("--extra-nuitka-arg", action="append", default=[], help="Extra flag passed to Nuitka")
    args = parser.parse_args()

    if not SERVER_PY.is_file():
        _log(f"ERROR: missing server.py at {SERVER_PY}")
        return 1
    if not SETTINGS_YML.is_file():
        _log(f"ERROR: missing settings.yml at {SETTINGS_YML}")
        return 1

    output_dir: Path = args.output_dir.resolve()
    t0 = time.monotonic()

    _log(f"python={args.python}")
    _log(f"platform={platform.system().lower()}-{platform.machine().lower()}")
    _log(f"output_dir={output_dir}")

    # Verify core imports in target Python before spending minutes compiling
    probe_code = (
        "import searx, trafilatura, curl_cffi, charset_normalizer, nuitka; "
        "print('OK', getattr(trafilatura, '__version__', '?'), getattr(curl_cffi, '__version__', '?'))"
    )
    probe = subprocess.run([args.python, "-c", probe_code], capture_output=True, text=True)
    if probe.returncode != 0:
        _log(f"ERROR: dependency preflight failed:\n{probe.stdout}\n{probe.stderr}")
        return 2
    _log(f"preflight: {probe.stdout.strip()}")

    build_parent = Path(tempfile.mkdtemp(prefix="closure-research-nuitka-"))
    _log(f"temp build dir: {build_parent}")

    try:
        cmd = _build_nuitka_command(args.python, build_parent, args.extra_nuitka_arg)
        _log("starting Nuitka compilation...")
        _log("command: " + " ".join(cmd))

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
            env={**os.environ, "PYTHONUNBUFFERED": "1"},
        )

        last_beat = time.monotonic()
        assert proc.stdout is not None
        for line in proc.stdout:
            sys.stdout.write(line)
            sys.stdout.flush()
            now = time.monotonic()
            if now - t0 > args.timeout:
                proc.kill()
                _log(f"TIMEOUT: Nuitka build exceeded {args.timeout}s")
                return 124
            if now - last_beat >= 15.0:
                _log(f"[heartbeat] elapsed={now - t0:.1f}s compiling...")
                last_beat = now

        rc = proc.wait()
        if rc != 0:
            _log(f"ERROR: Nuitka exited with code {rc}")
            return rc

        dist_dir = build_parent / "server.dist"
        if not dist_dir.is_dir():
            _log(f"ERROR: expected Nuitka dist dir not found: {dist_dir}")
            return 3

        exe_name = "closure-research-engine.exe" if sys.platform == "win32" else "closure-research-engine"
        exe_path = dist_dir / exe_name
        if not exe_path.is_file():
            _log(f"ERROR: expected binary not found: {exe_path}")
            return 3

        # Copy SearXNG disk-loaded curated engines/*.py, data/, and default settings.yml
        searx_src_dir = _locate_searx_package_dir(args.python)
        _copy_searx_runtime_assets(searx_src_dir, dist_dir)

        # Ensure settings.yml and LICENSES.txt are present at bundle root
        if not (dist_dir / "settings.yml").is_file():
            shutil.copy2(SETTINGS_YML, dist_dir / "settings.yml")
        (dist_dir / "LICENSES.txt").write_text(LICENSES_NOTICE, encoding="utf-8")

        file_count, total_bytes = _measure_dir(dist_dir)
        manifest = {
            "version": VERSION,
            "platform": sys.platform,
            "arch": platform.machine().lower(),
            "executable": exe_name,
            "fileCount": file_count + 1,  # include manifest.json itself
            "totalBytes": total_bytes,
            "builtAt": datetime.now(timezone.utc).isoformat(),
        }
        (dist_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        file_count, total_bytes = _measure_dir(dist_dir)
        manifest["fileCount"] = file_count
        manifest["totalBytes"] = total_bytes
        (dist_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

        # Atomically replace output_dir
        output_dir.parent.mkdir(parents=True, exist_ok=True)
        staging_dst = output_dir.parent / f".{output_dir.name}.staging-{os.getpid()}"
        backup_dst = output_dir.parent / f".{output_dir.name}.backup-{os.getpid()}"
        if staging_dst.exists():
            shutil.rmtree(staging_dst, ignore_errors=True)
        _log(f"copying standalone bundle to {output_dir} ...")
        shutil.copytree(dist_dir, staging_dst)

        moved_old = False
        if output_dir.exists():
            if backup_dst.exists():
                shutil.rmtree(backup_dst, ignore_errors=True)
            output_dir.rename(backup_dst)
            moved_old = True
        try:
            staging_dst.rename(output_dir)
        except Exception:
            if moved_old and backup_dst.exists():
                backup_dst.rename(output_dir)
            raise
        if moved_old and backup_dst.exists():
            shutil.rmtree(backup_dst, ignore_errors=True)

        elapsed = time.monotonic() - t0
        _log(f"SUCCESS: unpacked={file_count:,} files, {_format_size(total_bytes)}, elapsed={elapsed:.1f}s")
        _log(f"binary: {output_dir / exe_name}")

        if args.zip_out:
            zip_bytes = _create_zip(output_dir, args.zip_out.resolve())
            _log(f"zip: {args.zip_out.resolve()} ({_format_size(zip_bytes)})")

        return 0
    finally:
        if not args.keep_build_dir:
            shutil.rmtree(build_parent, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
