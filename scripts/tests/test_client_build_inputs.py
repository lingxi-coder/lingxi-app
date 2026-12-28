"""Exercise mobile build inputs in isolated fixtures, with no network or SDK."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class BuildInputs(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.env = {**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"]}

    def put(self, path, contents):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(contents)
        file.chmod(0o755)
        return file

    def test_ios_verifies_before_publication_and_repairs_bad_cache(self):
        script = "apps/ios/native/scripts/install-sherpa-runtime.sh"
        self.put(script, (ROOT / script).read_text())
        self.put("curl", """#!/bin/sh
set -eu
echo download >> calls
while [ "$1" != "--output" ]; do shift; done
cp response "$2"
""")
        self.put("build-ios/sherpa-onnx.xcframework/fixture", "model")
        self.put("build-ios/ios-onnxruntime/1.17.1/onnxruntime.xcframework/fixture", "runtime")
        good = self.root / "valid.tar.bz2"
        with tarfile.open(good, "w:bz2") as stream:
            stream.add(self.root / "build-ios", "build-ios")
        sha = hashlib.sha256(good.read_bytes()).hexdigest()
        self.put("resources/voice/models.json", json.dumps({"runtime": {
            "version": "fixture", "ios": {"name": good.name, "sha256": sha, "url": "fixture"}}}))

        def run(*args):
            return subprocess.run(["bash", script, *args], cwd=self.root, env=self.env,
                                  text=True, capture_output=True, timeout=20)

        meta = dict(line.split("=", 1) for line in run("--cache-info").stdout.splitlines())
        self.assertEqual(meta["key"], "ios-sherpa-" + sha)
        self.assertFalse(Path(meta["path"]).is_absolute())
        cache = self.root / meta["path"]
        self.put("response", "corrupt")
        self.assertNotEqual(run().returncode, 0)
        self.assertFalse(cache.exists())
        self.assertEqual(list(cache.parent.iterdir()), [])
        shutil.copyfile(good, self.root / "response")
        self.assertEqual(run("--archive-only").returncode, 0)
        self.assertEqual(cache.read_bytes(), good.read_bytes())
        self.assertEqual(run().returncode, 0)
        self.assertEqual((self.root / "calls").read_text().splitlines(), ["download"] * 2)
        cache.write_bytes(b"stale")
        self.assertEqual(run().returncode, 0)
        self.assertEqual(cache.read_bytes(), good.read_bytes())
        self.assertEqual((self.root / "calls").read_text().splitlines(), ["download"] * 3)
        self.assertEqual((self.root / "apps/ios/native/Frameworks/sherpa-onnx.xcframework/fixture").read_text(), "model")

    def test_standalone_android_staging_keeps_checks_and_gradle_runs_them_once(self):
        folder = "apps/android/native/scripts/"
        script = folder + "stage-mobile-linux-assets.sh"
        self.put(script, (ROOT / script).read_text())
        self.put("scripts/lib/runtime_source.py", "print('runtime')")
        self.put("scripts/lib/mobile_linux_source.py", "print('sdk')")
        self.put(folder + "verify-mobile-linux-native.sh", "#!/bin/sh\nexit 19\n")
        self.put(folder + "stage-mobile-linux-assets.py", "print('staged')")
        args = ["bash", script, "--variant", "direct", "--input", ".", "--apk-dir", "."]
        self.assertEqual(subprocess.run(args, cwd=self.root).returncode, 19)
        self.assertEqual(subprocess.run(args + ["--verified-by-gradle"], cwd=self.root).returncode, 0)
        gradle = (ROOT / "apps/android/native/app/build.gradle.kts").read_text()
        self.assertLess(gradle.index('dependsOn("verify${capitalized}MobileLinuxNative")'),
                        gradle.index('"--verified-by-gradle"'))
        self.assertIn("finalizedBy(verifyApk)", gradle)
        workflow = (ROOT / ".github/workflows/clients.yml").read_text()
        self.assertNotIn("bash scripts/verify-mobile-linux-native.sh --variant direct", workflow)
        self.assertIn("bash scripts/build-jni.sh --variant direct --jni-only", workflow)
        self.assertIn("Restored Android voice runtime checksum mismatch", workflow)
        for flavor in ("play", "direct"):
            self.assertIn(f"app/build/jni/{flavor}/release", workflow)
            self.assertIn(f'getByName("{flavor}").jniLibs.setSrcDirs(listOf(jniRoot("{flavor}")))', gradle)
            self.assertNotIn(f'"src/{flavor}/jniLibs"', gradle)
        self.assertIn('rootProject.file("scripts/jni-provenance.py").absolutePath, "verify"', gradle)
        self.assertIn('it.name == "merge${variantName}NativeLibs"', gradle)
        self.assertIn('dependsOn(verifyJni)', gradle)

    def test_reuse_resolves_once_and_rejects_missing_device_slice(self):
        for tool in ("xcrun", "xcodebuild", "cargo", "rustc"):
            self.put(tool, "#!/bin/sh\nexit 1\n")
        self.put("scripts/lib/mobile_gstreamer_cargo.py", "pass")
        self.put("scripts/lib/mobile_linux_source.py", """
import json, sys
assert "--json" in sys.argv and "--verify-native" in sys.argv
with open("resolve-count", "a") as calls:
    print(sys.argv[sys.argv.index("--verify-native") + 1], file=calls)
print(json.dumps({"root": ".", "source": "pinned", "revision": "abc"}))
""")
        ios = "apps/ios/native/"
        script = ios + "scripts/build-xcframework.sh"
        prefix = (ROOT / script).read_text().split('SIMULATOR_SDK="$(xcrun', 1)[0]
        self.put(script, prefix + "exit 0\n")
        sdk = ios + "build/mobile-linux-sdk/"
        self.put(sdk + "sdk-source.json", '{"source":"pinned","revision":"abc"}')
        self.put(sdk + "native-support-manifest.json", '{"slices":["iphonesimulator-arm64"]}')
        for path in [sdk, ios + "Frameworks/"]:
            self.put(path + "MobileLinuxNativeSupport.xcframework/example", "same")
        for key, valid in [("LINGXI_SIM_ARM64_ONLY", True), ("LINGXI_DEVICE_ONLY", False)]:
            result = subprocess.run(["bash", script], cwd=self.root, capture_output=True, text=True,
                                    env={**self.env, key: "1", "LINGXI_FFI_REUSE_NATIVE_SUPPORT_ONLY": "1"})
            self.assertEqual(result.returncode == 0, valid, result.stderr)
            if not valid:
                self.assertIn("missing a required execution slice", result.stderr)
        android = "apps/android/native/scripts/"
        script = android + "verify-mobile-linux-native.sh"
        self.put(script, (ROOT / script).read_text())
        self.put(android + "mobile-linux-native.py", """
import sys
assert sys.argv[sys.argv.index("--expected-source")+1] == "pinned"
assert sys.argv[sys.argv.index("--expected-revision")+1] == "abc"
""")
        subprocess.run(["bash", script, "--variant", "play"], cwd=self.root, env=self.env, check=True)
        self.assertEqual((self.root / "resolve-count").read_text().splitlines(), ["ios", "ios", "android"])

    def test_desktop_and_swift_cache_boundaries(self):
        desktop = (ROOT / ".github/workflows/desktop-packages.yml").read_text()
        cache = desktop.index("Swatinem/rust-cache@v2")
        self.assertLess(desktop.index("Remap build-machine paths"), cache)
        self.assertLess(cache, desktop.index("cargo check --locked -p bridge-server"))
        settings = desktop[cache:desktop.index("Install shared SDK")]
        for key in ["matrix.runner", "matrix.arch", "Cargo.lock", "rust-toolchain.toml",
                    "gstreamer-sdk-lock.json", "CFLAGS", "RUST", "cache-bin: false",
                    "cache-workspace-crates: false", "cache-on-failure: false",
                    "github.event_name == 'push' && github.ref == 'refs/heads/main'"]:
            self.assertIn(key, settings)
        ios = (ROOT / ".github/workflows/clients.yml").read_text().split("  ios:", 1)[1]
        self.assertEqual(ios.count("path: ${{ runner.temp }}/lingxi-swiftpm/repositories"), 2)
        self.assertLess(ios.index("id: swift-repositories"), ios.index("run_goal_mobile_ci.py ios"))
        self.assertLess(ios.index("run_goal_mobile_ci.py ios"), ios.index("Save resolved Swift repositories"))
        save = ios.split("Save resolved Swift repositories", 1)[1].split("uses:", 1)[0]
        self.assertIn("!cancelled() && steps.ios-tests.outputs.resolved == 'true'", save)
        self.assertIn("id: ios-tests", ios)
        for marker in ["xcodebuild -version", "apps/ios/native/project.yml", "Package.resolved",
                       "github.ref == 'refs/heads/main' && steps.swift-repositories.outputs.cache-hit != 'true'", "swift-repositories.outputs.cache-primary-key"]:
            self.assertIn(marker, ios)

    def test_cache_boundaries(self):
        rust = (ROOT / ".github/workflows/ci.yml").read_text()
        for job, platform, command in (("unit-tests", "22.04-static", "cargo metadata --locked"),
                                       ("lint", "26.04-system", "cargo clippy --locked")):
            block = rust.split("  " + job + ":", 1)[1].split("\n\n  ", 1)[0]
            self.assertLess(block.index("Swatinem/rust-cache@v2"), block.index(command))
            self.assertIn("key: ubuntu-" + platform + "-", block)
            self.assertIn("hashFiles('Cargo.lock', 'rust-toolchain.toml'", block)
            self.assertIn("cache-workspace-crates: false", block)
            self.assertIn("cache-on-failure: false", block)
            self.assertIn("save-if: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}", block)
        ios = (ROOT / ".github/workflows/clients.yml").read_text().split("  ios-shared:", 1)[1]
        producer, consumers = ios.split("\n  ios:", 1)
        self.assertLess(producer.index("--archive-only"), producer.index("Save only the checked iOS archive"))
        self.assertLess(consumers.index("*restore-sherpa"), consumers.index("install-sherpa-runtime.sh"))


if __name__ == "__main__":
    unittest.main()
