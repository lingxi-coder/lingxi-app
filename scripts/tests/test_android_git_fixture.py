from contextlib import nullcontext
from http.client import HTTPSConnection
import os
from pathlib import Path
import ssl
import subprocess
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET

import android_git_fixture as fixture
import run_goal_mobile_ci as runner


class AndroidGitFixtureTest(unittest.TestCase):
    def test_loopback_fails_for_self_signed_certificate_only(self):
        with fixture.bad_cert_server() as (port, cert):
            client = HTTPSConnection("127.0.0.1", port, timeout=5)
            try:
                with self.assertRaises(ssl.SSLCertVerificationError) as error:
                    client.request("GET", "/any.git/info/refs")
                self.assertEqual(error.exception.verify_code, 18)  # Self-signed leaf.
            finally:
                client.close()
            # A test-only client trusting just this leaf still verifies its IP
            # and validity. The emulator's trust store is unchanged.
            context = ssl.create_default_context(cafile=cert)
            client = HTTPSConnection("127.0.0.1", port, timeout=5, context=context)
            try:
                client.request("GET", "/any.git/info/refs")
                self.assertEqual(client.getresponse().status, 404)
            finally:
                client.close()
        self.assertFalse(cert.parent.exists())

    def test_paired_suite_overrides_only_bad_cert_url(self):
        with (patch("android_agent_fixture.android_mcp", return_value=nullcontext({})),
              patch("android_skill_fixture.android_skill", return_value=nullcontext({})),
              patch("android_browser_fixture.browser_fixture", return_value=nullcontext()),
              patch.object(fixture, "bad_cert_server", return_value=nullcontext((4567, None))),
              patch.object(fixture, "emulator_reverse", return_value=nullcontext()) as reverse,
              patch.dict(os.environ, ANDROID_REQUIRED_REPLAY=""),
              patch.object(runner, "android_phase") as phase):
            case = ET.Element("testcase", classname=runner.APP_TEST_PACKAGE + "Sample", name="example")
            phase.return_value = subprocess.CompletedProcess(["gradle"], 0), [case], False
            runner.android_regressions(["gradle"], Path("."), True)
            reverse.assert_called_once_with("tcp:4567", "tcp:4567")
            git_flags = [arg for arg in phase.call_args.args[1] if "Arguments.git" in arg]
            self.assertEqual(git_flags, [
                "-Pandroid.testInstrumentationRunnerArguments.gitBadCertUrl=https://127.0.0.1:4567/any.git",
            ])
            runner.android_regressions(["gradle"], Path("."), False)
            self.assertFalse(any("Arguments.git" in arg for arg in phase.call_args.args[1]))
            self.assertEqual(reverse.call_count, 1)


if __name__ == "__main__":
    unittest.main()
