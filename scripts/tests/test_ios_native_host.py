import os
import plistlib
import subprocess
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import run_goal_mobile_ci as ci


@contextmanager
def repository_cache():
    with patch.dict(os.environ, {"LINGXI_SWIFTPM_CACHE": "/tmp/fixture SwiftPM"}):
        yield


class NativeHostTests(unittest.TestCase):
    def run_suite(self, regressions_only, *, flat=False, paired=False):
        seen = []
        self.builds = []
        resolutions = []
        unit_target = ci.IOS_GOAL_TEST.split("/")[0]

        def xcode(command, **kwargs):
            if "-resolvePackageDependencies" in command:
                self.assertEqual(command[:2], ["xcodebuild", "-resolvePackageDependencies"])
                self.assertEqual(kwargs, {"cwd": ci.IOS, "check": True, "timeout": 45 * 60,
                                          "stdout": subprocess.PIPE, "stderr": subprocess.STDOUT})
                resolutions.append(command[2:])
                return
            if "build-for-testing" in command:
                self.assertEqual(kwargs, {"cwd": ci.IOS, "check": True, "timeout": 45 * 60})
                self.assertEqual(resolutions, [command[2:-7]])
                self.assertEqual(command[-7:-2], [
                    "-quiet",
                    "-jobs", "2", "OTHER_SWIFT_FLAGS=$(inherited) -driver-batch-size-limit 12",
                    "COMPILER_INDEX_STORE_ENABLE=NO",
                ])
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
            if command[0] == "xcrun":
                if command[2] == "shutdown":
                    self.assertEqual(command, ["xcrun", "simctl", "shutdown", "sim"])
                    seen.append("shutdown")
                    return
                self.assertEqual(command, ["xcrun", "simctl", "bootstatus", "sim", "-b"])
                self.assertEqual(len(self.builds), 1)
                self.assertEqual(seen, [])
                seen.append("boot")
                return
            path = Path(command[command.index("-xctestrun") + 1])
            if path.name == "Regressions.xctestrun":
                self.assertIn(f"-skip-testing:{ci.IOS_GOAL_TEST}", command)
                self.assertEqual(command[command.index("-parallel-testing-enabled") + 1], "NO")
                self.assertEqual(command[command.index("-test-timeouts-enabled") + 1], "YES")
                self.assertEqual(command[command.index("-default-test-execution-time-allowance") + 1], "600")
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
            ci.ios("http://127.0.0.1:1234", "sim", True, regressions_only, "other" if paired else None)
        self.assertEqual(len(self.builds), 1)
        return seen

    def test_only_completed_resolution_can_seed_cache_even_if_build_fails(self):
        with repository_cache(), tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "outputs"
            for resolved in (True, False):
                output.write_text("previous=kept\n")
                failure = subprocess.CalledProcessError(1, "xcodebuild")
                with self.subTest(resolved=resolved), patch.dict(os.environ, GITHUB_OUTPUT=str(output)), \
                        patch.object(ci.subprocess, "run", side_effect=[None, failure] if resolved else [failure]):
                    with self.assertRaises(subprocess.CalledProcessError):
                        ci.ios("http://127.0.0.1:1234", "sim", True)
                    self.assertEqual(output.read_text(), "previous=kept\n" + ("resolved=true\n" if resolved else ""))

    def test_boot_after_build_for_paired_suites(self):
        with patch.dict(os.environ, GITHUB_ACTIONS="true"):
            self.assertEqual(self.run_suite(False, paired=True), ["boot", "http://127.0.0.1:1234", "shutdown", None])
        with patch.dict(os.environ, GITHUB_ACTIONS="false"):
            self.assertEqual(self.run_suite(False, paired=True), ["boot", "http://127.0.0.1:1234", None])

    def test_stalled_download_reuses_project_and_budget(self):
        errors = [subprocess.TimeoutExpired("xcodebuild", 2700),
                  subprocess.CalledProcessError(74, "xcodebuild", output=b"The request timed out."), None]
        with patch.object(ci.subprocess, "run", side_effect=errors) as run:
            ci.resolve_ios_packages(["-clonedSourcePackagesDirPath", "/tmp/source packages"])
            self.assertEqual(len({tuple(call.args[0]) for call in run.call_args_list}), 1)
            self.assertEqual(sum(call.kwargs["timeout"] for call in run.call_args_list), 150 * 60)

    def test_failed_resolution_stops_before_compilation_and_tests(self):
        for error in (subprocess.TimeoutExpired("xcodebuild", 2700), subprocess.CalledProcessError(1, "xcodebuild")):
            with self.subTest(error=type(error)), patch.object(ci.subprocess, "run", side_effect=error) as run:
                with self.assertRaises(type(error)):
                    ci.ios("http://127.0.0.1:1234", "sim", True)
                self.assertEqual(run.call_count, 3 if isinstance(error, subprocess.TimeoutExpired) else 1)
                self.assertIn("-resolvePackageDependencies", run.call_args.args[0])

    def test_regression_host_does_not_start_a_conversation_or_oracle(self):
        self.assertEqual(self.run_suite(True), [None])

    def test_goal_oracle_is_not_inherited_by_regressions(self):
        self.assertEqual(self.run_suite(False), ["http://127.0.0.1:1234", None])

    def test_flat_xctestrun_keeps_ui_and_goal_environments_separate(self):
        self.assertEqual(self.run_suite(False, flat=True), ["http://127.0.0.1:1234", None])

    def test_cache_reuses_repositories_without_sharing_checkouts_or_builds(self):
        builds = []
        with repository_cache():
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
