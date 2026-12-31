"""Offline public iOS product boundaries, privacy and safety submission contract."""
import json
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest


NATIVE = Path(__file__).resolve().parents[2] / "apps/ios/native"
PROJECT = (NATIVE / "project.yml").read_text()


def source(path):
    return (NATIVE / "Sources" / path).read_text()


class IOSStoreReleaseTests(unittest.TestCase):
    def test_public_plist_is_prepared_by_the_actual_build_script(self):
        script = PROJECT.split("<<'PYTHON'\n", 1)[1].split("\n          PYTHON", 1)[0]
        with tempfile.TemporaryDirectory() as temp:
            public = Path(temp) / "output.plist"
            subprocess.run([sys.executable, "-", NATIVE / "Info.plist", public],
                           input=textwrap.dedent(script), text=True, check=True)
            info = plistlib.loads(public.read_bytes())
        internal = plistlib.loads((NATIVE / "Info.plist").read_bytes())
        for prefix in ["Contacts", "Calendars", "CalendarsFullAccess", "LocationWhenInUse"]:
            key = f"NS{prefix}UsageDescription"
            self.assertIn(key, internal)
            self.assertNotIn(key, info)
        self.assertEqual(info["UIBackgroundModes"], ["processing"])
        self.assertEqual(info["BGTaskSchedulerPermittedIdentifiers"], [
            "com.lingxi.code.cron.reconcile", "com.lingxi.code.team-bots.process", "com.lingxi.code.conversation.continued.*"])
        for name in ("Camera", "Microphone", "PhotoLibrary", "SpeechRecognition", "LocalNetwork"):
            self.assertTrue(info[f"NS{name}UsageDescription"])
        for config in ("StoreRelease", "FullRelease"):
            settings = PROJECT.split("        " + config + ":\n", 1)[1].split("SWIFT_ACTIVE_COMPILATION_CONDITIONS:", 1)
            self.assertIn("LingxiPublicInfo.plist", settings[0])
            self.assertNotIn("LINGXI_INTERNAL_FEATURES", settings[1].splitlines()[0])
        self.assertIn("#if canImport(CoreLocation) && LINGXI_INTERNAL_FEATURES", source("Capabilities/LocationImpl.swift"))
        controls = source("Capabilities/DeviceControlImpl.swift")
        internal_only, public_only = controls.split("#if LINGXI_INTERNAL_FEATURES")[-1].split("#else")
        for symbol in ["CNContactStore()", "EKEventStore()"]:
            self.assertIn(symbol, internal_only)
            self.assertNotIn(symbol, public_only)

    def test_release_gate_rejects_stage_or_internal_overrides(self):
        import runpy
        script = "scripts/verify-release-settings.py"
        self.assertIn(script, PROJECT)
        verify = runpy.run_path(str(NATIVE / script))["verify"]
        for config, bundle, flag in [
            ("StoreRelease", "com.lingxi.code", "LINGXI_STORE"),
            ("FullRelease", "com.lingxi.code.full", "LINGXI_FULL"),
        ]:
            settings = dict(CONFIGURATION=config, PRODUCT_BUNDLE_IDENTIFIER=bundle,
                LINGXI_DATASET_BROWSER_ORIGIN="https://lingxios.net", LINGXI_DEEP_LINK_SCHEME="lingxi",
                APS_ENVIRONMENT="production", LINGXI_SOCIAL_LOGIN_ENABLED="NO",
                SWIFT_ACTIVE_COMPILATION_CONDITIONS=flag, DERIVED_FILE_DIR="/generated",
                INFOPLIST_FILE="/generated/LingxiPublicInfo.plist")
            firebase = plistlib.loads((NATIVE / "Resources/Firebase" / bundle / "GoogleService-Info.plist").read_bytes())
            verify(settings, firebase)
            verify({**settings, "LINGXI_SOCIAL_LOGIN_ENABLED": "YES"}, firebase)
            with self.assertRaises(ValueError):
                verify(settings, {**firebase, "PROJECT_ID": "staging"})
            for change in [
                dict(LINGXI_TEAMS_API_ORIGIN="https://stage.invalid"),
                dict(INFOPLIST_FILE="Info.plist"), dict(APS_ENVIRONMENT="development"),
                dict(OTHER_SWIFT_FLAGS="-D LINGXI_INTERNAL_FEATURES"),
                dict(SWIFT_ACTIVE_COMPILATION_CONDITIONS=flag + " DEBUG"),
                dict(PRODUCT_BUNDLE_IDENTIFIER="com.lingxi.code.datasetqa"),
            ]:
                with self.assertRaises(ValueError):
                    verify({**settings, **change}, firebase)

    def test_privacy_per_executable(self):
        before, widget = PROJECT.split("\n  ConversationWidget:\n", 1)
        for target, config in (("App", before), ("Widget", widget)):
            path = f"Privacy/{target}/PrivacyInfo.xcprivacy"
            self.assertEqual(PROJECT.count(path), 1)
            self.assertIn(f"path: {path}\n        buildPhase: resources", config)
            data = plistlib.loads((NATIVE / path).read_bytes())
            self.assertIs(data["NSPrivacyTracking"], False)
            self.assertEqual(data["NSPrivacyTrackingDomains"], [])
            actual = {item["NSPrivacyAccessedAPIType"].removeprefix("NSPrivacyAccessedAPICategory"):
                      item["NSPrivacyAccessedAPITypeReasons"] for item in data["NSPrivacyAccessedAPITypes"]}
            if target == "Widget":
                self.assertEqual(actual, {})
                self.assertEqual(data["NSPrivacyCollectedDataTypes"], [])
                continue
            self.assertEqual(actual, {"DiskSpace": ["E174.1"], "UserDefaults": ["CA92.1"],
                                      "FileTimestamp": ["C617.1", "3B52.1"],
                                      "SystemBootTime": ["8FFB.1", "35F9.1"]})
            self.assertTrue(data["NSPrivacyCollectedDataTypes"])
            reactions = "NSPrivacyCollectedDataTypeProductInteraction"
            self.assertIn(reactions, {item["NSPrivacyCollectedDataType"] for item in data["NSPrivacyCollectedDataTypes"]})
            for item in data["NSPrivacyCollectedDataTypes"]:
                self.assertIs(item["NSPrivacyCollectedDataTypeTracking"], False)
                self.assertIs(item["NSPrivacyCollectedDataTypeLinked"], True)
                purpose = "Analytics" if item["NSPrivacyCollectedDataType"] == reactions else "AppFunctionality"
                self.assertEqual(item["NSPrivacyCollectedDataTypePurposes"], ["NSPrivacyCollectedDataTypePurpose" + purpose])

    def test_apple_and_google_are_paired(self):
        form = source("Account/LingxiAccountSection.swift")
        providers, fallback = form.split("if account.socialLoginEnabled {", 1)[1].split("} else {", 1)
        self.assertIn("SignInWithAppleButton", providers)
        self.assertIn("googleButton", providers)
        self.assertIn("account.resetPassword", fallback)
        self.assertIn("SafetyText.deletion", form)
        auth = source("Account/FirebaseAccount.swift")
        self.assertIn("apple.state == state", auth)
        self.assertIn("rawNonce: nonce", auth)
        self.assertIn("socialLoginEnabled = false", auth)
        self.assertEqual(auth.count("try await self.signInWithProvider(credential)"), 2)
        self.assertEqual(auth.count("createUser("), 1)
        self.assertIn('LINGXI_SOCIAL_LOGIN_ENABLED: "NO"', PROJECT)
        self.assertEqual(PROJECT.count('LINGXI_SOCIAL_LOGIN_ENABLED: "YES"'), 2)

    def test_consent_is_checked_at_dispatch(self):
        engine = source("Conversation/EngineConversationSource.swift").split("private func submitCommand(", 1)[1]
        self.assertLess(engine.index("SafetyConsent.shared.request(route)"), engine.index("try await handle.submit("))
        self.assertIn("route == sharingRoute()", engine)
        self.assertIn(".answerAskUserQuestion, .resumeTurn: needsConsent = true", engine)
        cron = source("Cron/CronFFIBridge.swift").split("private func makeHandle(", 1)[1]
        self.assertLess(cron.index("SafetyConsent.shared.permits(route)"), cron.index("NativeEngineFactory.prepare"))
        self.assertNotIn("SafetyConsent.shared.request", cron)
        self.assertIn("SafetyConsent.shared.revoke()", source("Settings/SimplePages.swift"))
        team = source("Teams/TeamMessagingModel.swift")
        self.assertIn("try await authorizeBots(draftIntent)", team)
        self.assertIn("try validateQueuedConsent(intent)", team)
        self.assertIn("authorized.approvedAutoReplyBotIds = policy.targets.sorted()", team)
        self.assertIn("digest == route.digest", team)
        self.assertIn('payload["approvedAutoReplyBotIds"] = approvedAutoReplyBotIds', source("Teams/TeamMessageProjection.swift"))
        self.assertIn("permitsQueued(digest: digest, epoch: intent.sharingEpoch)", team)
        self.assertEqual(team.count("let permanent = TeamsErrors.isSafetyRefusal(code)"), 3)
        self.assertIn("epoch == outboxEpoch", source("Safety/SafetyConsent.swift"))
        self.assertIn("SafetyConsent.shared.termsAccepted", team)
        self.assertIn("SafetyConsent.shared.request(route)", source("Remote/RemoteFilesView.swift"))

    def test_bot_and_call_consent_preserve_revocation(self):
        team = source("Teams/TeamMessagingModel.swift")
        for method, action in [("setConversationAutoReply", "setConversationAutoReply"),
                               ("retryReplyVoice", "retryReplyVoice")]:
            code = team.split("func " + method + "(", 1)[1].split("try await execute(\"" + action + "\"", 1)[0]
            self.assertIn("SafetyConsent.shared.request(route)", code)
        room = source("Teams/TeamRoomCall.swift").split("private func choose(", 1)[1]
        denial, approval = room.split("SafetyConsent.shared.request(route)")
        self.assertIn('"allow": false', denial)
        self.assertIn('"allow": true', approval)
        self.assertIn("current.consent?.version == grant.version", approval)

    def test_team_schedules_and_approval_require_current_consent(self):
        team = source("Teams/TeamMessagingModel.swift")
        hosted = source("Teams/HostedServicesModel.swift")
        schedule = team.split("func changeChatSchedule(", 1)[1].split("private func chatSchedulePayload", 1)[0]
        self.assertIn("if action == .update || action == .resume {", schedule)
        self.assertIn("bots: [schedule.sharedBotId]", schedule)
        self.assertIn("scheduled: true", schedule)
        self.assertLess(schedule.index("SafetyConsent.shared.request(route)"), schedule.index("changes.filter"))
        self.assertIn("sharing: sharing", schedule)
        for code in (team.split("func decideWait(", 1)[1].split("func listOperations(", 1)[0],
                     hosted.split("func decide(approve:", 1)[1].split("func cancel(", 1)[0]):
            self.assertLess(code.index("if approve {"), code.index("SafetyConsent.shared.request(route)"))
            self.assertIn("bots: [task.sharedBotId]", code)
            self.assertIn("sharing: sharing", code)
            self.assertIn('approve ? "approve" : "deny"', code)
        post = team.split("private func post(action:", 1)[1]
        self.assertIn("!SafetyConsent.shared.permits(sharing)", post)
        self.assertIn("getIDToken(forcingRefresh: true)\n            try checkRequest(beforeSending: true)", post)
        call = hosted.split("private func call<T: Decodable>", 1)[1]
        self.assertLess(call.index("getIDToken()"), call.index("!SafetyConsent.shared.permits(sharing)"))
        self.assertLess(call.index("!SafetyConsent.shared.permits(sharing)"), call.index("http.data(for: request)"))

    def test_allow_permission_requires_consent_but_deny_stays_available(self):
        local = source("Conversation/EngineConversationSource.swift")
        self.assertIn(".approvePermission(_, let response): needsConsent = response != .deny", local)
        self.assertIn("resolve(requestId, command: .denyPermission", local)
        remote = source("Remote/RemoteConversationSource.swift")
        gate, calls = remote.split("private func canSharePermission(", 1)[1].split("private func respondPermission(", 1)
        self.assertLess(gate.index("guard allow else { return true }"), gate.index("SafetyConsent.shared.request(route)"))
        self.assertIn("SafetyConsent.shared.permits(route)", gate)
        self.assertIn("approvalScope: isApprovalCapability ? sessionID : nil", gate)
        capability, normal = calls.split("if let remotePermissionResponder {\n            Task", 1)
        self.assertLess(capability.index("await canSharePermission("), capability.index("admitted.respondPermission("))
        self.assertIn("approvalAdmission.finish(delivered: false)", capability)
        self.assertLess(normal.index("await self.canSharePermission("), normal.index("client.respondPermission("))

    def test_audio_consent_is_checked_before_cloud_send(self):
        provider = source("Voice/IOSAudioProviderService.swift")
        self.assertEqual(provider.count("route = try await authorizeAudio("), 2)
        response = provider.split("private func response(", 1)[1]
        self.assertLess(response.index("route.sharing != nil"), response.index("try await send()"))
        self.assertLess(response.index("try checkRoute(route, checkQuota: true)"), response.index("try await send()"))
        self.assertIn("grant.revocation == SafetyConsent.shared.revocation", provider)
        self.assertIn("grant.providerRevision == ProviderRepository.shared.syncRevision", provider)
        realtime = source("Voice/IOSRealtimeAudioService.swift")
        self.assertLess(realtime.index("checkRoute(pinned.route)"), realtime.index("startIosRealtimeAudio("))
        frames = realtime.split("for try await pcm in input", 1)[1]
        self.assertLess(frames.index("ensureCurrentRoute()"), frames.index("sendAudio(pcm:"))

    def test_reporting_controls_and_languages(self):
        for path, key in [("Conversation/MessageBubble.swift", "kind: .ai"),
                          ("Teams/TeamMessageViews.swift", "kind: .message"),
                          ("Friends/FriendChatView.swift", "kind: .user"),
                          ("Teams/TeamBotViews.swift", "kind: .bot"),
                          ("LocalAppMarket/BotMarketHandoff.swift", "kind: .bot")]:
            self.assertIn(key, source(path))
        page = source("Safety/SafetyReportView.swift")
        self.assertIn("completionHandler(nil)", page)
        self.assertIn("includeReference = false", page)
        self.assertIn("getIDToken()", page)
        catalog = json.loads((NATIVE / "Resources/Safety.xcstrings").read_text())
        for key, entry in catalog["strings"].items():
            self.assertEqual(set(entry["localizations"]), {"zh-Hans", "zh-Hant", "en", "ja", "ko"}, key)
            for value in entry["localizations"].values():
                self.assertTrue(value["stringUnit"]["value"].strip(), key)

    @unittest.skipUnless(sys.platform == "darwin" and shutil.which("swiftc"), "requires the Apple SDK")
    def test_executable_route_and_report_contract(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "policy"
            subprocess.run(["swiftc", "-module-cache-path", str(Path(tmp) / "modules"),
                            NATIVE / "Sources/Safety/SafetyPolicy.swift", NATIVE / "Sources/Teams/TeamsErrors.swift",
                            NATIVE / "scripts/tests/StoreSafetyCheck.swift", "-o", binary], check=True)
            subprocess.run([binary], check=True)


if __name__ == "__main__":
    unittest.main()
