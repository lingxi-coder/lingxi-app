from contextlib import nullcontext, redirect_stdout
from io import StringIO
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET

import android_emulator_transport as transport
import run_goal_mobile_ci as runner


NAME = runner.APP_TEST_PACKAGE + "Sample#testExample"
CASE = '<testcase classname="' + runner.APP_TEST_PACKAGE + 'Sample" name="testExample">{}</testcase>'


class EmulatorTransportTest(unittest.TestCase):
    def test_detects_only_gradle_offline_diagnostic_and_retains_exit_code(self):
        for message, expected in [
            ("adb: device offline", False),
            ("Error Output: adb: device offline", True),
            (" Error Output: adb: device 'emulator-5554' not found", True),
            ("adb: device 'emulator-5554' not found", False),
            ("Error Output: adb: device 'physical-device' not found", False),
            ("Error Output: adb: device 'emulator-abc' not found", False),
            ("Error Output: adb: device 'emulator-5554' not found in assertion", False),
        ]:
            with redirect_stdout(StringIO()):
                execution = transport.run_paired_gradle(
                    [sys.executable, "-c", f"print({message!r}); raise SystemExit(3)"], Path.cwd())
            self.assertEqual(execution.returncode, 3)
            self.assertEqual(execution.device_offline, expected)

    def test_no_retry_for_real_failures_or_malformed_cases(self):
        for detail in ['<failure type="java.lang.AssertionError"/>', '<failure message="PRIVATE"/>',
                       '<failure>at Test.run()</failure>', '<error/>', '<failure/><failure/>', '<skipped/>',
                       '<failure/><skipped/>', '<failure/><error type="org.junit.AssumptionViolatedException"/>']:
            self.assertIsNone(transport.interrupted_case([ET.fromstring(CASE.format(detail))], runner.junit_assumption, runner.ANDROID_TEST_NAMESPACE))
        bad = ET.fromstring(CASE.format('<failure/>').replace('testExample', 'testExample INVALID'))
        self.assertIsNone(transport.interrupted_case([bad], runner.junit_assumption, runner.ANDROID_TEST_NAMESPACE))
        # Losing the AVD after a real assertion must not erase that failure.
        interrupted = ET.fromstring(CASE.format("<failure/>"))
        assertion = ET.fromstring(CASE.format('<failure type="java.lang.AssertionError"/>')
                                  .replace("testExample", "testAssertion"))
        self.assertIsNone(transport.interrupted_case(
            [assertion, interrupted], runner.junit_assumption, runner.ANDROID_TEST_NAMESPACE))

    def test_browser_cleanup_cannot_replace_the_suite_failure(self):
        from android_browser_fixture import browser_fixture
        answers = ["1", "package:chrome", "", "null"] + [""] * 6 + [subprocess.TimeoutExpired("adb", 30)]
        with (patch.dict(os.environ, GITHUB_ACTIONS="true"),
              patch("android_browser_fixture.probe_browser"),
              patch.object(subprocess, "check_output", side_effect=answers),
              self.assertRaises(transport.InterruptedEmulator) as error, browser_fixture()):
            raise transport.InterruptedEmulator(NAME)
        self.assertTrue(error.exception.cleanup_failed)

    def test_cleanup_failure_alone_still_fails(self):
        with patch.object(subprocess, "run", side_effect=[None, subprocess.CalledProcessError(1, "adb")]):
            with self.assertRaises(subprocess.CalledProcessError):
                with transport.emulator_reverse("tcp:80", "tcp:180"):
                    pass

    def test_only_an_offline_run_and_lost_owned_mapping_request_one_replay(self):
        for message, allowed in [("adb: error: listener 'tcp:80' not found", True),
                                 ("adb: error: listener 'tcp:81' not found", False), ("other", False)]:
            with TemporaryDirectory() as path, patch.dict(os.environ, GITHUB_ACTIONS="true",
                    ANDROID_REQUIRED_REPLAY="", GITHUB_ENV=str(Path(path) / "env")):
                error = subprocess.CalledProcessError(1, "adb", stderr=message)
                with patch.object(subprocess, "run", side_effect=[None, error]) as run:
                    with self.assertRaises(transport.InterruptedEmulator) as closed:
                        with transport.emulator_reverse("tcp:80", "tcp:180"):
                            raise transport.InterruptedEmulator(NAME)
                self.assertEqual(run.call_args_list[0].args[0], ["adb", "-e", "reverse", "--no-rebind", "tcp:80", "tcp:180"])
                closed.exception.request_replay()
                with patch.dict(os.environ, ANDROID_REQUIRED_REPLAY=NAME):
                    closed.exception.request_replay()
                env = Path(os.environ["GITHUB_ENV"])
                self.assertEqual(env.exists(), allowed)
                if allowed:
                    self.assertEqual(env.read_text(), f"ANDROID_REQUIRED_REPLAY={NAME}\n")

    def run_suite(self, detail, code=0, offline=False, required="", unreadable=False):
        execution = subprocess.CompletedProcess(["gradle"], code)
        execution.device_offline = offline
        cases = [ET.fromstring(CASE.format(detail)), ET.fromstring(CASE.format("").replace("testExample", "other"))]
        with (patch("android_agent_fixture.android_mcp", return_value=nullcontext({})),
              patch("android_skill_fixture.android_skill", return_value=nullcontext({})),
              patch("android_browser_fixture.browser_fixture", return_value=nullcontext()),
              patch("android_git_fixture.android_bad_cert", return_value=nullcontext({})),
              patch.dict(os.environ, ANDROID_REQUIRED_REPLAY=required),
              patch.object(runner, "android_phase", return_value=(execution, cases, unreadable))):
            runner.android_regressions(["gradle"], Path("."), True)

    def test_disconnection_requires_readable_fresh_reports_and_no_real_failure(self):
        with self.assertRaises(transport.InterruptedEmulator) as error:
            self.run_suite("<failure/>", 1, True)
        self.assertEqual(error.exception.case, NAME)
        for offline, unreadable, detail in [(True, True, "<failure/>"), (False, False, "<failure/>"),
                                             (True, False, '<failure message="assertion"/>')]:
            with self.assertRaisesRegex(RuntimeError, "paired regression failed"):
                self.run_suite(detail, 1, offline, unreadable=unreadable)

    def test_replay_cannot_pass_by_skipping_or_omitting_the_interrupted_case(self):
        self.run_suite("", required=NAME)
        for detail, required in [("<skipped/>", NAME), ("", NAME + "Missing")]:
            with self.assertRaisesRegex(RuntimeError, "interrupted test did not pass"):
                self.run_suite(detail, required=required)


if __name__ == "__main__":
    unittest.main()
