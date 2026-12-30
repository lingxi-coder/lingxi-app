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

    def test_new_session_timeout_only_reports_known_page_tags(self):
        case = "example.AppFlowUiTest"
        for tag in ("home.new-session", "home.chat", "tag.conversationBack"):
            detail = Element("failure", message=f"Page did not appear ({tag})\nprivate conversation")
            self.assertEqual(android_failure_location(detail, case), f"failure, page={tag}")
            self.assertEqual(android_failure_location(detail, "example.OtherTest"), "failure")
        detail = Element("failure", message="Page did not appear (home.chat.private)")
        self.assertEqual(android_failure_location(detail, case), "failure")

    def test_agent_browser_diagnostics_are_allowlisted(self):
        case = "example.apps.LocalAppAgentAcceptanceTest"
        detail = Element("failure", message="Browser-side acceptance failed: phase=R2, code=browser_, private")
        self.assertEqual(android_failure_location(detail, case), "failure, phase=R2, category=browser_")
        for phase in ("W", "replay", "task-get", "events", "validation", "history"):
            detail.set("message", f"Browser-side acceptance failed: phase={phase}, code=busy, errorName=private")
            self.assertEqual(android_failure_location(detail, case), f"failure, phase={phase}, category=busy")
        detail.set("message", "Browser-side acceptance failed: phase=history-private, code=busy, errorName=private")
        self.assertEqual(android_failure_location(detail, case), "failure")
        detail.set("message", "Agent gateway failed: method=agent.tasks.events, code=busy private")
        self.assertEqual(android_failure_location(detail, case), "failure, operation=tasks.events, category=busy")
        detail.set("message", "Agent gateway operation agent.tasks.get returned HTTP 429 after 8ms: private")
        self.assertEqual(android_failure_location(detail, case), "failure, operation=tasks.get, status=429")
        detail.set("message", "Agent gateway failed: method=agent.chats.private, code=private")
        self.assertEqual(android_failure_location(detail, case), "failure")

    def test_skill_recovery_reports_only_fixed_phase_and_category(self):
        case = "example.apps.LocalAppAgentAcceptanceTest"
        for phase in ("replay", "task-get", "events", "validation", "history"):
            with self.subTest(phase=phase):
                detail = Element("failure", message=f"Browser-side acceptance failed: phase={phase}, code=agent_st, private")
                self.assertEqual(android_failure_location(detail, case), f"failure, phase={phase}, category=agent_st")
        detail = Element("failure", message="Browser-side acceptance failed: phase=W, code=host_una, private")
        self.assertEqual(android_failure_location(detail, case), "failure, phase=W, category=host_una")
        detail = Element("failure", message="Browser-side acceptance failed: phase=history-private, code=busy")
        self.assertEqual(android_failure_location(detail, case), "failure")
        detail.set("message", "Browser-side acceptance failed: phase=events, code=chat_sto-private")
        self.assertEqual(android_failure_location(detail, case), "failure, phase=events")

    def test_browser_timeout_discloses_only_a_known_phase(self):
        case = "com.example.UnifiedLocalAppsAcceptanceTest"
        detail = Element("failure", message="Browser fixture timed out at picker-ready: private page")
        self.assertEqual(android_failure_location(detail, case), "failure, phase=picker-ready")
        detail.set("message", "Browser fixture timed out at private")
        self.assertEqual(android_failure_location(detail, case), "failure")

    def test_picker_observations_are_fixed_and_only_for_documents_select(self):
        case = "com.example.UnifiedLocalAppsAcceptanceTest"
        detail = Element("failure", message="Browser fixture timed out at documents-select "
                         "picker-observed=111111111 picker-window=documents PRIVATE_UI_SENTINEL")
        self.assertEqual(android_failure_location(detail, case), "failure, phase=documents-select, "
                         "picker-observed=permission-prompt+deny-tap+documents-window+drawer-node+drawer-click+"
                         "root-node+root-click+file-node+tile-tap, picker-window=documents")
        for index, label in enumerate(("permission-prompt", "deny-tap", "documents-window", "drawer-node",
                                        "drawer-click", "root-node", "root-click", "file-node", "tile-tap")):
            bits = "0" * index + "1" + "0" * (8 - index)
            detail.set("message", f"Browser fixture timed out at documents-select picker-observed={bits} picker-window=browser")
            self.assertEqual(android_failure_location(detail, case), f"failure, phase=documents-select, picker-observed={label}, picker-window=browser")
        detail.set("message", "Browser fixture timed out at documents-select picker-observed=000000000 picker-window=none")
        self.assertEqual(android_failure_location(detail, case), "failure, phase=documents-select, picker-observed=none, picker-window=none")
        for malformed in ("picker-observed=11111111 picker-window=browser", "picker-observed=1111111111 picker-window=browser",
                          "picker-observed=11111111X picker-window=browser", "picker-observed=111111111 picker-window=PRIVATE_UI_SENTINEL",
                          "picker-observed=111111111 picker-window=browser.private"):
            detail.set("message", "Browser fixture timed out at documents-select " + malformed)
            self.assertEqual(android_failure_location(detail, case), "failure, phase=documents-select")
        detail.set("message", "Browser fixture timed out at file-return picker-observed=111111111 picker-window=other")
        self.assertEqual(android_failure_location(detail, case), "failure, phase=file-return")

    def test_guest_step_redacts_stderr_and_keeps_the_code(self):
        case = "com.example.MobileLinuxProductAcceptanceTest"
        detail = Element("failure", message="guest-stage=identity guest-reason=fork private expected:<0> but was:<2>")
        self.assertEqual(android_failure_location(detail, case), "failure, exit=2, stage=identity, reason=fork")
        for reason in ("fork-unsupported", "fork-resource", "fork-denied"):
            detail.set("message", f"guest-stage=elevation guest-reason={reason} private")
            self.assertEqual(android_failure_location(detail, case), f"failure, stage=elevation, reason={reason}")
        detail.set("message", "guest-stage=identity guest-reason=fork-private")
        self.assertEqual(android_failure_location(detail, case), "failure")
        detail.set("message", "guest-stage=identity guest-reason=private")
        self.assertEqual(android_failure_location(detail, case), "failure")

    def test_scroll_phase_never_echoes_screen_contents(self):
        case = "com.example.MobileScrollAcceptanceTest"
        detail = Element("failure", message="MOBILE_SCROLL_TIMEOUT phase=directory-heavy-b stage=focus private")
        self.assertEqual(android_failure_location(detail, case), "failure, phase=directory-heavy-b, stage=focus")
        detail.set("message", "MOBILE_SCROLL_TIMEOUT phase=messages-400 stage=private")
        self.assertEqual(android_failure_location(detail, case), "failure")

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
        start = source.index("val uid = linux.runCommand")
        end = source.index('val python = publish("python")', start)
        assertions = source[start:end]
        self.assertIn('assertGuestSuccess("identity", uid, "uid-command")', assertions)
        self.assertIn('assertTrue("guest-probe=uid-value", uid.stdout.trim() == "1000")', assertions)
        self.assertIn('assertGuestSuccess("tools", tools, probe)', assertions)
        self.assertNotIn("tools.stderr", assertions)
        self.assertNotIn("assertTrue(tools.stdout", assertions)

        detail = Element("failure", type="java.lang.AssertionError",
                         message="guest-probe=node expected:<0> but was:<42>")
        detail.text = "GUEST_STREAM_SENTINEL"
        self.assertEqual(android_failure_location(detail, "example.UnifiedLocalAppsAcceptanceTest"),
                         "java.lang.AssertionError, exit=42, probe=node")
