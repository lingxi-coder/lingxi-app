#!/usr/bin/env python3
"""Execute the real JNI build script with a tiny Cargo/NDK failure boundary."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "apps/android/native/scripts/build-jni.sh"
ABIS = ("arm64-v8a", "x86_64")
PACKAGE = Path("com/lingxi/code/bindings")
LIBRARY = "libandroid_aar.so"

MOCK_TOOL = r'''#!/usr/bin/env python3
import os
from pathlib import Path
import subprocess
import sys

tool = Path(sys.argv[0]).name
args = sys.argv[1:]
external_generator = tool == "external-bindgen"
if external_generator:
    tool, args = "cargo", ["run", *args]
if tool == "cargo" and not external_generator and args[0] in ("build", "run") and os.environ.get("JNI_FIXTURE_FORBID_HOST_CARGO") == "1":
    print("fixture forbids rebuilding or invoking the generator through Cargo", file=sys.stderr)
    sys.exit(31)
if tool == "rustup":
    if args[:2] == ["show", "active-toolchain"]:
        print("fixture-toolchain (default)")
    elif args[:2] == ["target", "list"]:
        print("aarch64-linux-android\nx86_64-linux-android")
elif tool == "cargo":
    if args[0] in ("build", "run") and not external_generator:
        log = Path(os.environ["JNI_FIXTURE_DOWNLOAD_COUNT"]).with_name("generator-calls")
        with log.open("a") as stream:
            stream.write(args[0] + "\n")
    if args[0] == "ndk":
        if os.environ.get("JNI_FIXTURE_EXPECT_DEV") == "1" and args[-2:] != ["--profile", "dev"]:
            sys.exit("missing Cargo dev profile")
        if os.environ.get("JNI_FIXTURE_LOCKFILE_DRIFT") == "1":
            if "--locked" in args:
                print("fixture lock file needs updating but --locked was passed", file=sys.stderr)
                sys.exit(101)
            Path("Cargo.lock").write_text("unexpected dependency resolution")
        output = Path(args[args.index("-o") + 1])
        for abi in ("arm64-v8a", "x86_64"):
            target = output / abi / "libandroid_aar.so"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(f"new-library-{abi}".encode())
        target = Path(os.environ["CARGO_TARGET_DIR"]) / "aarch64-linux-android/release/libandroid_aar.so"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"unstripped metadata fixture")
    elif args[0] == "run":
        if os.environ.get("JNI_FIXTURE_EXPECT_FRESH_LIBRARY") == "1":
            library = Path(args[args.index("--library") + 1])
            if library.read_bytes() != b"new-library-arm64-v8a":
                print("fixture generator did not receive the fresh unstripped library", file=sys.stderr)
                sys.exit(32)
        output = Path(args[args.index("--out-dir") + 1]) / "com/lingxi/code/bindings"
        output.mkdir(parents=True, exist_ok=True)
        (output / "partial.kt").write_text("partially generated")
        if os.environ.get("JNI_FIXTURE_FAIL_BINDGEN") == "1":
            print("fixture bindgen failed after writing partial output", file=sys.stderr)
            sys.exit(17)
        (output / "partial.kt").unlink()
        for component in ("client", "runtime", "android"):
            package = output / component
            package.mkdir()
            (package / "bindings.kt").write_text(f"new bindings for {component}")
elif tool == "curl":
    output = Path(args[args.index("-o") + 1])
    counter = Path(os.environ["JNI_FIXTURE_DOWNLOAD_COUNT"])
    counter.write_text(str(int(counter.read_text()) + 1 if counter.exists() else 1))
    if os.environ.get("JNI_FIXTURE_FAIL_DOWNLOAD") == "1":
        output.write_bytes(b"partial archive")
        print("fixture interrupted archive transfer", file=sys.stderr)
        sys.exit(22)
    output.write_bytes(b"incorrect archive" if os.environ.get("JNI_FIXTURE_BAD_DOWNLOAD") == "1"
                       else b"tiny voice runtime fixture")
elif tool in ("cp", "mv"):
    target = Path(args[-1])
    source = Path(args[-2])
    final = Path(os.environ["JNI_FIXTURE_FINAL_JNI"]) / "x86_64/libandroid_aar.so"
    flag = Path(os.environ["JNI_FIXTURE_FAILURE_MARKER"])
    actual_target = target / source.name if target.is_dir() and tool == "cp" else target
    if os.environ.get("JNI_FIXTURE_FAIL_AFTER_BACKUP") == "1" and tool == "mv" and source == final and target.name == "old" and not flag.exists():
        status = subprocess.call([os.environ["JNI_FIXTURE_REAL_MV"]] + args)
        if status:
            sys.exit(status)
        flag.write_text("mv: interrupted after moving the old artifact")
        print("fixture failure after backup rename", file=sys.stderr)
        sys.exit(19)
    if os.environ.get("JNI_FIXTURE_FAIL_PROMOTION") == "1" and actual_target == final and not flag.exists():
        flag.write_text(f"{tool}: failed second ABI promotion")
        print("fixture second ABI promotion failure", file=sys.stderr)
        sys.exit(19)
    sys.exit(subprocess.call([os.environ[f"JNI_FIXTURE_REAL_{tool.upper()}"]] + args))
'''


def files(root):
    return {str(path.relative_to(root)): path.read_bytes()
            for path in root.rglob("*") if path.is_file()} if root.exists() else {}


class AndroidJniPromotionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="jni-promotion-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.repo = self.root / "fixture repo"
        self.native = self.repo / "apps/android/native"
        script = self.native / "scripts/build-jni.sh"
        script.parent.mkdir(parents=True)
        shutil.copy2(SCRIPT, script)
        self.provenance = script.with_name("jni-provenance.py")
        shutil.copy2(SCRIPT.with_name(self.provenance.name), self.provenance)
        self.script = script
        # These transaction tests mock Cargo/NDK, not SDK resolution. Keep the
        # platform wrapper boundary transparent; its SDK validation has its own suite.
        sdk_wrapper = self.repo / "scripts/lib/mobile_gstreamer_cargo.py"
        sdk_wrapper.parent.mkdir(parents=True)
        sdk_wrapper.with_name("runtime_source.py").write_text(
            "import os\n"
            "def resolve_runtime():\n"
            "    return dict(revision=os.environ.get('JNI_FIXTURE_REVISION', 'a' * 40),\n"
            "                source='git+fixture', development=False)\n"
        )
        sdk_wrapper.write_text("import subprocess, sys\n"
                               "raise SystemExit(subprocess.call(sys.argv[sys.argv.index('--') + 1:]))\n")
        ffi = self.repo / "apps/android/ffi/uniffi.toml"
        ffi.parent.mkdir(parents=True)
        ffi.write_text("# unused mock bindgen config\n")
        (self.repo / "Cargo.toml").write_text("# no real Cargo is invoked\n")
        archive = self.native / "app/libs/fixture-runtime.aar"
        archive.parent.mkdir(parents=True)
        archive.write_bytes(b"tiny voice runtime fixture")
        manifest = self.repo / "resources/voice/models.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(json.dumps({"runtime": {"version": "fixture", "android": {
            "name": archive.name, "url": "https://example.invalid/never-downloaded.aar",
            "sha256": hashlib.sha256(archive.read_bytes()).hexdigest()}}}))
        self.ndk = self.root / "mock ndk"
        for tag in ("darwin-x86_64", "linux-x86_64"):
            strip = self.ndk / f"toolchains/llvm/prebuilt/{tag}/bin/llvm-strip"
            strip.parent.mkdir(parents=True)
            strip.write_text("#!/usr/bin/env python3\nimport os, sys\nfrom pathlib import Path\n"
                             "if os.environ.get('JNI_FIXTURE_FAIL_STRIP') == '1':\n"
                             "    print('fixture llvm-strip failure', file=sys.stderr)\n"
                             "    sys.exit(23)\n"
                             "if os.environ.get('JNI_FIXTURE_MARK_STRIPPED') == '1':\n"
                             "    Path(sys.argv[1]).write_bytes(b'stripped runtime')\n")
            strip.chmod(0o755)
        self.bin = self.root / "mock tools"
        self.bin.mkdir()
        for tool in ("cargo", "cargo-ndk", "rustc", "rustup", "curl", "cp", "mv"):
            mock = self.bin / tool
            mock.write_text(MOCK_TOOL)
            mock.chmod(0o755)
        self.jni = self.native / "app/build/jni/play/release"
        self.kotlin = self.native / "app/src/main/java"
        self.symbols = self.native / "app/build/nativeSymbols/play/release"
        self.failure_marker = self.root / "promotion-failed"
        self.aar = archive
        self.download_count = self.root / "download-count"
        self.env = {**os.environ, "PATH": str(self.bin) + os.pathsep + os.environ["PATH"],
                    "ANDROID_NDK_HOME": str(self.ndk), "CARGO_TARGET_DIR": str(self.repo / "target"),
                    "JNI_FIXTURE_FINAL_JNI": str(self.jni),
                    "JNI_FIXTURE_FAILURE_MARKER": str(self.failure_marker),
                    "JNI_FIXTURE_DOWNLOAD_COUNT": str(self.download_count),
                    "JNI_FIXTURE_REAL_CP": shutil.which("cp"), "JNI_FIXTURE_REAL_MV": shutil.which("mv")}
        # Exercise defaults even if the developer's environment has output overrides.
        self.env.pop("LINGXI_ANDROID_JNILIBS_DIR", None)
        self.env.pop("LINGXI_ANDROID_NATIVE_SYMBOLS_DIR", None)
        self.env.pop("LINGXI_KOTLIN_OUT", None)
        self.env.pop("LINGXI_BINDGEN_PATH", None)
        self.env.pop("LINGXI_FFI_PROFILE", None)
        self.env.pop("LINGXI_ANDROID_ABI", None)
        self.env.pop("CI", None)
        self.env.pop("GITHUB_ACTIONS", None)
        self.handwritten = self.kotlin / "com/lingxi/code/Handwritten.kt"
        self.handwritten.parent.mkdir(parents=True)
        self.handwritten.write_text("handwritten app source")
        (self.handwritten.parent / "Handwritten.java").write_text("class Handwritten {}")
        for abi in ABIS:
            support = self.jni / abi / "libnative-support.so"
            support.parent.mkdir(parents=True)
            support.write_bytes(f"existing native support for {abi}".encode())

    def seed_previous_pair(self):
        for abi in ABIS:
            (self.jni / abi / LIBRARY).write_bytes(f"old-library-{abi}".encode())
            (self.jni / abi / "jni-provenance.json").write_text("previous manifest")
            symbol = self.symbols / abi / LIBRARY
            symbol.parent.mkdir(parents=True)
            symbol.write_bytes(f"old-symbols-{abi}".encode())
        old = self.kotlin / PACKAGE / "old-component/stale.kt"
        old.parent.mkdir(parents=True)
        old.write_text("old bindings")

    def run_script(self, variant="play", **settings):
        result = subprocess.run(["bash", str(self.script), "--variant", variant], cwd=self.root,
                                env={**self.env, **settings}, text=True, capture_output=True, timeout=15)
        return result

    def assert_preserved(self, before):
        self.assertEqual((files(self.jni), files(self.kotlin), files(self.symbols)), before)
        self.assertFalse((self.kotlin / ".jni-promotion.lock").exists())
        self.assertFalse(any(self.kotlin.rglob(".jni-stage.*")))
        self.assertFalse(any(self.jni.rglob(".jni-stage.*")))
        self.assertFalse(any(self.symbols.rglob(".jni-stage.*")))
        self.assertFalse((self.symbols / ".jni-promotion.lock").exists())

    def test_direct_ci_exports_jni_without_downloading_the_store_aar(self):
        self.aar.unlink()
        result = subprocess.run(["bash", str(self.script), "--variant", "direct", "--jni-only"],
                                cwd=self.root, env={**self.env, "JNI_FIXTURE_FAIL_DOWNLOAD": "1"},
                                capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(self.aar.exists())
        self.assertFalse(self.download_count.exists())
        self.assertEqual((self.root / "generator-calls").read_text().splitlines(), ["run"])
        for abi in ABIS:
            self.assertTrue((self.native / "app/build/jni/direct/release" / abi / LIBRARY).is_file())
        local = self.run_script("direct")
        self.assertEqual(local.returncode, 0, local.stdout + local.stderr)
        self.assertTrue(self.aar.exists())
        self.assertEqual((self.root / "generator-calls").read_text().splitlines(), ["run", "run"])

    def verify(self, *, variant="play", profile="release", build_type="release",
               qa=False, abis=ABIS, jni=None, **settings):
        return subprocess.run([
            sys.executable, str(self.provenance), "verify", "--variant", variant,
            "--profile", profile, "--build-type", build_type, "--abis", ",".join(abis),
            "--jni-root", str(jni or self.jni), *(["--direct-qa"] if qa else []),
        ], env={**self.env, **settings}, cwd=self.root, text=True, capture_output=True, timeout=10)

    def test_dev_is_isolated_per_profile_flavor_and_abi_and_requires_local_qa_opt_in(self):
        self.seed_previous_pair()
        before = files(self.jni), files(self.symbols)
        result = self.run_script("direct", LINGXI_FFI_PROFILE="debug", LINGXI_ANDROID_ABI=ABIS[0],
                                 JNI_FIXTURE_EXPECT_DEV="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(before, (files(self.jni), files(self.symbols)))
        root = self.native / "app/build/jni/direct/debug"
        self.assertFalse((root / ABIS[1]).exists())
        self.assertTrue((self.native / "app/build/nativeSymbols/direct/debug" / ABIS[0] / LIBRARY).is_file())
        manifest = json.loads((root / ABIS[0] / "jni-provenance.json").read_text())
        self.assertEqual(manifest["cargo_profile"], "dev")
        params = dict(variant="direct", profile="debug", abis=ABIS[:1], jni=root)
        self.assertEqual(self.verify(**params, build_type="debug").returncode, 0)
        self.assertNotEqual(self.verify(**params).returncode, 0)
        self.assertEqual(self.verify(**params, qa=True).returncode, 0)
        self.assertNotEqual(self.verify(**params, qa=True, CI="true").returncode, 0)
        self.assertNotEqual(self.verify(**params, qa=True, GITHUB_ACTIONS="true").returncode, 0)
        self.assertNotEqual(self.verify(variant="direct", jni=root, abis=ABIS[:1]).returncode, 0)

    def test_release_checks_stripped_bytes_runtime_and_every_selected_manifest(self):
        result = self.run_script(JNI_FIXTURE_MARK_STRIPPED="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.verify().returncode, 0)
        self.assertNotEqual(self.verify(variant="direct").returncode, 0)
        self.assertNotEqual(self.verify(JNI_FIXTURE_REVISION="b" * 40).returncode, 0)
        manifest = self.jni / ABIS[1] / "jni-provenance.json"
        original = json.loads(manifest.read_text())
        self.assertEqual(original["sha256"], hashlib.sha256(b"stripped runtime").hexdigest())
        for key, replacement in (("abi", ABIS[0]), ("cargo_profile", "dev"), ("sha256", "wrong")):
            with self.subTest(key=key):
                manifest.write_text(json.dumps({**original, key: replacement}))
                self.assertNotEqual(self.verify().returncode, 0)
        manifest.unlink()
        self.assertNotEqual(self.verify().returncode, 0)
        self.assertEqual(self.verify(abis=ABIS[:1]).returncode, 0)
        (self.jni / ABIS[0] / LIBRARY).write_bytes(b"unexpected")
        self.assertNotEqual(self.verify(abis=ABIS[:1]).returncode, 0)

    def test_runtime_path_patch_is_bound_to_checkout_and_never_public_release(self):
        (self.repo / "scripts/lib/runtime_source.py").write_text(
            "def resolve_runtime():\n"
            "    return dict(revision='a' * 40, source='path+fixture', development=True, root='.')\n"
        )
        git = self.bin / "git"
        git.write_text('#!/bin/sh\ntest "$*" = "rev-parse HEAD" || exit 1\necho "$JNI_FIXTURE_HEAD"\n')
        git.chmod(0o755)
        self.env["JNI_FIXTURE_HEAD"] = "b" * 40
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(self.verify().returncode, 0)
        self.assertEqual(self.verify(build_type="debug").returncode, 0)
        self.assertNotEqual(self.verify(build_type="debug", JNI_FIXTURE_HEAD="c" * 40).returncode, 0)
        result = self.run_script(LINGXI_FFI_PROFILE="debug")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(self.verify(qa=True, profile="debug", jni=self.jni.parent / "debug").returncode, 0)

    def test_failed_bindgen_preserves_previous_pair(self):
        self.seed_previous_pair()
        before = (files(self.jni), files(self.kotlin), files(self.symbols))
        result = self.run_script(JNI_FIXTURE_FAIL_BINDGEN="1")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("bindgen failed", result.stderr)
        self.assert_preserved(before)

    def test_external_generator_uses_fresh_library_without_host_cargo(self):
        generator = self.bin / "external-bindgen"
        generator.write_text(MOCK_TOOL)
        generator.chmod(0o755)
        result = self.run_script(LINGXI_BINDGEN_PATH=str(generator), JNI_FIXTURE_FORBID_HOST_CARGO="1",
                                 JNI_FIXTURE_EXPECT_FRESH_LIBRARY="1", JNI_FIXTURE_MARK_STRIPPED="1")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(len(files(self.kotlin / PACKAGE)), 3)
        for abi in ABIS:
            self.assertEqual((self.jni / abi / LIBRARY).read_bytes(), b"stripped runtime")

    def test_unusable_external_generator_preserves_previous_pair(self):
        self.seed_previous_pair()
        before = (files(self.jni), files(self.kotlin), files(self.symbols))
        result = self.run_script(LINGXI_BINDGEN_PATH=str(self.root / "missing-generator"))
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("generator is not executable", result.stderr)
        self.assert_preserved(before)

    def test_second_abi_promotion_failure_rolls_back_previous_pair(self):
        self.seed_previous_pair()
        before = (files(self.jni), files(self.kotlin), files(self.symbols))
        result = self.run_script(JNI_FIXTURE_FAIL_PROMOTION="1")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(self.failure_marker.exists(), result.stdout + result.stderr)
        self.assert_preserved(before)

    def test_backup_command_failure_after_rename_restores_the_moved_original(self):
        self.seed_previous_pair()
        before = (files(self.jni), files(self.kotlin), files(self.symbols))
        result = self.run_script(JNI_FIXTURE_FAIL_AFTER_BACKUP="1")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("after backup rename", result.stderr)
        self.assert_preserved(before)

    def test_success_replaces_owned_artifacts_and_retains_handwritten_and_support_files(self):
        self.seed_previous_pair()
        support = {abi: (self.jni / abi / "libnative-support.so").read_bytes() for abi in ABIS}
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        for abi in ABIS:
            self.assertEqual((self.jni / abi / LIBRARY).read_bytes(), f"new-library-{abi}".encode())
            self.assertEqual((self.jni / abi / "libnative-support.so").read_bytes(), support[abi])
        self.assertEqual(self.handwritten.read_text(), "handwritten app source")
        self.assertEqual((self.handwritten.parent / "Handwritten.java").read_text(), "class Handwritten {}")
        generated = files(self.kotlin / PACKAGE)
        self.assertEqual(len(generated), 3)
        self.assertTrue(all(value.startswith(b"new bindings") for value in generated.values()))

    def test_symbols_preserve_exact_unstripped_bytes_before_runtime_stripping(self):
        self.seed_previous_pair()
        result = self.run_script(JNI_FIXTURE_MARK_STRIPPED="1")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        for abi in ABIS:
            self.assertEqual((self.symbols / abi / LIBRARY).read_bytes(), f"new-library-{abi}".encode())
            self.assertEqual((self.jni / abi / LIBRARY).read_bytes(), b"stripped runtime")

    def test_llvm_strip_failure_preserves_previous_pair_and_cleans_staging(self):
        self.seed_previous_pair()
        before = (files(self.jni), files(self.kotlin), files(self.symbols))
        result = self.run_script(JNI_FIXTURE_FAIL_STRIP="1")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("ERROR: llvm-strip failed", result.stderr)
        self.assert_preserved(before)

    def test_generation_failure_with_no_previous_artifacts_leaves_no_partial_pair(self):
        before = (files(self.jni), files(self.kotlin), files(self.symbols))
        result = self.run_script(JNI_FIXTURE_FAIL_BINDGEN="1")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assert_preserved(before)

    def test_promotion_failure_with_no_previous_artifacts_removes_new_pair(self):
        before = (files(self.jni), files(self.kotlin), files(self.symbols))
        result = self.run_script(JNI_FIXTURE_FAIL_PROMOTION="1")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(self.failure_marker.exists(), result.stdout + result.stderr)
        self.assert_preserved(before)

    def test_success_with_no_previous_artifacts_publishes_complete_pair(self):
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        for abi in ABIS:
            self.assertEqual((self.jni / abi / LIBRARY).read_bytes(), f"new-library-{abi}".encode())
            self.assertTrue((self.jni / abi / "libnative-support.so").exists())
        self.assertEqual(len(files(self.kotlin / PACKAGE)), 3)
        self.assertEqual(self.handwritten.read_text(), "handwritten app source")

    def test_another_publisher_lock_rejects_without_replacing_artifacts_or_releasing_its_lock(self):
        self.seed_previous_pair()
        before = (files(self.jni), files(self.kotlin), files(self.symbols))
        lock = self.jni / ".jni-promotion.lock"
        lock.mkdir()
        result = self.run_script()
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("publication is locked", result.stderr)
        self.assert_preserved(before)
        self.assertTrue(lock.exists())

    def assert_download_cleanup(self):
        self.assertFalse(any(self.aar.parent.glob(".sherpa-aar-download.*")))

    def test_interrupted_download_does_not_poison_a_healthy_retry(self):
        self.seed_previous_pair()
        before = (files(self.jni), files(self.kotlin), files(self.symbols))
        self.aar.unlink()
        first = self.run_script(JNI_FIXTURE_FAIL_DOWNLOAD="1")
        self.assertNotEqual(first.returncode, 0, first.stdout + first.stderr)
        self.assertFalse(self.aar.exists())
        self.assert_download_cleanup()
        self.assert_preserved(before)
        second = self.run_script()
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        self.assertEqual(self.download_count.read_text(), "2")
        self.assertEqual(self.aar.read_bytes(), b"tiny voice runtime fixture")
        self.assert_download_cleanup()

    def test_checksum_mismatch_does_not_poison_a_healthy_retry(self):
        self.aar.unlink()
        first = self.run_script(JNI_FIXTURE_BAD_DOWNLOAD="1")
        self.assertNotEqual(first.returncode, 0, first.stdout + first.stderr)
        self.assertIn("checksum mismatch", first.stderr)
        self.assertFalse(self.aar.exists())
        self.assert_download_cleanup()
        second = self.run_script()
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        self.assertEqual(self.download_count.read_text(), "2")
        self.assertEqual(self.aar.read_bytes(), b"tiny voice runtime fixture")

    def test_preexisting_corrupt_cache_is_replaced_only_by_a_validated_download(self):
        self.aar.write_bytes(b"preexisting partial archive")
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.download_count.read_text(), "1")
        self.assertEqual(self.aar.read_bytes(), b"tiny voice runtime fixture")
        self.assert_download_cleanup()

    def test_failed_refresh_of_corrupt_cache_leaves_no_corrupt_final_archive(self):
        self.aar.write_bytes(b"preexisting partial archive")
        result = self.run_script(JNI_FIXTURE_FAIL_DOWNLOAD="1")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(self.aar.exists())
        self.assert_download_cleanup()
        retry = self.run_script()
        self.assertEqual(retry.returncode, 0, retry.stdout + retry.stderr)
        self.assertEqual(self.download_count.read_text(), "2")

    def test_valid_cache_is_reused_without_a_network_attempt(self):
        before = self.aar.read_bytes()
        result = self.run_script(JNI_FIXTURE_FAIL_DOWNLOAD="1", JNI_FIXTURE_BAD_DOWNLOAD="1")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.aar.read_bytes(), before)
        self.assertFalse(self.download_count.exists())
        self.assert_download_cleanup()

    def test_dependency_drift_cannot_rewrite_lock_or_publish_artifacts(self):
        lock = self.repo / "Cargo.lock"
        lock.write_text("fixed dependency graph")
        before = (files(self.jni), files(self.kotlin), files(self.symbols))
        for variant in ("play", "direct"):
            with self.subTest(variant=variant):
                result = self.run_script(variant=variant, JNI_FIXTURE_LOCKFILE_DRIFT="1")
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("lock file needs updating", result.stderr)
                self.assertEqual(lock.read_text(), "fixed dependency graph")
                self.assert_preserved(before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
