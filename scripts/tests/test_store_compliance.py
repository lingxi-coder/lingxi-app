"""Exercise the store-policy scan against the shared mobile FFI sources."""
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/lib"))
from product_identity import ios_project_name

SCRIPT_FILES = (
    "scripts/mobile-linux/check-store-compliance.sh",
    "scripts/mobile-linux/check-android-special-use.py",
    "scripts/mobile-linux/check-ios-background-policy.py",
    "scripts/lib/product_identity.py",
)
POLICY_FILES = (
    "apps/android/native/app/build.gradle.kts",
    "apps/android/native/app/src/main/AndroidManifest.xml",
    "apps/android/native/app/src/play/AndroidManifest.xml",
    "apps/android/native/app/src/publicRelease/AndroidManifest.xml",
    "apps/android/native/app/src/direct/AndroidManifest.xml",
    "apps/android/native/app/src/voiceFixture/AndroidManifest.xml",
    "apps/ios/native/project.yml",
    "apps/ios/native/Info.plist",
    f"apps/ios/native/Sources/App/{ios_project_name()}App.swift",
    "apps/ios/native/Sources/Teams/MobileTeamBotBackground.swift",
    "apps/ios/native/Sources/Teams/MobileTeamBotBackgroundEngine.swift",
    "apps/ios/native/Sources/Teams/MobileTeamBotWindow.swift",
    "apps/ios/native/Sources/Cron/CronModels.swift",
    "apps/ios/native/Sources/Cron/CronSystemAdapters.swift",
    "apps/ios/native/Sources/App/AppNotificationDelegate.swift",
    "apps/ios/native/Sources/App/ConversationBackgroundActivity.swift",
    "apps/ios/native/Sources/Apps/LocalAppAgentBackground.swift",
    "apps/ios/native/Sources/Voice/VoiceAudioSessionCoordinator.swift",
    "apps/ios/native/Sources/App/RootView.swift",
)


class StoreComplianceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="store-compliance-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        for relative in SCRIPT_FILES + POLICY_FILES:
            destination = self.root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / relative, destination)

        self.shared = self.root / "packages/mobile-ffi"
        shutil.copytree(ROOT / "packages/mobile-ffi", self.shared)
        for relative in (
            "apps/android/ffi", "apps/ios/ffi",
            "runtime/crates/platforms/android", "runtime/crates/platforms/ios",
        ):
            (self.root / relative).mkdir(parents=True)

        # The scanner's real source resolver needs the Cargo-locked checkout.
        # Keep this fixture independent of Cargo/network while running the real
        # source scan and policy helpers against the copied product contracts.
        manifest = (self.root / "apps/android/native/app/src/direct/AndroidManifest.xml").read_text()
        brand = re.search(r'android:name="\.computeruse\.([A-Za-z0-9_]+)AccessibilityService"', manifest)
        self.assertIsNotNone(brand)
        branding = self.root / "runtime/crates/branding/src/lib.rs"
        branding.parent.mkdir(parents=True)
        branding.write_text(f'pub const PRODUCT_NAME: &str = "{brand.group(1)}";\n')
        (self.root / "scripts/lib/runtime_source.py").write_text(
            "from pathlib import Path\n"
            "def resolve_runtime():\n"
            "    root = Path(__file__).resolve().parents[2] / 'runtime'\n"
            "    return {'packages': {'branding': str(root / 'crates/branding/Cargo.toml')}}\n"
            "if __name__ == '__main__':\n"
            "    print(Path(__file__).resolve().parents[2] / 'runtime')\n"
        )

    def scan(self, mode):
        return subprocess.run(
            ["bash", str(self.root / "scripts/mobile-linux/check-store-compliance.sh"), mode],
            cwd=self.root,
            capture_output=True,
            text=True,
        )

    def test_only_exact_removal_markers_are_exempt(self):
        for directory in ("play", "publicRelease"):
            overlay = self.root / "apps/android/native/app/src" / directory / "AndroidManifest.xml"
            original = overlay.read_text()
            for change in (original.replace('tools:node="remove"', 'tools:node="merge"', 1),
                           original.replace("</application>", '<service android:name=".Injected"/></application>'),
                           original.replace('tools:node="remove"', 'tools:node="remove" tools:selector="other"')):
                with self.subTest(directory=directory, change=change):
                    overlay.write_text(change)
                    self.assertNotEqual(self.scan("play").returncode, 0)
            overlay.write_text(original)
        (self.shared / "src/unreviewed.rs").write_text("// FOREGROUND_SERVICE_MEDIA_PROJECTION")
        self.assertIn("forbidden Android screen capture", self.scan("play").stderr)

    def test_only_local_app_may_use_the_required_release_switch(self):
        manifest = self.root / "apps/android/native/app/src/main/AndroidManifest.xml"
        original = manifest.read_bytes()
        android = "{http://schemas.android.com/apk/res/android}"
        local_app = ".apps.LocalAppProcessService"
        for service, attribute, value in (
            (local_app, "enabled", None),
            (local_app, "enabled", "true"),
            (local_app, "enabled", "${otherSwitch}"),
            (local_app, "exported", "true"),
            (".conversation.ConversationTurnService", "enabled", "${localAppServiceEnabled}"),
        ):
            root = ET.fromstring(original)
            node = root.find(f"application/service[@{android}name='{service}']")
            self.assertIsNotNone(node)
            if value is None:
                del node.attrib[android + attribute]
            else:
                node.set(android + attribute, value)
            ET.ElementTree(root).write(manifest, encoding="utf-8")
            for mode in ("play", "direct"):
                with self.subTest(mode=mode, service=service, attribute=attribute, value=value):
                    result = self.scan(mode)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f"specialUse service {service}", result.stderr)

    def test_voice_fixture_cannot_add_permissions_services_or_override_release(self):
        fixture = self.root / "apps/android/native/app/src/voiceFixture/AndroidManifest.xml"
        original = fixture.read_text()
        for change in (
            original.replace('tools:node="removeAll"', 'android:name="android.permission.INTERNET"', 1),
            original.replace('</application>', '<service android:name=".Extra"/></application>'),
            original.replace('android:allowBackup="false"', 'android:allowBackup="true"'),
        ):
            with self.subTest(change=change):
                fixture.write_text(change)
                result = self.scan("play")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("permission-free voice fixture", result.stderr)
        fixture.write_text(original)
        release = fixture.parents[1] / "release/AndroidManifest.xml"
        release.parent.mkdir(exist_ok=True)
        release.write_text(original)
        for mode in ("play", "direct"):
            result = self.scan(mode)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("manifest merger directive", result.stderr)

    def test_shared_sources_are_scanned_by_both_release_modes(self):
        cases = (
            ("// REQUEST_INSTALL_PACKAGES\n", "forbidden Android self-update"),
            ("ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE\n", "forbidden Android specialUse policy"),
            ('const POLICY: &str = "UIBackgroundModes";\n', "forbidden iOS background policy"),
        )
        planted = self.shared / "src/unreviewed.rs"
        for mode in ("play", "direct"):
            with self.subTest(mode=mode, case="clean"):
                result = self.scan(mode)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"{mode} store-compliance scan passed", result.stdout)
            for source, error in cases:
                with self.subTest(mode=mode, case=error):
                    planted.write_text(source)
                    try:
                        result = self.scan(mode)
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(error, result.stderr)
                        self.assertIn(str(planted), result.stderr)
                    finally:
                        planted.unlink()

    def test_missing_shared_sources_fail_closed(self):
        self.shared.rename(self.root / "packages/mobile-ffi-moved")
        for mode in ("play", "direct"):
            with self.subTest(mode=mode):
                result = self.scan(mode)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("required compliance source missing", result.stderr)
                self.assertIn(str(self.shared), result.stderr)


if __name__ == "__main__":
    unittest.main()
