import unittest
from pathlib import Path
from xml.etree.ElementTree import Element

from run_goal_mobile_ci import android_failure_location


class AndroidFailureTests(unittest.TestCase):
    def test_compose_callback_with_generic_xml_type(self):
        detail = Element("failure", type="failure", message="private UI text")
        detail.text = (
            "java.lang.AssertionError: private value\n"
            "  at androidx.compose.Foo.run(Other.kt:13)\n"
            "  at com.example.Generated$1.invoke(CardTest.kt:90)"
        )
        self.assertEqual(
            android_failure_location(detail, "com.example.CardTest"),
            "java.lang.AssertionError at CardTest.kt:90",
        )

    def test_guest_without_test_frame(self):
        detail = Element("failure", message="can't cd /private/name expected:<0> but was:<2>")
        self.assertEqual(
            android_failure_location(detail, "com.example.UnifiedLocalAppsAcceptanceTest"),
            "failure, exit=2, category=cwd",
        )

    def test_unrelated_frame_and_message_are_not_echoed(self):
        detail = Element("failure", message="private value\n at another.Class.run(SecretTest.kt:90)")
        self.assertEqual(android_failure_location(detail, "com.example.CardTest"), "failure")

    def test_direct_frame_takes_priority(self):
        detail = Element("failure", type="java.lang.AssertionError")
        detail.text = "at example.Other.run(CardTest.kt:7)\nat example.CardTest$1.invoke(CardTest.kt:8)"
        self.assertEqual(android_failure_location(detail, "example.CardTest"),
                         "java.lang.AssertionError at CardTest.kt:8")

    def test_full_guest_probe_redacts_raw_values(self):
        from run_goal_mobile_ci import guest_exit_detail

        for probe, code in (("uid-command", 40), ("python3", 41), ("node", 42),
                            ("npm", 43), ("shell", 2)):
            trace = f"java.lang.AssertionError: guest-probe={probe} private expected:<0> but was:<{code}>"
            self.assertEqual(guest_exit_detail(trace, "UnifiedLocalAppsAcceptanceTest"),
                             f", exit={code}, probe={probe}")
        for probe in ("uid-value", "home-value"):
            trace = f"INSTRUMENTATION_STATUS: stack=java.lang.AssertionError: guest-probe={probe}\n"
            self.assertEqual(guest_exit_detail(trace, "UnifiedLocalAppsAcceptanceTest"), f", probe={probe}")
        self.assertEqual(guest_exit_detail("guest-probe=private", "UnifiedLocalAppsAcceptanceTest"), "")

    def test_guest_exit_assertion_omits_streams_before_junit_serialization(self):
        source = (Path(__file__).resolve().parents[2] /
                  "apps/android/native/app/src/androidTest/java/com/lingxi/code/apps/"
                  "UnifiedLocalAppsAcceptanceTest.kt").read_text()
        start = source.index("val probe = when (tools.exitCode)")
        end = source.index('val python = publish("python")', start)
        assertions = source[start:end]
        self.assertIn('assertEquals("guest-probe=$probe", 0, tools.exitCode)', assertions)
        self.assertNotIn("tools.stderr", assertions)

        detail = Element("failure", type="java.lang.AssertionError",
                         message="guest-probe=node expected:<0> but was:<42>")
        detail.text = "GUEST_STREAM_SENTINEL"
        self.assertEqual(android_failure_location(detail, "example.UnifiedLocalAppsAcceptanceTest"),
                         "java.lang.AssertionError, exit=42, probe=node")
