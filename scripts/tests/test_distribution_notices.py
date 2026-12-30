#!/usr/bin/env python3
"""Isolated distribution fixtures exercise both package layouts without network or credentials."""
import hashlib
import io
import tarfile
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


gate = load("distribution", "scripts/mobile-linux/verify-distribution-notices.py")
stage = load("ios_stage", "apps/ios/native/scripts/stage-rootfs.py")


def encode(value):
    return json.dumps(value).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


class DistributionTests(unittest.TestCase):
    def put(self, path, data, reviewed=False):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        if reviewed:
            self.delivery["files"][str(path.relative_to(self.evidence))] = sha(data)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.sdk = sdk = self.root / "sdk"
        self.runtime = self.root / "runtime"
        self.evidence = ev = self.root / "release"
        self.delivery = {"schema_version": 1, "files": {}}
        self.identity = {"source": "git+fixture", "revision": "a" * 40}
        resolve = patch.object(gate, "locked_sources", return_value=(
            dict(self.identity, root=str(sdk)), {"revision": "b" * 40, "root": str(self.runtime)}, "c" * 40))
        resolve.start()
        self.addCleanup(resolve.stop)
        self.android = {}
        self.ios = {}
        self.prefix = "base/assets/mobile-linux/"
        self.app = "Payload/Device.app/"
        self.android[self.prefix + "mobile-linux-sdk-source.json"] = encode(self.identity)
        for name, origin in {"NOTICE.md": "docs/mobile-linux/LICENSES/NOTICE.md", "LICENSE": "LICENSE",
                             "LICENSE-APACHE": "LICENSE-APACHE", "platform-pty-NOTICE": "crates/platform-pty/NOTICE"}.items():
            self.put(sdk / origin, name.encode())
            self.put(ev / "LICENSES" / name, name.encode())
        self.android[self.prefix + "licenses/NOTICE.md"] = b"NOTICE.md"
        for os in ("android", "ios"):
            self.put(ev / f"LICENSES/{os}-dependencies.txt", b"fixture notice", True)
        versions = {"lingxi-app": "c" * 40, "mobile-linux-runtime": "a" * 40, "harness-runtime": "b" * 40,
                    "alpine-rootfs": "3-test", "openminis": "d" * 40, "proot": "e" * 40, "talloc": "2.4.2",
                    "ish": "f" * 40, "libapps": "1" * 40, "libarchive": "2" * 40}
        labels = dict.fromkeys(versions, "MIT")
        labels.update({"openminis": "GPL-3.0-only", "ish": "GPL-3.0-only", "proot": "GPL-2.0-or-later",
                       "talloc": "LGPL-3.0-or-later", "typescript-native": "Apache-2.0"})
        self.put(ev / "licenses.json", encode({"schema_version": 1, "status": "approved",
                 "components": [{"id": key, "license": value} for key, value in labels.items()]}), True)
        self.put(ev / "sbom/mobile-linux.spdx.json", encode({"spdxVersion": "SPDX-2.3", "packages": [
            {"name": key, "versionInfo": value, "licenseDeclared": labels[key],
             "licenseConcluded": "GPL-3.0-only" if key == "lingxi-app" else labels[key]}
            for key, value in versions.items()]}), True)
        url = "https://source.lingxios.net/test"
        offer = (url + "\n" + "\n".join(versions.values())).encode()
        self.put(ev / "SOURCE-OFFER.md", offer)
        self.delivery["source"] = {"kind": "offer", "url": url, "sha256": sha(offer)}
        native = {"components": {}, "distribution_licenses": {}, "sdk_sources": {"patches/p": sha(b"change")}}
        for key in ("openminis", "proot", "talloc"):
            native["components"][key] = {"version" if key == "talloc" else "commit": versions[key],
                                         "license": labels[key], "license_file_sha256": sha(key.encode()),
                                         "git_archive_sha256": sha(key.encode()), "sha256": sha(key.encode())}
            self.android[self.prefix + "licenses/" + labels[key] + ".txt"] = key.encode()
        for key, filename in (("talloc-license", "LGPL-3.0-or-later.txt"), ("talloc-notice", "talloc-NOTICE.txt")):
            self.android[self.prefix + "licenses/" + filename] = key.encode()
            native["distribution_licenses"][key] = {"filename": filename, "sha256": sha(key.encode())}
        self.put(sdk / gate.ANDROID, encode(native))
        self.android[self.prefix + "native-manifest.json"] = encode({
            "source_revision": "a" * 40, "source_dirty": False, "source_pins_sha256": sha(encode(native))})
        tools = encode({"rootfs_version": "3-test", "typescript_native": {"license": "Apache-2.0"}})
        self.put(sdk / gate.PINS, tools)
        self.android[self.prefix + "runtime-pins.json"] = tools
        for abi in gate.ABIS:
            release = sdk / "docs/mobile-linux/releases/3-test" / abi
            archive = abi.encode()
            manifest = {"abi": "arm64" if abi == gate.ABIS[0] else abi, "rootfs_version": "3-test",
                        "archive": {"filename": "rootfs.tar.gz", "sha256": sha(archive), "size_bytes": len(archive)},
                        "packages": [{"name": "p", "version": "1", "license": "MIT"}]}
            spdx = encode({"spdxVersion": "SPDX-2.3", "packages": [{"name": "p", "versionInfo": "1", "licenseDeclared": "MIT"}]})
            self.put(ev / "sbom" / abi / "rootfs.spdx.json", spdx)
            prefix = self.prefix + "rootfs/" + abi + "/"
            self.android[prefix + "rootfs.tar.gz.bin"] = archive
            for name, content in {"rootfs-manifest.json": encode(manifest), "rootfs.spdx.json": spdx,
                                  "apk-closure.json": b"{}", "rootfs-build.lock.json": b"{}"}.items():
                self.put(release / name, content)
                self.android[prefix + name] = content
        sources = {key: {"revision": versions[key]} for key in ("openminis", "ish", "libapps", "libarchive")}
        sources["openminis"]["vendored_files"] = {"LICENSE": sha(b"OpenMinis-LICENSE")}
        ios = encode({"sources": sources, "patches": {"p": sha(b"fix")}})
        self.put(sdk / gate.IOS, ios)
        self.ios[self.app + "Info.plist"] = b"device"
        self.ios[self.app + "alpine-rootfs.zip"] = b"fakefs"
        self.ios[self.app + "linux-runtime-manifest.json"] = encode({
            "sdk_source": self.identity, "rootfs_version": "3-test", "guest_abi": "aarch64", "platform": "ios",
            "source_archive_sha256": sha(b"arm64-v8a"), "source_manifest_sha256": sha(ios), "rootfs_zip_sha256": sha(b"fakefs")})
        artifacts = {"source-provenance/sources.json": sha(ios)}
        for name in gate.IOS_LICENSES:
            artifacts["licenses/" + name] = sha(name.encode())
            self.ios[self.app + "MobileLinuxLicenses/" + name] = name.encode()
        self.put(ev / "ios/native-support-manifest.json", encode({"source_revision": "a" * 40,
                 "source_dirty": False, "source_manifest_sha256": sha(ios), "slices": ["iphoneos-arm64"],
                 "configuration": "Release", "artifacts": artifacts}), True)
        self.put(ev / "ios/archive-verification.json", encode({"profile": "toolchain", "architecture": "aarch64",
                 "source_pins_sha256": sha(tools), "archive_sha256": sha(b"arm64-v8a")}), True)

    def check(self, android=True, ios=True):
        packages = []
        for key, use, files, suffix in (("android", android, self.android, ".aab"), ("ios", ios, self.ios, ".ipa")):
            package = self.root / ("release" + suffix)
            with ZipFile(package, "w") as archive:
                for name, content in files.items():
                    archive.writestr(name, content)
            self.delivery[key + "_sha256"] = gate.digest(package)
            packages.append(package if use else None)
        self.put(self.evidence / "distribution.json", encode(self.delivery))
        return gate.verify(self.evidence, *packages)

    def test_combined_and_independent_packages(self):
        self.assertEqual(self.check()["alpine-rootfs"], "3-test")
        self.assertNotIn("ish", self.check(ios=False))
        self.assertNotIn("proot", self.check(android=False))
        with self.assertRaisesRegex(ValueError, "provide"):
            self.check(False, False)

    def test_missing_lgpl_and_ish_exception_fail_independently(self):
        self.android.pop(self.prefix + "licenses/LGPL-3.0-or-later.txt")
        self.ios[self.app + "MobileLinuxLicenses/iSH-LICENSE.IOS"] = b"stale"
        with self.assertRaisesRegex(KeyError, "LGPL"):
            self.check(ios=False)
        with self.assertRaisesRegex(ValueError, "iSH-LICENSE.IOS"):
            self.check(android=False)

    def test_aggregate_must_declare_combined_distribution(self):
        path = self.evidence / "sbom/mobile-linux.spdx.json"
        document = json.loads(path.read_bytes())
        document["packages"][0]["licenseConcluded"] = "MIT"
        self.put(path, encode(document), True)
        with self.assertRaisesRegex(ValueError, "combined GPLv3"):
            self.check()

    def test_wrong_rootfs_archives(self):
        self.ios[self.app + "alpine-rootfs.zip"] = b"old"
        self.android[self.prefix + "rootfs/x86_64/rootfs.tar.gz.bin"] = b"alter!"
        for android in (True, False):
            with self.assertRaisesRegex(ValueError, "package digest"):
                self.check(android, not android)

    def test_sdk_sbom_and_native_pins_are_authoritative(self):
        self.put(self.evidence / "sbom/x86_64/rootfs.spdx.json", b"{}")
        with self.assertRaisesRegex(ValueError, "SDK SBOM"):
            self.check()
        path = self.evidence / "ios/native-support-manifest.json"
        self.put(path, encode(dict(json.loads(path.read_bytes()), source_revision="f" * 40)), True)
        with self.assertRaisesRegex(ValueError, "native provenance"):
            self.check(android=False)

    def test_missing_or_stale_offer_and_symlink_are_rejected(self):
        path = self.evidence / "SOURCE-OFFER.md"
        path.write_text(self.delivery["source"]["url"])
        self.delivery["source"]["sha256"] = gate.digest(path)
        with self.assertRaisesRegex(ValueError, "pinned versions"):
            self.check()
        path.unlink()
        path.symlink_to(self.sdk / "LICENSE")
        with self.assertRaisesRegex(ValueError, "linked file"):
            self.check()

    def test_source_archive_checks_patches_and_pinned_inputs(self):
        self.put(self.sdk / "Cargo.toml", b"sdk")
        self.put(self.sdk / "crates/mobile-linux-api/src/lib.rs", b"sdk api")
        self.put(self.runtime / "Cargo.toml", b"runtime")
        self.put(self.runtime / "crates/runtime/src/lib.rs", b"runtime api")
        path = self.evidence / "source.zip"
        with ZipFile(path, "w") as archive:
            for name in ("Cargo.toml", "Cargo.lock", "apps/android/ffi/src/lib.rs", "apps/ios/ffi/src/lib.rs"):
                archive.write(ROOT / name, "lingxi-app/" + name)
            for key, folder in (("harness-runtime", self.runtime), ("mobile-linux-runtime", self.sdk)):
                for source in folder.rglob("*"):
                    if source.is_file():
                        archive.write(source, key + "/" + str(source.relative_to(folder)))
            archive.writestr("mobile-linux-runtime/native/android/patches/p", b"change")
            for key in ("openminis", "proot", "talloc"):
                archive.writestr("upstream/" + key + (".tar.gz" if key == "talloc" else ".tar"), key.encode())
            for key, rev, names in (("ish", "f", {"LICENSE.md": "iSH-LICENSE.md", "LICENSE.IOS": "iSH-LICENSE.IOS"}),
                                    ("libapps", "1", {"LICENSE": "libapps-LICENSE"}),
                                    ("libarchive", "2", {"COPYING": "libarchive-COPYING"})):
                payload = io.BytesIO()
                with tarfile.open(fileobj=payload, mode="w", pax_headers={"comment": rev * 40}) as tar:
                    for name, text in names.items():
                        info = tarfile.TarInfo(name)
                        info.size = len(text)
                        tar.addfile(info, io.BytesIO(text.encode()))
                archive.writestr("upstream/" + key + ".tar", payload.getvalue())
        self.delivery["source"] = {"kind": "archive", "sha256": gate.digest(path)}
        with self.assertRaisesRegex(KeyError, "ios/patches"):
            self.check()
        with ZipFile(path, "a") as archive:
            archive.writestr("mobile-linux-runtime/native/ios/patches/p", b"fix")
        self.delivery["source"]["sha256"] = gate.digest(path)
        self.check()

    def test_ios_device_staging_uses_exact_native_licenses(self):
        sdk = self.root / "build/mobile-linux-sdk"
        self.put(sdk / "native-support-manifest.json", (self.evidence / "ios/native-support-manifest.json").read_bytes())
        for name in gate.IOS_LICENSES:
            self.put(sdk / "licenses" / name, name.encode())
        runtime = json.loads(self.ios[self.app + "linux-runtime-manifest.json"])
        self.assertEqual(stage.license_directory(self.root, runtime), sdk / "licenses")
        self.put(sdk / "licenses/iSH-LICENSE.IOS", b"bad")
        with self.assertRaisesRegex(SystemExit, "license mismatch"):
            stage.license_directory(self.root, runtime)

    def test_final_hash_and_reviewed_inventory_are_bound(self):
        self.check()
        package = self.root / "release.aab"
        with package.open("ab") as output:
            output.write(b"changed")
        with self.assertRaisesRegex(ValueError, "wrong final android package"):
            gate.verify(self.evidence, package)
        self.put(self.evidence / "licenses.json", b"{}")
        with self.assertRaisesRegex(ValueError, "release record differs"):
            self.check()


if __name__ == "__main__":
    unittest.main()
