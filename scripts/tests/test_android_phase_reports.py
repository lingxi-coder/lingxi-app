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
