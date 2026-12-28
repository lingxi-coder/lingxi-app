import io
import os
from contextlib import redirect_stdout
from pathlib import Path
from subprocess import CompletedProcess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import run_goal_mobile_ci as runner


SAMPLE = runner.APP_TEST_PACKAGE + 'Sample'
PASS = f'<testcase classname="{SAMPLE}" name="testA"/>'
FAIL = PASS.replace('/>', '><failure message="PRIVATE">PRIVATE</failure></testcase>')


class DirectComputerUseTests(unittest.TestCase):
    def report(self, cases, *, skipped=None):
        lines = []
        for case in cases:
            cls, method = case.split("#")
            for code in ("1", "-3" if case == skipped else "0"):
                lines.extend([
                    f"INSTRUMENTATION_STATUS: class={runner.COMPUTER_USE_PACKAGE}.{cls}",
                    f"INSTRUMENTATION_STATUS: test={method}",
                    "INSTRUMENTATION_STATUS: stream=PRIVATE",
                    f"INSTRUMENTATION_STATUS_CODE: {code}",
                ])
        return "\n".join([*lines, f"OK ({len(cases)} tests)", "INSTRUMENTATION_CODE: -1"])

    def check_report(self, report, *, exit_code=0):
        output = io.StringIO()
        result = CompletedProcess([], exit_code, report, "PRIVATE")
        with patch.object(runner.subprocess, "run", return_value=result) as invoke, redirect_stdout(output):
            passed = runner.android_direct_computer_use(["fixture"])
        self.assertEqual(invoke.call_args.args[0][-4:],
                         ["-e", "package", runner.COMPUTER_USE_PACKAGE, runner.DIRECT_RUNNER])
        self.assertNotIn("PRIVATE", output.getvalue())
        return passed

    def test_required_inventory_matches_sources_and_package_runs_extra_cases(self):
        sources = runner.ANDROID / "app/src/androidTestDirect/java" / runner.COMPUTER_USE_PACKAGE.replace(".", "/")
        for cls, minimum in (("ComputerUseAppDiscoveryTest", 1), ("ComputerUseWindowIsolationTest", 6),
                             ("ComputerUseTestActivityTest", 2)):
            self.assertGreaterEqual(sum(case.startswith(cls + "#") for case in runner.DIRECT_COMPUTER_USE), minimum)
        for case in runner.DIRECT_COMPUTER_USE:
            cls, method = case.split("#")
            self.assertIn(f"fun {method}(", (sources / f"{cls}.kt").read_text())
        self.assertTrue(self.check_report(self.report([*runner.DIRECT_COMPUTER_USE, "AnotherTest#more"])))

    def test_rejects_missing_duplicate_skipped_wrong_package_and_incomplete_runs(self):
        cases = sorted(runner.DIRECT_COMPUTER_USE)
        valid = self.report(cases)
        for report in (
            self.report([]),
            self.report([*cases[1:], "UnrelatedTest#PRIVATE"]),
            self.report([*cases, cases[0]]),
            self.report(cases, skipped=cases[0]),
            valid.replace(runner.COMPUTER_USE_PACKAGE, "PRIVATE"),
            valid.replace("INSTRUMENTATION_STATUS_CODE: 0", "INSTRUMENTATION_STATUS_CODE: -2", 1),
            valid.replace("OK (", "FAILED ("),
            valid.replace("INSTRUMENTATION_CODE: -1", ""),
        ):
            self.assertFalse(self.check_report(report))
        self.assertFalse(self.check_report(valid, exit_code=1))

    def test_direct_emulator_job_propagates_package_failure(self):
        app_result = CompletedProcess([], 0, "INSTRUMENTATION_STATUS_CODE: 0\nOK (1 test)\n", "")
        with patch.object(runner.subprocess, "check_output", side_effect=["emulator-5554", "", "35"]), \
             patch.object(runner.subprocess, "run", return_value=app_result), \
             patch.object(runner, "android_direct_computer_use", return_value=False) as package, \
             redirect_stdout(io.StringIO()), self.assertRaisesRegex(RuntimeError, "Direct app regressions failed"):
            runner.android_direct_apps()
        package.assert_called_once_with(["adb", "-s", "emulator-5554"])


class AndroidPhaseReportsTest(unittest.TestCase):
    def phase(self, report=None, *, old=None, code=0, cases=0, unreadable=False):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'TEST-suite.xml'
            if old is not None:
                path.write_text(old)
                os.utime(path, (1, 1))

            def gradle(command, **kwargs):
                if report is not None:
                    path.write_text(report)
                return CompletedProcess(command, code)

            output = io.StringIO()
            with patch.object(runner.subprocess, 'run', gradle), redirect_stdout(output):
                result, parsed, bad = runner.android_phase('fixture', ['gradle'], path.parent)
            self.assertEqual((result.returncode, len(parsed), bad), (code, cases, unreadable))
            self.assertIn(f'Android fixture exit={code} fresh_cases={cases} unreadable={unreadable}',
                          output.getvalue())
            self.assertNotIn('PRIVATE', output.getvalue())
            return parsed, output.getvalue()

    def test_success(self):
        self.phase(PASS, cases=1)

    def test_failure(self):
        _, output = self.phase(FAIL, code=17, cases=1)
        self.assertIn(f'failure {SAMPLE}#testA', output)

    def test_assumption_is_skipped_only_for_successful_regression(self):
        skipped = FAIL.replace("PRIVATE</failure>", "org.junit.AssumptionViolatedException: PRIVATE</failure>")
        def execute(body):
            with TemporaryDirectory() as tmp:
                results = Path(tmp)
                def gradle(command, **kwargs):
                    (results / "TEST-report.xml").write_text(f"<testsuite>{body}</testsuite>")
                    return CompletedProcess(command, 0)
                with patch.object(runner.subprocess, "run", gradle), redirect_stdout(io.StringIO()):
                    runner.android_regressions(["gradle"], results, False)
        execute(PASS + skipped)
        with self.assertRaisesRegex(RuntimeError, "No Android regression"):
            execute(skipped)
        with self.assertRaisesRegex(RuntimeError, "contain failures"):
            execute(PASS + skipped + FAIL)
        parsed, _ = self.phase(skipped, cases=1)
        self.assertIsNotNone(parsed[0].find("failure"))

    def test_assumption_never_hides_a_real_exception(self):
        from xml.etree.ElementTree import Element
        assumption = "org.junit.AssumptionViolatedException"
        self.assertTrue(runner.junit_assumption(Element("failure", type=assumption)))
        trace = Element("failure", message=assumption + ": unavailable")
        trace.text = "  at Example.run(Example.kt:9)"
        self.assertTrue(runner.junit_assumption(trace))
        self.assertFalse(runner.junit_assumption(Element("failure", type="java.lang.AssertionError", message=assumption)))
        self.assertFalse(runner.junit_assumption(Element("failure", message="Caused by: " + assumption)))
        self.assertFalse(runner.junit_assumption(Element("failure", message=assumption + "Extra")))

    def test_missing(self):
        self.phase(code=5)

    def test_unchanged(self):
        self.phase(old=FAIL)

    def test_same_length_rewrite(self):
        parsed, _ = self.phase(PASS.replace('testA', 'testB'), old=PASS, cases=1)
        self.assertEqual(parsed[0].get('name'), 'testB')

    def test_regression_rejects_an_all_skipped_run(self):
        with TemporaryDirectory() as tmp:
            results = Path(tmp)
            def gradle(command, **kwargs):
                (results / "TEST-suite.xml").write_text(PASS.replace("/>", "><skipped/></testcase>"))
                return CompletedProcess(command, 0)
            with patch.object(runner.subprocess, "run", gradle), self.assertRaisesRegex(RuntimeError, "No Android regression"):
                runner.android_regressions(["gradle"], results, False)

    def test_malformed_case_cannot_echo_a_private_class_or_location(self):
        report = FAIL.replace(SAMPLE, "other.PRIVATE").replace(
            "PRIVATE</failure>", "at other.PRIVATE.run(PRIVATE.kt:7)</failure>")
        self.phase(report, code=1, cases=1)

    def test_truncated(self):
        self.phase('<testsuite>PRIVATE', code=8, unreadable=True)

    def test_unknown_encoding(self):
        for code in (0, 17):
            with self.subTest(code=code):
                self.phase('<?xml version="1.0" encoding="PRIVATE-unknown"?>' + PASS,
                           code=code, unreadable=True)

    def test_invalid_identifier(self):
        _, output = self.phase(FAIL.replace('testA', 'PRIVATE data'), cases=1, code=1)
        self.assertIn('failure unidentified', output)


if __name__ == '__main__':
    unittest.main()
