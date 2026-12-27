import os
import plistlib
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

import run_goal_mobile_ci as ci


class NativeHostTests(unittest.TestCase):
    def run_suite(self, regressions_only, *, flat=False):
        seen = []
        self.builds = []
        resolutions = []
        unit_target = ci.IOS_GOAL_TEST.split("/")[0]

        def xcode(command, **kwargs):
            if "-resolvePackageDependencies" in command:
                self.assertEqual(command[:2], ["xcodebuild", "-resolvePackageDependencies"])
                self.assertEqual(kwargs, {"cwd": ci.IOS, "check": True, "timeout": 90 * 60})
                resolutions.append(command[2:])
                return
            if "build-for-testing" in command:
                self.assertEqual(kwargs, {"cwd": ci.IOS, "check": True, "timeout": 45 * 60})
                self.assertEqual(resolutions, [command[2:-2]])
                self.assertEqual(command[-2:], ["-disableAutomaticPackageResolution", "-skipPackageUpdates"])
                self.builds.append(command)
                root = Path(command[command.index("-derivedDataPath") + 1]) / "Build/Products"
                root.mkdir(parents=True)
                targets = [{"BlueprintName": name, "EnvironmentVariables": {"KEEP": "1"}}
                           for name in (unit_target, "AppUITests")]
                run_file = ({target["BlueprintName"]: target for target in targets} if flat else
                            {"TestConfigurations": [{"TestTargets": targets}]})
                (root / "App.xctestrun").write_bytes(plistlib.dumps(run_file))
                return
            path = Path(command[command.index("-xctestrun") + 1])
            spec = plistlib.loads(path.read_bytes())
            targets = ([spec[unit_target], spec["AppUITests"]] if flat else
                       spec["TestConfigurations"][0]["TestTargets"])
            unit, ui = (target["EnvironmentVariables"] for target in targets)
            self.assertEqual(ui, {"KEEP": "1"})
            self.assertEqual(unit["KEEP"], "1")
            self.assertEqual(unit[ci.IOS_ISOLATION_KEY], "1")
            self.assertEqual(unit["NATIVE_UNIT_HOST"], "1")
            seen.append(unit.get("GOAL_ORACLE"))
            return ci.subprocess.CompletedProcess(command, 0)

        with patch.object(ci.subprocess, "run", side_effect=xcode), \
                patch.object(ci, "run_goal", side_effect=xcode), patch.object(ci, "verify_ios_goal"):
            ci.ios("http://127.0.0.1:1234", "sim", True, regressions_only)
        self.assertEqual(len(self.builds), 1)
        return seen

    def test_failed_resolution_stops_before_compilation_and_tests(self):
        for error in (subprocess.TimeoutExpired("xcodebuild", 5400), subprocess.CalledProcessError(1, "xcodebuild")):
            with self.subTest(error=type(error)), patch.object(ci.subprocess, "run", side_effect=error) as run:
                with self.assertRaises(type(error)):
                    ci.ios("http://127.0.0.1:1234", "sim", True)
                run.assert_called_once()
                self.assertIn("-resolvePackageDependencies", run.call_args.args[0])

    def test_regression_host_does_not_start_a_conversation_or_oracle(self):
        self.assertEqual(self.run_suite(True), [None])

    def test_goal_oracle_is_not_inherited_by_regressions(self):
        self.assertEqual(self.run_suite(False), ["http://127.0.0.1:1234", None])

    def test_flat_xctestrun_keeps_ui_and_goal_environments_separate(self):
        self.assertEqual(self.run_suite(False, flat=True), ["http://127.0.0.1:1234", None])

    def test_cache_reuses_repositories_without_sharing_checkouts_or_builds(self):
        builds = []
        with patch.dict(os.environ, {"LINGXI_SWIFTPM_CACHE": "/tmp/fixture SwiftPM"}):
            for regressions in (True, False):
                self.run_suite(regressions)
                builds.extend(self.builds)
        checkouts = set()
        for build in builds:
            self.assertNotIn("-disablePackageRepositoryCache", build)
            self.assertEqual(build[build.index("-packageCachePath") + 1], "/tmp/fixture SwiftPM")
            derived = Path(build[build.index("-derivedDataPath") + 1])
            checkout = Path(build[build.index("-clonedSourcePackagesDirPath") + 1])
            self.assertEqual(checkout, derived / "SourcePackages")
            checkouts.add(checkout)
        self.assertEqual(len(checkouts), 2)
        with patch.dict(os.environ, {"LINGXI_SWIFTPM_CACHE": ""}):
            self.run_suite(False)
            self.assertIn("-disablePackageRepositoryCache", self.builds[0])
