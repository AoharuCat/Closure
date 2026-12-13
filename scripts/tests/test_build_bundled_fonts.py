#!/usr/bin/env python3
"""A late font-build failure must not leave new fonts with an old manifest.

Use small temporary fixtures and inject compression, staging, and publication
failures; these tests never download or recompress the bundled font assets.
"""

# SPDX-License-Identifier: AGPL-3.0-or-later

import importlib.util
import json
import os
import tempfile
import unittest
from contextlib import ExitStack, redirect_stdout
from io import BytesIO, StringIO
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile


SCRIPT = Path(__file__).resolve().parents[1] / "build-bundled-fonts.py"
SPEC = importlib.util.spec_from_file_location("build_bundled_fonts", SCRIPT)
builder = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(builder)


class BundledFontPublicationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="closure-font-publication-test-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.assets = self.root / "assets/fonts"
        self.licenses = self.root / "LICENSES/fonts"
        self.manifest = self.assets / "MANIFEST.json"
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        for name, value in (("ROOT", self.root), ("ASSETS", self.assets), ("LICENSES", self.licenses)):
            self.stack.enter_context(patch.object(builder, name, value))

        archive = BytesIO()
        with ZipFile(archive, "w") as zip_file:
            zip_file.writestr("OFL.txt", b"Fixture Code OFL\n")
        self.downloads = {
            "GoogleSans-OFL.txt": b"Fixture Sans OFL\n",
            "GoogleSans-TRADEMARKS.txt": b"Fixture trademark\n",
            "NotoSansSC-OFL.txt": b"Fixture Noto OFL\n",
            "GoogleSansCode-v7.001.zip": archive.getvalue(),
            "first.ttf": b"first source",
            "last.ttf": b"last source",
        }
        self.fonts = [
            {
                "file": f"{name}.woff2",
                "family": "Fixture Sans",
                "version": "1.0",
                "style": "normal",
                "download": f"{name}.ttf",
                "member": None,
                "source_bytes": len(self.downloads[f"{name}.ttf"]),
                "source_sha256": builder.sha256(self.downloads[f"{name}.ttf"]),
            }
            for name in ("first", "last")
        ]
        downloads = {
            name: {"url": f"https://fixture.invalid/{name}"}
            for name in self.downloads
        }
        self.stack.enter_context(patch.object(builder, "FONTS", self.fonts))
        self.stack.enter_context(patch.object(builder, "DOWNLOADS", downloads))
        self.stack.enter_context(patch.object(builder, "fetch", side_effect=lambda name, *_: self.downloads[name]))
        self.stack.enter_context(patch.object(builder.importlib.metadata, "version", side_effect=builder.TOOL_VERSIONS.__getitem__))
        self.stack.enter_context(patch.object(builder, "metadata", return_value={
            "names": {str(name_id): [] for name_id in (0, 7, 8, 9, 13, 14)},
        }))
        self.verify = self.stack.enter_context(patch.object(builder, "verify_roundtrip", return_value=(["head"], {})))
        self.compress = self.stack.enter_context(patch.object(builder, "compress", side_effect=self.encode))
        self.stack.enter_context(patch("sys.argv", [str(SCRIPT), "--cache-dir", str(self.root / "cache")]))
        self.stack.enter_context(redirect_stdout(StringIO()))

        self.outputs = {
            **{self.assets / spec["file"]: b"new font " + spec["file"].encode() for spec in self.fonts},
            **{self.licenses / name: b"new license " + name.encode() for name in (
                "GoogleSans-OFL.txt", "GoogleSans-TRADEMARKS.txt", "NotoSansSC-OFL.txt",
                "GoogleSansCode-OFL.txt", "FONT-NOTICES.txt",
            )},
            self.manifest: b'{"new": true}\n',
        }
        for path in self.outputs:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"old " + path.name.encode())
        self.unrelated = self.assets / "unrelated.txt"
        self.unrelated.write_bytes(b"leave this file alone")
        self.original = self.snapshot()

    @staticmethod
    def encode(source, output, **_):
        output.write(b"woff2:" + source.read())

    def snapshot(self):
        return {
            path: (path.read_bytes(), path.stat().st_mtime_ns)
            for directory in (self.assets, self.licenses)
            for path in directory.rglob("*") if path.is_file()
        }

    def assert_original_outputs(self):
        self.assertEqual(self.snapshot(), self.original)
        self.assertEqual(list(self.root.glob(".bundled-fonts-*")), [])

    def test_later_compression_failure_keeps_every_existing_output(self):
        def compress(source, output, **kwargs):
            if source.getvalue() == self.downloads["last.ttf"]:
                raise RuntimeError("injected late compression failure")
            self.encode(source, output, **kwargs)

        self.compress.side_effect = compress
        with patch.object(builder, "publish_outputs") as publish:
            with self.assertRaisesRegex(RuntimeError, "late compression failure"):
                builder.main()
            publish.assert_not_called()
        self.assert_original_outputs()

    def test_later_font_validation_failure_keeps_every_existing_output(self):
        self.verify.side_effect = [(["head"], {}), ValueError("injected late table validation failure")]
        with self.assertRaisesRegex(ValueError, "late table validation failure"):
            builder.main()
        self.assert_original_outputs()

    def test_late_license_and_manifest_staging_failures_do_not_publish(self):
        original_write = Path.write_bytes
        for filename in ("FONT-NOTICES.txt", "MANIFEST.json"):
            with self.subTest(filename=filename):
                def write(path, data):
                    if "prepared" in path.parts and path.name == filename:
                        raise OSError(f"injected staging failure: {filename}")
                    return original_write(path, data)

                with patch.object(Path, "write_bytes", write), patch.object(builder.os, "replace") as replace:
                    with self.assertRaisesRegex(OSError, "staging failure"):
                        builder.publish_outputs(self.outputs)
                    replace.assert_not_called()
                self.assert_original_outputs()

    def test_staged_byte_validation_failure_does_not_publish(self):
        original_read = Path.read_bytes

        def read(path):
            if "prepared" in path.parts and path.name == "MANIFEST.json":
                return b"injected corrupt staged manifest"
            return original_read(path)

        with patch.object(Path, "read_bytes", read), patch.object(builder.os, "replace") as replace:
            with self.assertRaisesRegex(ValueError, "Staged bundled file differs"):
                builder.publish_outputs(self.outputs)
            replace.assert_not_called()
        self.assert_original_outputs()

    def test_late_backup_failure_does_not_publish(self):
        original_copy = builder.shutil.copy2

        def copy(source, destination):
            if source == self.manifest:
                raise OSError("injected late backup failure")
            return original_copy(source, destination)

        with patch.object(builder.shutil, "copy2", copy), patch.object(builder.os, "replace") as replace:
            with self.assertRaisesRegex(OSError, "late backup failure"):
                builder.publish_outputs(self.outputs)
            replace.assert_not_called()
        self.assert_original_outputs()

    def test_manifest_publication_failure_restores_fonts_licenses_and_missing_files(self):
        new_file = self.assets / "new-file.woff2"
        outputs = {new_file: b"newly introduced", **self.outputs}
        original_replace = os.replace

        def replace(source, destination):
            if destination == self.manifest and "prepared" in source.parts:
                raise OSError("injected manifest publication failure")
            return original_replace(source, destination)

        with patch.object(builder.os, "replace", replace):
            with self.assertRaisesRegex(RuntimeError, "manifest publication failure.*previous bundled files restored"):
                builder.publish_outputs(outputs)
        self.assertFalse(new_file.exists())
        self.assert_original_outputs()

    def test_interrupted_publication_restores_prior_outputs(self):
        original_replace = os.replace

        def replace(source, destination):
            if destination == self.manifest and "prepared" in source.parts:
                raise KeyboardInterrupt("injected interruption")
            return original_replace(source, destination)

        with patch.object(builder.os, "replace", replace):
            with self.assertRaisesRegex(RuntimeError, "injected interruption.*previous bundled files restored"):
                builder.publish_outputs(self.outputs)
        self.assert_original_outputs()

    def test_failure_just_after_atomic_replace_restores_that_file_too(self):
        original_replace = os.replace

        def replace(source, destination):
            original_replace(source, destination)
            if destination == self.manifest and "prepared" in source.parts:
                raise KeyboardInterrupt("injected interruption after manifest replacement")

        with patch.object(builder.os, "replace", replace):
            with self.assertRaisesRegex(RuntimeError, "interruption after manifest replacement.*previous bundled files restored"):
                builder.publish_outputs(self.outputs)
        self.assert_original_outputs()

    def test_success_prepares_all_files_and_backups_before_first_replace(self):
        original_replace = os.replace
        checked = False

        def replace(source, destination):
            nonlocal checked
            if not checked:
                transaction = next(self.root.glob(".bundled-fonts-*"))
                for path, data in self.outputs.items():
                    relative = path.relative_to(self.root)
                    self.assertEqual((transaction / "prepared" / relative).read_bytes(), data)
                    self.assertEqual((transaction / "backups" / relative).read_bytes(), self.original[path][0])
                checked = True
            return original_replace(source, destination)

        with patch.object(builder.os, "replace", replace):
            builder.publish_outputs(self.outputs)
        self.assertTrue(checked)
        for path, data in self.outputs.items():
            self.assertEqual(path.read_bytes(), data)
        self.assertEqual(self.unrelated.read_bytes(), self.original[self.unrelated][0])
        self.assertEqual(list(self.root.glob(".bundled-fonts-*")), [])

    def test_failed_rollback_retains_recovery_backup_and_names_failure(self):
        first_font = self.assets / self.fonts[0]["file"]
        original_replace = os.replace

        def replace(source, destination):
            if "prepared" in source.parts and destination == self.manifest:
                raise OSError("injected publication failure")
            if "backups" in source.parts and destination == first_font:
                raise OSError("injected rollback failure")
            return original_replace(source, destination)

        with patch.object(builder.os, "replace", replace):
            with self.assertRaisesRegex(RuntimeError, "Rollback failed:.*Recovery directory retained") as raised:
                builder.publish_outputs(self.outputs)
        self.assertIn(str(self.manifest), str(raised.exception))
        transaction = next(self.root.glob(".bundled-fonts-*"))
        self.assertFalse((transaction / "prepared").exists())
        backup = transaction / "backups" / first_font.relative_to(self.root)
        self.assertEqual(backup.read_bytes(), self.original[first_font][0])
        for path in self.outputs:
            if path != first_font:
                self.assertEqual(path.read_bytes(), self.original[path][0])

    def test_check_mode_does_not_write_or_stage_bundled_outputs(self):
        builder.main()
        before = self.snapshot()
        manifest = json.loads(self.manifest.read_bytes())
        self.assertEqual(manifest["totals"]["selected_ttf_bytes"], sum(len(self.downloads[f"{name}.ttf"]) for name in ("first", "last")))
        with patch("sys.argv", [str(SCRIPT), "--cache-dir", str(self.root / "cache"), "--check"]):
            with patch.object(builder, "publish_outputs") as publish, patch.object(builder.tempfile, "mkdtemp") as stage:
                self.compress.reset_mock()
                builder.main()
                self.compress.assert_not_called()
                publish.assert_not_called()
                stage.assert_not_called()
        self.assertEqual(self.snapshot(), before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
