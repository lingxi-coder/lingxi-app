#!/usr/bin/env python3
"""Negative regressions for host-only native linking and final APK validation."""
import importlib.util
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

HOST = Path(__file__).resolve().parents[2]


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


native = module("native", HOST / "apps/android/native/scripts/mobile-linux-native.py")
apk = module("apk", HOST / "apps/android/native/scripts/verify-mobile-linux-apk.py")
assets = module("assets", HOST / "apps/android/native/scripts/stage-mobile-linux-assets.py")


class NativeIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "sdk"
        self.jni = self.root / "jni"
        self.assets = self.root / "assets"
        entries = []
        for abi, machine in native.ABIS.items():
            for name in native.SUPPORT | {"libandroid_aar.so"}:
                directory = self.jni / abi if name == "libandroid_aar.so" else self.source / "jniLibs" / abi
                directory.mkdir(parents=True, exist_ok=True)
                path = directory / name
                header = bytearray(20)
                header[:6] = b"\x7fELF\x02\x01"
                struct.pack_into("<H", header, 18, machine)
                path.write_bytes(header + name.encode())
                if name in native.SUPPORT:
                    entries.append({"path": path.relative_to(self.source).as_posix(), "abi": abi, "sha256": native.sha256(path)})
        self.manifest = {"kind": "native-support-only", "contains_rust_core": False, "artifacts": entries}
        self.save_manifest()
        (self.root / "sdk-source.json").write_text('{"revision":"pinned"}')
        self.assets.mkdir()
        shutil.copy2(self.source / "native-manifest.json", self.assets / "native-manifest.json")
        shutil.copy2(self.root / "sdk-source.json", self.assets / "mobile-linux-sdk-source.json")
        for name in ("runtime-pins.json", "licenses/NOTICE.md",
                     "licenses/GPL-3.0-only.txt", "licenses/GPL-2.0-or-later.txt",
                     "licenses/LGPL-3.0-or-later.txt", "licenses/talloc-NOTICE.txt"):
            path = self.assets / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("pinned")
        releases = {}
        for abi in native.ABIS:
            rootfs = self.assets / "rootfs" / abi
            rootfs.mkdir(parents=True)
            archive = rootfs / "rootfs.tar.gz.bin"
            archive.write_bytes(f"{abi} rootfs".encode())
            releases[abi] = {"filename": "rootfs.tar.gz", "size_bytes": archive.stat().st_size,
                             "sha256": native.sha256(archive)}
            for name in apk.ROOTFS_EVIDENCE:
                (rootfs / name).write_text("pinned")
        (self.assets / "mobile-linux-pins.json").write_text(json.dumps({"rootfs": {"release_archives": releases}}))

    def save_manifest(self):
        (self.source / "native-manifest.json").write_text(json.dumps(self.manifest))

    def make_apk(self, compression=zipfile.ZIP_DEFLATED, include_assets=True, abis=native.ABIS):
        target = self.root / "app.apk"
        with zipfile.ZipFile(target, "w", compression=compression) as archive:
            for abi in abis:
                for name in native.SUPPORT | {"libandroid_aar.so"}:
                    root = self.source / "jniLibs" if name in native.SUPPORT else self.jni
                    archive.write(root / abi / name, f"lib/{abi}/{name}")
            if include_assets:
                for path in self.assets.rglob("*"):
                    if path.is_file():
                        archive.write(path, f"assets/mobile-linux/{path.relative_to(self.assets).as_posix()}")
        return target

    def test_native_only_and_final_apk(self):
        native.verify(self.source, self.jni)
        apk.verify_apk(self.make_apk(), self.source, self.jni, self.assets)

    def test_single_abi_requires_matching_rootfs_and_rejects_stale_files(self):
        selected = ["arm64-v8a"]
        def verify():
            apk.verify_apk(self.make_apk(abis=selected), self.source, self.jni, self.assets, selected)
        with self.assertRaisesRegex(ValueError, "must match requested"):
            verify()
        pins = self.assets / "mobile-linux-pins.json"
        data = json.loads(pins.read_text())
        del data["rootfs"]["release_archives"]["x86_64"]
        pins.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, "unexpected rootfs ABI"):
            verify()
        shutil.rmtree(self.assets / "rootfs/x86_64")
        verify()
        with self.assertRaisesRegex(ValueError, "must match requested"):
            apk.verify_apk(self.make_apk(), self.source, self.jni, self.assets)

    def test_selected_native_abi_does_not_require_an_unselected_ffi(self):
        (self.jni / "x86_64/libandroid_aar.so").unlink()
        native.verify(self.source, self.jni, ["arm64-v8a"])
        with self.assertRaises(FileNotFoundError):
            native.verify(self.source, self.jni)
        with self.assertRaisesRegex(ValueError, "invalid selected ABIs"):
            native.verify(self.source, self.jni, [])

    def test_full_sdk_core_is_rejected(self):
        self.manifest["contains_rust_core"] = True
        self.save_manifest()
        with self.assertRaisesRegex(ValueError, "second Rust core"):
            native.verify(self.source, self.jni)

    def test_duplicate_host_native_helper_is_rejected(self):
        path = self.source / "jniLibs/arm64-v8a/libproot.so"
        shutil.copy2(path, self.jni / "arm64-v8a/libproot.so")
        with self.assertRaisesRegex(ValueError, "host jniLibs must not contain"):
            native.verify(self.source, self.jni)

    def test_tampered_sdk_artifact_is_rejected(self):
        (self.source / "jniLibs/arm64-v8a/libproot.so").write_bytes(b"modified")
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            native.verify(self.source, self.jni)

    def test_missing_abi_is_rejected(self):
        self.manifest["artifacts"] = [entry for entry in self.manifest["artifacts"] if entry["abi"] == "arm64-v8a"]
        self.save_manifest()
        with self.assertRaisesRegex(ValueError, "both Android ABIs"):
            native.verify(self.source, self.jni)

    def test_wrong_elf_machine_is_rejected(self):
        (self.jni / "arm64-v8a/libandroid_aar.so").write_bytes((self.jni / "x86_64/libandroid_aar.so").read_bytes())
        with self.assertRaisesRegex(ValueError, "architecture"):
            native.verify(self.source, self.jni)

    def test_uncompressed_helpers_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "useLegacyPackaging"):
            apk.verify_apk(self.make_apk(zipfile.ZIP_STORED), self.source, self.jni, self.assets)

    def test_apk_changed_after_staging_is_rejected(self):
        archive = self.make_apk()
        (self.jni / "arm64-v8a/libandroid_aar.so").write_bytes((self.jni / "arm64-v8a/libandroid_aar.so").read_bytes() + b"different")
        with self.assertRaisesRegex(ValueError, "differs from verified staging"):
            apk.verify_apk(archive, self.source, self.jni, self.assets)

    def test_missing_rootfs_assets_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "rootfs assets are missing"):
            apk.verify_apk(self.make_apk(), self.source, self.jni, self.root / "absent-assets")

    def test_apk_without_rootfs_assets_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "assets differ from verified staging"):
            apk.verify_apk(self.make_apk(include_assets=False), self.source, self.jni, self.assets)

    def test_apk_with_removed_shell_helper_is_rejected(self):
        archive = self.make_apk()
        with zipfile.ZipFile(archive, "a") as bundle:
            bundle.writestr("lib/arm64-v8a/libmksh.so", b"removed")
        with self.assertRaisesRegex(ValueError, "removed Android host-shell helpers"):
            apk.verify_apk(archive, self.source, self.jni, self.assets)

    def test_dirty_or_mismatched_maven_source_is_rejected(self):
        root = self.root / "maven"
        root.mkdir()
        for revision, dirty in (("a" * 40, True), ("b" * 40, False)):
            (root / "sdk-artifacts.json").write_text(json.dumps({"source_revision": revision, "source_dirty": dirty}))
            with self.assertRaisesRegex(ValueError, "clean Cargo-locked"):
                native.verify_maven(root, "a" * 40)


class ActiveRootfsEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.sdk, self.input = self.root / "sdk", self.root / "input"
        self.pinned = self.sdk / "docs/mobile-linux/releases/3.24.2-user1/arm64-v8a"
        self.supplied = self.input / "arm64-v8a"
        self.pinned.mkdir(parents=True)
        self.supplied.mkdir(parents=True)
        self.archive = self.supplied / "rootfs.tar.gz"
        self.archive.write_bytes(b"actual release payload")
        self.manifest = {
            "rootfs_version": "3.24.2-user1", "runtime": "android-proot", "platform": "android", "abi": "arm64",
            "archive": {"filename": self.archive.name, "sha256": assets.sha256(self.archive), "size_bytes": self.archive.stat().st_size},
        }
        self.node = {"version": "26.9.0", "url": "https://example.invalid/node.tar.xz", "sha256": "b" * 64,
                     "configure_args": ["--without-npm"], "license": "MIT", "build_packages": {}, "builder_images": {}}
        self.closure = {"arch": "arm64", "artifacts": [{"name": "pinned-apk", "sha256": "c" * 64}]}
        self.pins = {"apk_artifacts": {"arm64-v8a": {"artifacts": self.closure["artifacts"]},
                                       "x86_64": {"artifacts": []}}, "node_source": self.node}
        for name in assets.EVIDENCE_FILES:
            value = (self.manifest if name == "rootfs-manifest.json" else
                     {"source_toolchain_pins_sha256": "a" * 64, "node_provenance": self.node} if name == "producer-inputs.json" else
                     self.closure if name == "apk-closure.json" else {})
            (self.pinned / name).write_text(json.dumps(value))
            shutil.copy2(self.pinned / name, self.supplied / name)

    def inspect(self):
        return assets.inspect_release(self.sdk, self.input, "arm64-v8a", "3.24.2-user1", self.pins)

    def test_stage_filters_before_verification_and_replaces_stale_assets(self):
        output = self.root / "output"
        native_root = self.root / "native"
        pins = self.sdk / "docs/toolchains/runtime-pins.json"
        pins.parent.mkdir(parents=True)
        pins.write_text(json.dumps(dict(self.pins, rootfs_version="3.24.2-user1")))
        for path in (self.sdk / "docs/mobile-linux/LICENSES/NOTICE.md",
                     native_root / "licenses/GPL-3.0-only.txt", native_root / "licenses/GPL-2.0-or-later.txt",
                     native_root / "licenses/LGPL-3.0-or-later.txt", native_root / "licenses/talloc-NOTICE.txt",
                     native_root / "native-manifest.json", self.root / "sdk-source.json",
                     output / "rootfs/x86_64/stale"):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("fixture")
        args = (self.input, output, self.sdk, self.root / "runtime", native_root)
        with patch.object(assets.subprocess, "run") as check:
            with self.assertRaisesRegex(ValueError, "invalid selected"):
                assets.stage(*args, ["invalid"])
            assets.stage(*args, ["arm64-v8a"])
            check.assert_called_once()
            self.assertIn(str(self.archive), check.call_args.args[0])
            self.assertEqual([p.name for p in (output / "rootfs").iterdir()], ["arm64-v8a"])
            for name in ("LGPL-3.0-or-later.txt", "talloc-NOTICE.txt"):
                self.assertEqual((output / "licenses" / name).read_text(), "fixture")
            identity = json.loads((output / "mobile-linux-pins.json").read_text())
            self.assertEqual(identity["rootfs"]["release_archives"], {"arm64-v8a": self.manifest["archive"]})
            with self.assertRaisesRegex(ValueError, "missing or unsafe release evidence"):
                assets.stage(*args)
            self.assertTrue((output / "rootfs/arm64-v8a/rootfs.tar.gz.bin").exists())

    def test_pinned_release_identity(self):
        manifest, archive = self.inspect()
        self.assertEqual(manifest["rootfs_version"], "3.24.2-user1")
        self.assertEqual(archive, self.archive)

    def test_caller_cannot_substitute_min_rootfs_identity(self):
        self.manifest["archive"]["sha256"] = "a" * 64
        (self.supplied / "rootfs-manifest.json").write_text(json.dumps(self.manifest))
        with self.assertRaisesRegex(ValueError, "differs from the locked SDK"):
            self.inspect()

    def test_archive_tampering_rejected(self):
        self.archive.write_bytes(b"different archive")
        with self.assertRaisesRegex(ValueError, "archive differs"):
            self.inspect()

    def test_missing_supported_abi_is_not_filled_with_legacy_pins(self):
        with self.assertRaisesRegex(ValueError, "missing or unsafe release evidence"):
            assets.inspect_release(self.sdk, self.input, "x86_64", "3.24.2", self.pins)

    def test_evidence_requires_active_apk_closure(self):
        self.pins["apk_artifacts"]["arm64-v8a"]["artifacts"] = []
        with self.assertRaisesRegex(ValueError, "APK closure differs"):
            self.inspect()

    def test_evidence_requires_active_node_source(self):
        self.pins["node_source"] = {**self.node, "sha256": "d" * 64}
        with self.assertRaisesRegex(ValueError, "Node source differs"):
            self.inspect()

    def test_ios_base_reader_uses_active_source_pin(self):
        script = (HOST / "apps/ios/native/scripts/build-linux-runtime.sh").read_text()
        reader = script.split("<<'FETCH'\n", 1)[1].split("\nFETCH", 1)[0]
        pins = self.root / "runtime-pins.json"
        pins.write_text(json.dumps({"alpine": {"version": "3.24.2", "minirootfs": {"aarch64": {
            "url": "https://invalid.example/not-requested", "sha256": assets.sha256(self.archive),
        }}}}))
        result = subprocess.run([sys.executable, "-c", reader, str(pins), str(self.archive)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "3.24.2")
        pins.write_text(json.dumps({"rootfs": {"version": "3.21.3", "archives": {}}}))
        result = subprocess.run([sys.executable, "-c", reader, str(pins), str(self.archive)], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)


if __name__ == "__main__":
    unittest.main()
