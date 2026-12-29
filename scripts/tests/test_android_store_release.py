"""No network, Gradle inputs, signing keys or Firebase accounts required."""
from copy import deepcopy
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import unittest
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
SPEC = spec_from_file_location("android_guard", ROOT / "scripts/mobile-linux/verify_android_store.py")
guard = module_from_spec(SPEC)
SPEC.loader.exec_module(guard)
APP = ROOT / "apps/android/native/app"
ANDROID = guard.ANDROID


class AndroidReleaseTest(unittest.TestCase):
    def setUp(self):
        self.android = {"client_type": 1, "client_id": "test.apps.googleusercontent.com",
                        "android_info": {"package_name": guard.PLAY, "certificate_hash": "ab"*20}}
        self.google = {"project_info": {"project_id": "lingxi-5e4b2"},
                       "client": [{"client_info": {"android_client_info": {"package_name": guard.PLAY}},
                                   "oauth_client": [self.android, {"client_type": 3, "client_id": "web.apps.googleusercontent.com"}]}]}
        self.links = [{"relation": ["delegate_permission/common.handle_all_urls"],
                       "target": {"namespace": "android_app", "package_name": guard.PLAY,
                                  "sha256_cert_fingerprints": [":".join(["EF"]*32)]}}]
        self.manifest = ET.fromstring("""<manifest xmlns:android="http://schemas.android.com/apk/res/android"
            package="com.lingxi.code"><uses-sdk android:targetSdkVersion="36"/>
            <application android:allowBackup="false"/></manifest>""")

    def identity(self):
        guard.validate_identity(self.google, self.links, guard.PLAY, "AB"*20, "ef"*32)

    def test_distribution_certificate_must_match_both_protocols(self):
        self.identity()
        for target, key, value in (
                (self.android["android_info"], "certificate_hash", "de"*20),
                (self.android["android_info"], "package_name", guard.DIRECT),
                (self.android, "client_type", 3),
                (self.google["project_info"], "project_id", "stage"),
                (self.links[0]["target"], "package_name", guard.DIRECT),
                (self.links[0]["target"], "sha256_cert_fingerprints", [":".join(["AB"]*32)]),
                (self.links[0], "relation", [])):
            with self.subTest(key=key):
                old = target[key]
                target[key] = value
                with self.assertRaises(ValueError):
                    self.identity()
                target[key] = old

    def test_web_client_and_qualified_app_required(self):
        self.google["client"][0]["oauth_client"] = [self.android]
        with self.assertRaisesRegex(ValueError, "web client"):
            self.identity()
        self.google["client"] *= 2
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            self.identity()

    def test_reject_transitive_and_sdk_specific_permissions(self):
        guard.validate_manifest(self.manifest, guard.PLAY)
        for item in guard.DENIED:
            for tag in ("uses-permission", "uses-permission-sdk-23"):
                with self.subTest(tag=tag, item=item):
                    root = deepcopy(self.manifest)
                    ET.SubElement(root, tag, {ANDROID + "name": "android.permission." + item})
                    with self.assertRaisesRegex(ValueError, "permission"):
                        guard.validate_manifest(root, guard.PLAY)

    def test_play_and_direct_service_isolation(self):
        for name, extra in (("io.livekit.android.room.track.screencapture.ScreenCaptureService", {}),
                            (".computeruse.OtherService", {}),
                            ("vendor.example.Unknown", {ANDROID+"foregroundServiceType": "microphone|mediaProjection"}),
                            ("vendor.example.Unknown", {ANDROID+"permission": "android.permission.BIND_ACCESSIBILITY_SERVICE"})):
            with self.subTest(name=name):
                root = deepcopy(self.manifest)
                ET.SubElement(root.find("application"), "service", {ANDROID + "name": name, **extra})
                with self.assertRaisesRegex(ValueError, "service"):
                    guard.validate_manifest(root, guard.PLAY)
                root.set("package", guard.DIRECT)
                guard.validate_manifest(root, guard.DIRECT)

    def test_reject_backup_qa_debug_local_service_and_old_target(self):
        for tag, key, value in (("application", "testOnly", "true"), ("application", "debuggable", "true"),
                                ("application", "allowBackup", "true"), ("uses-sdk", "targetSdkVersion", "35")):
            root = deepcopy(self.manifest)
            root.find(tag).set(ANDROID + key, value)
            with self.assertRaises(ValueError):
                guard.validate_manifest(root, guard.PLAY)
        with self.assertRaises(ValueError):
            guard.validate_manifest(self.manifest, guard.PLAY + ".datasetqa.release")
        ET.SubElement(self.manifest.find("application"), "service", {ANDROID+"name": ".apps.LocalAppProcessService"})
        with self.assertRaises(ValueError):
            guard.validate_manifest(self.manifest, guard.PLAY)

    def test_release_packaging_cannot_skip_gates(self):
        gradle = (APP / "build.gradle.kts").read_text()
        for required in ("targetSdk = 36", "SingleArtifact.MERGED_MANIFEST", "dependsOn(verifyIdentity, verifyManifest)",
                         "lingxiPlaySigningCertificate", "code > previousCode", "Dataset QA is APK-only",
                         "if (!datasetQaRelease) getByName", "if (datasetQaRelease) signingConfig"):
            self.assertIn(required, gradle)
        main = ET.parse(APP / "src/main/AndroidManifest.xml").getroot()
        for node in main.findall("uses-permission"):
            self.assertNotIn(node.get(ANDROID+"name").split(".")[-1], guard.DENIED)
        self.assertEqual(main.find("application").get(ANDROID+"allowBackup"), "false")

    def test_recheck_before_answer_workflow_and_remote_file_dispatch(self):
        source = APP / "src/main/java/com/lingxi/code"
        chat = (source / "conversation/ChatViewModel.kt").read_text()
        answer = chat.split("fun answerQuestion(", 1)[1].split("fun cancelQuestion(", 1)[0]
        self.assertLess(answer.index("!admitSharing()"), answer.index("submitClientCommand("))
        self.assertLess(answer.index("submitClientCommand("), answer.index("pendingQuestions.filterNot"))
        workflow = chat.split("fun resumeWorkflow(", 1)[1].split("fun refreshExecutionStatus(", 1)[0]
        self.assertLess(workflow.index("!admitSharing()"), workflow.index("WorkflowResumeUiState.Resuming"))
        for name in ("EngineConversationSource", "SideChatSource", "RemoteConversationSource"):
            self.assertIn("requiresAiSharing(command)", (source / f"conversation/{name}.kt").read_text())
        self.assertIn("if (admitSharing()) port.sendPromptWithFiles", (source / "remote/RemoteFilesPanel.kt").read_text())
        audio = (source / "voice/audio/AndroidProviderAudioBridge.kt").read_text()
        self.assertIn("checkSharing(); session.sendAudio(pcm)", audio)
        self.assertIn("checkSharing(); session.commitInput()", audio)
        self.assertIn("SharingConsent.admit(prompt = false", (source / "cron/HeadlessEngineFactory.kt").read_text())

    def test_team_queue_pins_consent_and_strips_local_metadata_before_delivery(self):
        source = APP / "src/main/java/com/lingxi/code/teams"
        model = (source / "TeamMessagingModel.kt").read_text()
        self.assertEqual(model.count("val permanent = permanentSafetyFailure(code) ||"), 3)
        self.assertIn('outboxPayload(command).put("approvedAutoReplyBotIds", JSONArray(automatic))', model)
        self.assertIn("if (!explicit && automatic.isNotEmpty())", model)
        self.assertIn("if (aiGrant != null)", model)
        self.assertIn("validQueuedGrant(grant, SharingConsent.grantId(target))", model)
        self.assertLess(model.index("body.remove(LOCAL_AI_GRANT)"), model.index("TeamHttp.request(",
                        model.index("private suspend fun call(")))
        for code in ("AI_CONSENT_REQUIRED", "CONTENT_BLOCKED"):
            self.assertIn(f'code == "{code}"', (source / "TeamsUi.kt").read_text())
            self.assertIn(f'code == "{code}"', model)

    def test_native_reporting_and_no_implicit_transcript(self):
        source = APP / "src/main/java/com/lingxi/code"
        for name, kind in (("conversation/MessageBubble", "AI"), ("friends/FriendChatScreen", "USER"),
                           ("teams/TeamConversationScreen", "MESSAGE"), ("teams/TeamBotComponents", "BOT"),
                           ("apps/BotMarketHandoff", "BOT")):
            self.assertIn("ReportKind." + kind, (source / (name + ".kt")).read_text())
        report = (source / "safety/SafetyReport.kt").read_text()
        self.assertIn('mutableStateOf("")', report)
        self.assertIn("includeReference by remember { mutableStateOf(false) }", report)
        self.assertNotIn("message.text", report)
        token = report.index("AccountTokens.token(auth, it)")
        self.assertNotIn("getIdToken(", report)
        self.assertLess(report.index("TeamHttp.requireProductionReports()"), token)
        self.assertLess(report.index("check(user?.uid == owner)"), token)
        self.assertLess(report.index("check(auth.currentUser?.uid == owner)", token),
                        report.index("TeamHttp.sendSafetyReport(token, payload)"))
        self.assertIn('result.getString("reportId") == id', report)
        http = (source / "teams/TeamHttp.kt").read_text()
        safety = http.split("suspend fun sendSafetyReport", 1)[1]
        self.assertLess(safety.index("requireProductionReports()"), safety.index("dispatch("))
        self.assertIn('dispatch("https://lingxios.net/v1/safety/reports"', http)
        self.assertIn("instanceFollowRedirects = false", http)
        self.assertIn('if (token != null) socket.setRequestProperty("Authorization"', http)


if __name__ == "__main__":
    unittest.main()
