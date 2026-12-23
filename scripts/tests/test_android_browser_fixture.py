import os
import unittest
import urllib.request
from unittest.mock import patch

import android_browser_fixture as fixture


class BrowserTests(unittest.TestCase):
    def test_local_invocation_leaves_devices_untouched(self):
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "false"}), patch.object(fixture.subprocess, "check_output") as adb:
            with fixture.browser_fixture():
                pass
            adb.assert_not_called()

    @patch.dict(os.environ, {"GITHUB_ACTIONS": "true"})
    def test_refuses_physical_device_or_existing_configuration(self):
        for answers in [["0"], ["1", "package:chrome", "present"], ["1", "package:chrome", "", "other"]]:
            with patch.object(fixture.subprocess, "check_output", side_effect=answers) as adb:
                with self.assertRaises(RuntimeError), fixture.browser_fixture():
                    self.fail("unreachable")
                self.assertFalse(any("force-stop" in c.args[0] for c in adb.call_args_list))

    @patch.dict(os.environ, {"GITHUB_ACTIONS": "true"})
    def test_resets_fixture_after_test_failure(self):
        with patch.object(fixture.subprocess, "check_output", side_effect=["1", "package:chrome", "", "null"] + [""] * 11) as adb, patch.object(fixture, "probe_browser") as probe:
            with self.assertRaisesRegex(RuntimeError, "late failure"), fixture.browser_fixture():
                probe.assert_called_once()
                raise RuntimeError("late failure")
            commands = [c.args[0][3:] for c in adb.call_args_list]
            camera = "android.permission.CAMERA"
            notifications = "android.permission.POST_NOTIFICATIONS"
            self.assertNotIn(["pm", "grant", fixture.CHROME, camera], commands)
            self.assertIn(["pm", "grant", fixture.CHROME, notifications], commands)
            self.assertIn(["pm", "set-permission-flags", fixture.CHROME, camera, "user-set", "user-fixed"], commands)
            self.assertEqual(commands[-5:], [
                ["am", "force-stop", fixture.CHROME], ["am", "clear-debug-app"],
                ["pm", "clear-permission-flags", fixture.CHROME, camera, "user-set", "user-fixed"],
                ["pm", "revoke", fixture.CHROME, notifications], ["rm", "-f", fixture.FLAGS],
            ])

    def test_loopback_probe_is_served_and_forward_removed(self):
        def fake_launch(*args):
            if "-d" in args:
                url = args[args.index("-d") + 1]
                with urllib.request.urlopen(url, timeout=5) as page:
                    self.assertIn(b"fetch('/ready')", page.read())
                with urllib.request.urlopen(url + "ready", timeout=5) as page:
                    self.assertEqual(page.status, 200)
        with patch.object(fixture.subprocess, "run") as reverse:
            fixture.probe_browser(fake_launch)
            setup, remove = [c.args[0] for c in reverse.call_args_list]
            self.assertEqual(setup[3:], ["--no-rebind", remove[-1], remove[-1]])
            self.assertEqual(remove[3], "--remove")
