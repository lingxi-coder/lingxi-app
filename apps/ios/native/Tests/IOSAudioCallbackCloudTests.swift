import XCTest
@testable import LingxiCode

@MainActor
final class IOSAudioCallbackCloudTests: XCTestCase {
    func testUICloudRecognitionPinsCapturedOwnerEvenAfterAnotherSelection() async throws {
        for (source, navigate) in [(AudioSource.provider, false), (.provider, true), (.automatic, false), (.automatic, true)] {
            let host = CallbackCloudHost()
            let fixture = try makeFixture(host: host, followsSession: true)
            let first = CallbackTestEngine()
            let second = CallbackTestEngine()
            let attachmentA = try XCTUnwrap(IOSMediaAttachmentIdentity(hostID: UUID().uuidString.lowercased(), generation: 1))
            let attachmentB = try XCTUnwrap(IOSMediaAttachmentIdentity(hostID: UUID().uuidString.lowercased(), generation: 1))
            let ownerA = IOSAudioOwner.attached(attachment: attachmentA, logicalOwner: .session(sessionID: "session-a"))
            fixture.provider.claimSessionContext(ownerID: "a")
            XCTAssertTrue(fixture.provider.attach(engine: first, ownerID: "a", engineAttachmentIdentity: attachmentA))
            XCTAssertTrue(fixture.provider.setSessionContext(sessionID: "session-a", profileID: "openai:work", accountScope: "account-a",
                ownerID: "a", engineAttachmentIdentity: attachmentA, engine: first))
            var pinnedFirst = false
            fixture.provider.installSessionHostBuilderForTesting { engine in pinnedFirst = engine === first; return host }
            if navigate {
                fixture.provider.releaseSessionContextSelection(ownerID: "a")
                fixture.provider.claimSessionContext(ownerID: "b")
                XCTAssertTrue(fixture.provider.attach(engine: second, ownerID: "b", engineAttachmentIdentity: attachmentB))
                XCTAssertTrue(fixture.provider.setSessionContext(sessionID: "session-b", profileID: "other", accountScope: "account-b",
                    ownerID: "b", engineAttachmentIdentity: attachmentB, engine: second))
            }
            let configuration = AudioConfigurationV4(recognition: .init(source: source), speech: .init(source: .system))
            let text = try await fixture.service.transcribeFromUI(language: "en-US", automaticEndpointAfterSilence: nil,
                configurationSnapshot: .init(configuration: configuration, revision: 1), audioOwner: ownerA)
            XCTAssertEqual(text, "recognized")
            XCTAssertTrue(pinnedFirst)
            XCTAssertEqual(fixture.recorder.startedFormat, "wav")
            let session = try XCTUnwrap(host.lastTranscriptionRequest?["session"] as? [String: Any])
            XCTAssertEqual(session["sessionId"] as? String, "session-a")
            XCTAssertEqual(session["accountScope"] as? String, "account-a")
        }
    }

    private func attachedProvider(_ host: CallbackCloudHost, engine: CallbackTestEngine) throws
        -> (IOSAudioProviderService, IOSAudioOwner, IOSMediaAttachmentIdentity) {
        let provider = host.makeProvider()
        let attachment = try XCTUnwrap(IOSMediaAttachmentIdentity(hostID: UUID().uuidString.lowercased(), generation: 1))
        let owner = IOSAudioOwner.attached(attachment: attachment, logicalOwner: .session(sessionID: "session-a"))
        provider.claimSessionContext(ownerID: "engine")
        XCTAssertTrue(provider.attach(engine: engine, ownerID: "engine", engineAttachmentIdentity: attachment))
        XCTAssertTrue(provider.setSessionContext(sessionID: "session-a", profileID: "openai:work", accountScope: "unbound",
            ownerID: "engine", engineAttachmentIdentity: attachment, engine: engine))
        provider.installSessionHostBuilderForTesting { _ in host }
        return (provider, owner, attachment)
    }

    private var followedSpeech: AudioConfigurationSnapshot {
        .init(configuration: AudioConfigurationV4(recognition: .init(source: .system),
             speech: .init(source: .provider, cloud: AudioCloudBinding())), revision: 1)
    }

    func testRealtimeReadyPinsOnceAndRefreshesSelectedAccountQuota() async throws {
        let engine = CallbackTestEngine()
        defer { withExtendedLifetime(engine) {} }
        let host = CallbackCloudHost()
        let (provider, owner, attachment) = try attachedProvider(host, engine: engine)
        let request = #"{"cloud":{"binding":"follow_session"},"session":{"sessionId":"session-a","profileId":"openai:work","accountScope":"unbound"}}"#
        let ready = ["type": "session_ready", "requestedProfileId": "openai:work",
                     "profileId": "account.a", "accountScope": "scope-a"]
        await provider.refresh(snapshot: followedSpeech)
        XCTAssertNil(provider.capabilities[.speech]?.accountIssue)
        host.exhausted = true
        provider.bindSelectedAccount(ready, owner: owner, requestJSON: request.replacingOccurrences(of: "follow_session", with: "explicit_profile"))
        provider.bindSelectedAccount(ready, owner: owner, requestJSON: request.replacingOccurrences(of: "session-a", with: "other"))
        provider.bindSelectedAccount(ready.merging(["requestedProfileId": "other"]) { _, rhs in rhs }, owner: owner, requestJSON: request)
        XCTAssertEqual(provider.sessionContext?.accountScope, "unbound")
        provider.bindSelectedAccount(ready, owner: owner, requestJSON: request)
        provider.bindSelectedAccount(ready, owner: owner, requestJSON: request)
        provider.bindSelectedAccount(ready.merging(["accountScope": "late"]) { _, rhs in rhs }, owner: owner, requestJSON: request)
        XCTAssertEqual(provider.sessionContext?.profileId, "account.a")
        XCTAssertEqual(provider.sessionContext?.accountScope, "scope-a")
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while provider.capabilities[.speech] == nil || host.previewScopes.filter({ $0 == "scope-a" }).count < 3,
              ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(provider.capabilities[.speech]?.accountIssue, .quota)
        XCTAssertEqual(host.previewScopes.filter { $0 == "scope-a" }.count, 3)
        host.exhausted = false
        let next = try await provider.pin(kind: .speech, snapshot: followedSpeech, owner: owner)
        XCTAssertEqual(next.profileID, "account.a")
        XCTAssertEqual(host.previewScopes.last, "scope-a")
        XCTAssertTrue(provider.removeConfirmedSessionRoute(attachment: attachment))
        provider.bindSelectedAccount(ready, owner: owner, requestJSON: request)
        XCTAssertNil(provider.sessionContext(for: owner))
    }

    func testSegmentedSpeechFollowsFirstSelectionAndStopsAtAttachmentChange() async throws {
        for revoke in [false, true] {
            let engine = CallbackTestEngine()
            defer { withExtendedLifetime(engine) {} }
            let host = CallbackCloudHost()
            host.synthesisResponse = #"{"pcmBase64":"AAA=","sampleRateHz":16000,"usageContext":{"profileId":"account.a","accountScope":"scope-a"}}"#
            let (provider, owner, attachment) = try attachedProvider(host, engine: engine)
            let pinned = try await provider.pin(kind: .speech, snapshot: followedSpeech, owner: owner)
            let playback = CallbackPlaybackDriver()
            if revoke {
                playback.onPlay = { _ = provider.removeConfirmedSessionRoute(attachment: attachment) }
            }
            var terminations = 0
            let stream = IOSCloudSpeechStream(cloud: pinned, provider: provider, maximumBytes: 1024, playback: playback) {
                terminations += 1
            }
            stream.enqueue("first")
            stream.enqueue("second")
            do {
                _ = try await stream.finish()
                XCTAssertFalse(revoke)
            } catch is CancellationError { XCTAssertTrue(revoke) }
            XCTAssertEqual(terminations, 1)
            XCTAssertEqual(host.synthesisScopes, revoke ? ["unbound"] : ["unbound", "scope-a"])
            XCTAssertEqual(Set(host.operationIDs).count, revoke ? 1 : 2)
            if !revoke {
                XCTAssertEqual(provider.sessionContext(for: owner)?.accountScope, "scope-a")
                let fields = try XCTUnwrap(host.lastSynthesisRequest?["session"] as? [String: Any])
                XCTAssertEqual(fields["profileId"] as? String, "account.a")
            }
        }
    }

    func testRevokedSpeechOwnerCannotPlayInFlightResponse() async throws {
        let engine = CallbackTestEngine()
        defer { withExtendedLifetime(engine) {} }
        let host = CallbackCloudHost()
        let (provider, owner, attachment) = try attachedProvider(host, engine: engine)
        let pinned = try await provider.pin(kind: .speech, snapshot: followedSpeech, owner: owner)
        let playback = CallbackPlaybackDriver()
        let stream = IOSCloudSpeechStream(cloud: pinned, provider: provider, maximumBytes: 1024, playback: playback) {}
        host.onSynthesize = { _ = provider.removeConfirmedSessionRoute(attachment: attachment) }
        stream.enqueue("first")
        stream.enqueue("second")
        let outcome = try await stream.finish()
        XCTAssertEqual(outcome, .interrupted)
        XCTAssertTrue(playback.playedBytes.isEmpty)
        XCTAssertEqual(host.synthesisTexts, ["first"])
    }

    func testExplicitSpeechPreservesAccountGenerationAndOwnerWithoutBindingSession() throws {
        let engine = CallbackTestEngine()
        let host = CallbackCloudHost()
        let (provider, owner, _) = try attachedProvider(host, engine: engine)
        let request = #"{"cloud":{"binding":"explicit_profile","profileId":"account.b"},"expectedAccountScope":"scope-b"}"#
        let pinned = IOSAudioProviderService.PinnedOperation(id: "root", host: host, requestJSON: request,
            profileID: "account.b", modelID: "voice", maxDurationSeconds: 20, owner: owner)
        let (next, followsSession) = try provider.speechSegment(pinned, previous: nil, first: false)
        XCTAssertFalse(followsSession)
        XCTAssertEqual(next.owner, owner)
        XCTAssertEqual(next.maxDurationSeconds, 20)
        XCTAssertNotEqual(next.id, pinned.id)
        let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(next.requestJSON.utf8)) as? [String: Any])
        XCTAssertEqual(fields["expectedAccountScope"] as? String, "scope-b")
        XCTAssertNil(fields["session"])
        XCTAssertEqual(provider.sessionContext(for: owner)?.accountScope, "unbound")
    }

    func testPCMValidationRejectsBadInputAndWaveAddsOnlyOneHeader() throws {
        let payload = Data(repeating: 0, count: 1_048_576)
        try IOSPcmPlayback.validatePCM(pcm: payload, sampleRateHz: 24_000, maximumBytes: UInt64(payload.count))
        let wave = try IOSPcmPlayback.wave(pcm: payload, sampleRateHz: 24_000, maximumBytes: UInt64(payload.count))
        XCTAssertEqual(wave.count, payload.count + 44)
        XCTAssertEqual(wave.dropFirst(44), payload)
        for (bytes, rate, limit) in [(0, 24000, 4), (3, 24000, 4), (4, 12345, 4), (4, 24000, 2)] {
            XCTAssertThrowsError(try IOSPcmPlayback.validatePCM(pcm: Data(count: bytes), sampleRateHz: UInt32(rate), maximumBytes: UInt64(limit)))
        }
    }

    func testServiceQuotaPrecedesDirectoryConfirmationAndRecoveryForSameAccount() throws {
        let accounts = ["A", "B"].map {
            ProviderAccount(accountId: $0, providerId: "openai", displayName: $0, authKind: "api_key",
                executionBindingId: "openai", enabled: true, userPriority: 0, configRevision: 1, identityGeneration: 1,
                credentialRef: .init(storeScope: "home"))
        }
        func health(_ id: String, _ status: String, _ revision: UInt64, until: UInt64? = nil) -> ProviderAccountHealth {
            ProviderAccountHealth(accountId: id, identityGeneration: 1, status: status,
                reason: nil, cooldownUntilMs: until, healthRevision: revision)
        }
        let stale = health("A", "ready", 4)
        var rows = [stale]
        let provider = IOSAudioProviderService(accounts: {
            ProviderAccountSnapshot(storeScope: "home", configRevision: 1, accounts: accounts, health: rows)
        })
        let bindings = [AudioCloudBinding(binding: "explicit_profile", profileId: "account.A")]
        let alert = try XCTUnwrap(provider.quotaNotice(bindings: bindings, owner: nil, knownOnly: false))
        func current() -> Bool { provider.isCurrent(alert, bindings: bindings, owner: nil) }
        XCTAssertTrue(current())
        rows = [health("B", "quota_exhausted", 20)]
        XCTAssertTrue(current())
        rows.append(stale)
        XCTAssertTrue(current())
        rows.append(health("A", "quota_exhausted", 5))
        XCTAssertTrue(current())
        rows = [stale]
        XCTAssertTrue(current())
        rows = [health("A", "ready", 6)]
        XCTAssertFalse(current())
        rows = [health("A", "quota_exhausted", 7)]
        XCTAssertFalse(current())
        rows = []
        let second = try XCTUnwrap(provider.quotaNotice(bindings: bindings, owner: nil, knownOnly: false))
        rows = [health("A", "quota_exhausted", 8)]
        XCTAssertTrue(provider.isCurrent(second, bindings: bindings, owner: nil))
        rows = [health("A", "quota_exhausted", 8, until: 1)]
        XCTAssertFalse(provider.isCurrent(second, bindings: bindings, owner: nil))
    }

    func testFirstSelectionRejectsRotatedDisabledAndForeignCredentials() throws {
        let engine = CallbackTestEngine()
        defer { withExtendedLifetime(engine) {} }
        let attachment = try XCTUnwrap(IOSMediaAttachmentIdentity(hostID: UUID().uuidString.lowercased(), generation: 1))
        let owner = IOSAudioOwner.attached(attachment: attachment, logicalOwner: .session(sessionID: "session-a"))
        let request = #"{"cloud":{"binding":"follow_session"},"session":{"sessionId":"session-a","profileId":"openai","accountScope":"unbound"}}"#
        let scope = #"{"store_scope":"home","account_id":"A","identity_generation":1}"#
        for (store, enabled, generation) in [("home", true, 2), ("home", false, 1), ("other", true, 1), ("home", true, 1)] {
            let row = ProviderAccount(accountId: "A", providerId: "openai", displayName: "A", authKind: "api_key",
                executionBindingId: "openai", enabled: enabled, userPriority: 0, configRevision: 1, identityGeneration: UInt64(generation),
                credentialRef: .init(storeScope: store))
            let service = IOSAudioProviderService(accounts: {
                .init(storeScope: store, configRevision: 1, accounts: [row], health: [])
            })
            service.claimSessionContext(ownerID: "engine")
            XCTAssertTrue(service.attach(engine: engine, ownerID: "engine", engineAttachmentIdentity: attachment))
            XCTAssertTrue(service.setSessionContext(sessionID: "session-a", profileID: "openai", accountScope: "unbound",
                ownerID: "engine", engineAttachmentIdentity: attachment, engine: engine))
            let ready = ["type": "session_ready", "profileId": "account.A", "accountScope": scope]
            let selected = service.bindSelectedAccount(ready, owner: owner, requestJSON: request)
            let valid = enabled && generation == 1 && store == "home"
            XCTAssertEqual(selected != nil, valid)
            XCTAssertEqual(service.sessionContext(for: owner)?.accountScope, valid ? scope : "unbound")
            XCTAssertFalse(service.acceptsScope(scope, profile: "account.B"))
            if !valid {
                XCTAssertNil(service.bindSelectedAccount(["usageContext": ready], owner: owner, requestJSON: request))
            }
        }
    }

    func testKnownQuotaAndCredentialRotationOnlyAffectTheChosenVoiceAccount() async throws {
        let engine = CallbackTestEngine()
        defer { withExtendedLifetime(engine) {} }
        func account(_ id: String, _ version: UInt64 = 1) -> ProviderAccount {
            ProviderAccount(accountId: id, providerId: "openai", displayName: "Studio \(id)", authKind: "api_key",
                executionBindingId: "openai", enabled: true, userPriority: 0, configRevision: 1, identityGeneration: version,
                credentialRef: .init(storeScope: "home"))
        }
        func depleted(_ id: String, until: UInt64? = nil) -> ProviderAccountHealth {
            ProviderAccountHealth(accountId: id, identityGeneration: 1, status: "quota_exhausted",
                reason: nil, cooldownUntilMs: until, healthRevision: 1)
        }
        var directory = ProviderAccountSnapshot(storeScope: "home", configRevision: 1,
            accounts: [account("A"), account("B")], health: [depleted("A")])
        let host = CallbackCloudHost()
        let provider = host.makeProvider(accounts: { directory })
        let attachment = try XCTUnwrap(IOSMediaAttachmentIdentity(hostID: UUID().uuidString.lowercased(), generation: 1))
        let owner = IOSAudioOwner.attached(attachment: attachment, logicalOwner: .session(sessionID: "session-a"))
        provider.claimSessionContext(ownerID: "source")
        XCTAssertTrue(provider.attach(engine: engine, ownerID: "source", engineAttachmentIdentity: attachment))
        provider.installSessionHostBuilderForTesting { _ in host }
        let scope = #"{"store_scope":"home","account_id":"A","identity_generation":1}"#
        XCTAssertTrue(provider.setSessionContext(sessionID: "session-a", profileID: "openai:work",
            accountScope: scope, ownerID: "source", engineAttachmentIdentity: attachment, engine: engine))
        let pinnedB = AudioCloudBinding(binding: "explicit_profile", profileId: "account.B")
        let knownA = try XCTUnwrap(provider.account(for: AudioCloudBinding(), owner: owner))
        let knownB = try XCTUnwrap(provider.account(for: pinnedB, owner: owner))
        let follows = AudioCloudBinding()
        let alert = try XCTUnwrap(provider.quotaNotice(bindings: [follows], owner: owner, knownOnly: true))
        XCTAssertTrue(provider.isCurrent(alert, bindings: [follows], owner: owner))
        XCTAssertFalse(provider.isCurrent(alert, bindings: [pinnedB], owner: owner))
        XCTAssertNil(provider.quotaNotice(bindings: [pinnedB, follows], owner: owner, knownOnly: false))
        XCTAssertNil(provider.quotaNotice(bindings: [pinnedB], owner: owner, knownOnly: true))
        XCTAssertEqual(alert.name, "Studio A")
        XCTAssertEqual(knownA.name, "Studio A")
        XCTAssertTrue(provider.exhausted(knownA.key))
        XCTAssertFalse(provider.exhausted(knownB.key))
        do {
            _ = try await provider.pin(kind: .speech, snapshot: followedSpeech, owner: owner)
            XCTFail("Exhausted A must be rejected before contacting the provider")
        } catch AudioServiceFailure.nativeFailure(let message) {
            XCTAssertEqual(message, AudioAccountIssue.quota.message)
        }
        XCTAssertTrue(host.previewScopes.isEmpty)
        directory = .init(storeScope: "home", configRevision: 2, accounts: [account("A"), account("B")],
            health: [depleted("A", until: 1), depleted("B")])
        XCTAssertFalse(provider.exhausted(knownA.key))
        XCTAssertTrue(provider.exhausted(knownB.key))
        XCTAssertFalse(provider.isCurrent(alert, bindings: [follows], owner: owner))
        XCTAssertEqual(provider.quotaNotice(bindings: [pinnedB], owner: owner, knownOnly: true)?.name, "Studio B")
        let admitted = try await provider.pin(kind: .speech, snapshot: followedSpeech, owner: owner)
        directory = .init(storeScope: "home", configRevision: 3, accounts: [account("A", 2), account("B")],
            health: [depleted("A")])
        XCTAssertNil(provider.account(for: AudioCloudBinding(), owner: owner))
        do {
            _ = try await provider.synthesize(admitted, text: "stale", maximumBytes: 1024)
            XCTFail("A new credential must invalidate the old call")
        } catch is CancellationError {}
        XCTAssertTrue(host.synthesisTexts.isEmpty)
    }

    func testFollowedVoiceRechecksRouteBeforeDispatchAndAfterSuccessOrFailure() async throws {
        enum Change: CaseIterable { case same, before, during, revoked, rotate, switchBack, reattach, differentReply, preview, configuration }
        for kind in [AudioProviderKind.recognition, .speech] {
            for change in Change.allCases {
                for quota in [false, true] {
                    let engine = CallbackTestEngine()
                    defer { withExtendedLifetime(engine) {} }
                    let host = CallbackCloudHost()
                    let (provider, owner, attachment) = try attachedProvider(host, engine: engine)
                    func select(_ scope: String) {
                        XCTAssertTrue(provider.setSessionContext(sessionID: "session-a", profileID: "openai:work",
                            accountScope: scope, ownerID: "engine", engineAttachmentIdentity: attachment, engine: engine))
                    }
                    select("account-a")
                    let snapshot = AudioConfigurationSnapshot(configuration: AudioConfigurationV4(
                        recognition: .init(source: .provider), speech: .init(source: .provider)), revision: 1)
                    let changeDuringCall = {
                        switch change {
                        case .during: select("account-b")
                        case .rotate: select("account-a.v2")
                        case .switchBack: select("account-b"); select("account-a")
                        case .revoked: _ = provider.removeConfirmedSessionRoute(attachment: attachment)
                        case .reattach:
                            _ = provider.removeConfirmedSessionRoute(attachment: attachment)
                            XCTAssertTrue(provider.attach(engine: engine, ownerID: "engine", engineAttachmentIdentity: attachment))
                            select("account-a")
                        default: break
                        }
                    }
                    if change == .preview {
                        host.onCapabilities = { select("account-b") }
                        host.exhausted = quota
                    }
                    let badReply = change == .differentReply && !quota
                    let scope = badReply ? "account-b" : "account-a"
                    let response = quota ? #"{"error":{"kind":"provider_error","reasonCode":"quota_exhausted"}}"#
                        : #"{"text":"from A","sampleRateHz":16000,"pcmBase64":"AAA=","usage":{"seconds":1},"usageContext":{"profileId":"openai:work","accountScope":"\#(scope)"}}"#
                    host.onTranscribe = changeDuringCall
                    host.onSynthesize = changeDuringCall
                    host.transcriptionResponse = response
                    host.synthesisResponse = response
                    let valid = change == .same || (change == .differentReply && quota)
                    do {
                        let pinned = try await provider.pin(kind: kind, snapshot: snapshot, owner: owner)
                        if change == .before { select("account-b") }
                        if change == .configuration {
                            await provider.refresh(snapshot: .init(configuration: .init(
                                recognition: .init(source: .system), speech: .init(source: .system)), revision: 2))
                        }
                        if kind == .recognition {
                            let transcript = try await provider.transcribe(pinned, recording: .init(audioBytes: Data([1]), mimeType: "audio/wav"))
                            XCTAssertEqual(transcript.text, "from A")
                        } else {
                            let audio = try await provider.synthesize(pinned, text: "test", maximumBytes: 16)
                            XCTAssertEqual(audio.pcm.count, 2)
                        }
                        XCTAssertTrue(valid && !quota)
                    } catch is CancellationError {
                        XCTAssertFalse(valid)
                    } catch AudioServiceFailure.nativeFailure(let message) {
                        XCTAssertTrue(valid && quota)
                        XCTAssertEqual(message, AudioAccountIssue.quota.message)
                    }
                    let noDispatch = change == .before || change == .configuration || change == .preview
                    XCTAssertEqual(host.transcribedAudio.count + host.synthesisTexts.count, noDispatch ? 0 : 1)
                    if change == .during && !quota {
                        XCTAssertEqual(provider.usageRecords.last?.accountScope, "account-a")
                        XCTAssertEqual(provider.sessionContext(for: owner)?.accountScope, "account-b")
                    }
                }
            }
        }
    }

    func testSegmentedSpeechDoesNotSurfaceAnOldAccountQuotaOrPlayObsoletePCM() async throws {
        for quota in [true, false] {
            let engine = CallbackTestEngine()
            defer { withExtendedLifetime(engine) {} }
            let host = CallbackCloudHost()
            let (provider, owner, attachment) = try attachedProvider(host, engine: engine)
            let pinned = try await provider.pin(kind: .speech, snapshot: followedSpeech, owner: owner)
            host.onSynthesize = {
                _ = provider.setSessionContext(sessionID: "session-a", profileID: "other", accountScope: "b",
                    ownerID: "engine", engineAttachmentIdentity: attachment, engine: engine)
            }
            if quota { host.synthesisResponse = #"{"error":{"kind":"provider_error","reasonCode":"quota_exhausted"}}"# }
            let playback = CallbackPlaybackDriver()
            let stream = IOSCloudSpeechStream(cloud: pinned, provider: provider, maximumBytes: 1024, playback: playback) {}
            stream.enqueue("first")
            stream.enqueue("second")
            let outcome = try await stream.finish()
            XCTAssertEqual(outcome, .interrupted)
            XCTAssertTrue(playback.playedBytes.isEmpty)
            XCTAssertEqual(host.synthesisTexts, ["first"])
        }
    }

    func testAttachedAudioOwnerDtoPreservesAttachmentAndLogicalOwner() throws {
        let hostID = "4c1ca0d5-61cd-4c9d-9d9a-23c8832ebc8f"
        let owner = try IOSAudioServiceCallbackAdapter.localOwner(.attached(
            attachmentHostId: hostID,
            attachmentGeneration: 17,
            logicalKind: .session,
            logicalOwnerId: "session-a"
        ))
        let attachment = try XCTUnwrap(IOSMediaAttachmentIdentity(hostID: hostID, generation: 17))
        XCTAssertEqual(owner, .attached(
            attachment: attachment,
            logicalOwner: .session(sessionID: "session-a")
        ))
    }

    func testMalformedAttachedAudioOwnerDtoIsRejected() {
        XCTAssertThrowsError(try IOSAudioServiceCallbackAdapter.localOwner(.attached(
            attachmentHostId: "not-a-uuid",
            attachmentGeneration: 17,
            logicalKind: .session,
            logicalOwnerId: "session-a"
        )))
    }

    func testCallbackSynthesisUsesProviderAndRetainsActualUsageContext() async throws {
        let host = CallbackCloudHost()
        let fixture = try makeFixture(host: host)
        let operation = request(fixture.service, .synthesize(text: "hello", language: nil, rate: nil, voice: nil))
        let result = await fixture.service.execute(operation)
        guard case let .synthesized(pcm, sampleRate) = result else { return XCTFail("provider synthesis must return PCM") }
        XCTAssertEqual(pcm, Data([0, 0, 1, 0]))
        XCTAssertEqual(sampleRate, 24_000)
        XCTAssertEqual(host.synthesisTexts, ["hello"])
        XCTAssertEqual(host.lastSynthesisRequest?["operationId"] as? String, operation.identity.id)
        XCTAssertEqual((host.lastSynthesisRequest?["maxPayloadBytes"] as? NSNumber)?.uint64Value, 1_024)
        XCTAssertEqual((host.lastSynthesisRequest?["timeoutMs"] as? NSNumber)?.uint64Value, 2_000)
        XCTAssertEqual(fixture.provider.usageRecords.last?.modelID, "actual-tts-model")
        XCTAssertEqual(fixture.provider.usageRecords.last?.accountScope, "account-a")
        XCTAssertFalse(fixture.provider.usageRecords.last?.usageJSON.contains("secret transcript") ?? true)
    }

    func testCallbackSpeechWaitsForOwnedDevicePlayback() async throws {
        let host = CallbackCloudHost()
        let fixture = try makeFixture(host: host)
        let result = await fixture.service.execute(request(fixture.service, .speak(text: "hello", language: nil, rate: nil, voice: nil)))
        guard case .playbackCompleted(durationMs: 77) = result else { return XCTFail("provider speech must complete after device playback") }
        XCTAssertEqual(fixture.playback.playedBytes, [Data([0, 0, 1, 0])])
        XCTAssertEqual(host.synthesisTexts, ["hello"])
        let status = try fixture.service.status(owner: .session(sessionID: "session-a"), handle: nil)
        XCTAssertFalse(status.playing)
    }

    func testDeniedSharingStopsCaptureAndPlaybackBeforeDispatch() async throws {
        let host = CallbackCloudHost()
        host.allowSharing = false
        let fixture = try makeFixture(host: host)
        let listen = await fixture.service.execute(request(fixture.service, .listen(language: "en-US")))
        let speech = await fixture.service.execute(request(fixture.service, .speak(text: "hello", language: nil, rate: nil, voice: nil)))
        for result in [listen, speech] {
            guard case let .failed(failure) = result else { return XCTFail("denied sharing must block dispatch") }
            XCTAssertEqual(failure.kind, .cancelled)
        }
        XCTAssertEqual(host.sharingRoutes.count, 2)
        XCTAssertEqual(Set(host.sharingRoutes.map(\.digest)).count, 2)
        XCTAssertEqual(fixture.recorder.startCount, 0)
        XCTAssertTrue(fixture.playback.playedBytes.isEmpty)
        XCTAssertTrue(host.transcribedAudio.isEmpty)
        XCTAssertTrue(host.synthesisTexts.isEmpty)
    }

    func testKnownQuotaStopsCaptureAndPlaybackBeforeDispatch() async throws {
        let host = CallbackCloudHost()
        host.exhausted = true
        let fixture = try makeFixture(host: host)
        let listen = await fixture.service.execute(request(fixture.service, .listen(language: "en-US")))
        let speech = await fixture.service.execute(request(fixture.service, .speak(text: "hello", language: nil, rate: nil, voice: nil)))
        for result in [listen, speech] {
            guard case let .failed(failure) = result else { return XCTFail("quota must block before dispatch") }
            XCTAssertEqual(AudioSetupGuidance.fromError(failure.message), .quota)
        }
        XCTAssertTrue(host.sharingRoutes.isEmpty)
        XCTAssertEqual(fixture.recorder.startCount, 0)
        XCTAssertTrue(fixture.playback.playedBytes.isEmpty)
        XCTAssertTrue(host.transcribedAudio.isEmpty)
        XCTAssertTrue(host.synthesisTexts.isEmpty)
        host.exhausted = false
        let recovered = await fixture.service.execute(request(fixture.service, .listen(language: "en-US")))
        guard case .transcript = recovered else { return XCTFail("fresh account health must allow a retry") }
        XCTAssertEqual(fixture.recorder.startCount, 1)
    }

    func testCallbackLiveRecognitionCapturesThenTranscribes() async throws {
        let host = CallbackCloudHost()
        let fixture = try makeFixture(host: host)
        let result = await fixture.service.execute(request(fixture.service, .listen(language: "en-US")))
        guard case .transcript(text: "recognized", language: "en-US", confidence: nil) = result else { return XCTFail("provider listen must use capture and SDK transcription") }
        XCTAssertEqual(fixture.recorder.startCount, 1)
        XCTAssertEqual(host.transcribedAudio, [Data([1, 2, 3])])
    }

    func testCallbackFileRecognitionUsesProvidedMediaWithoutMicrophone() async throws {
        let host = CallbackCloudHost()
        let fixture = try makeFixture(host: host)
        let result = await fixture.service.execute(request(fixture.service, .transcribe(audio: Data([9, 8]), mimeType: "audio/wav", language: "en-US")))
        guard case .transcript = result else { return XCTFail("provider file transcription must dispatch") }
        XCTAssertEqual(fixture.recorder.startCount, 0)
        XCTAssertEqual(host.transcribedAudio, [Data([9, 8])])
    }

    func testCallbackCannotBorrowAnotherSessionsProfile() async throws {
        let host = CallbackCloudHost()
        let fixture = try makeFixture(host: host, followsSession: true)
        let result = await fixture.service.execute(request(fixture.service, .listen(language: nil), owner: .session(sessionID: "session-b")))
        guard case .failed = result else { return XCTFail("a different session requires its own trusted profile") }
        XCTAssertEqual(fixture.recorder.startCount, 0)
        XCTAssertTrue(host.transcribedAudio.isEmpty)
    }

    private func makeFixture(host: CallbackCloudHost, followsSession: Bool = false) throws -> (service: IOSAudioService, provider: IOSAudioProviderService, recorder: CallbackRecordingDriver, playback: CallbackPlaybackDriver) {
        let defaults = UserDefaults(suiteName: "IOSAudioCallbackCloudTests.\(UUID().uuidString)")!
        let store = AudioConfigurationStore(defaults: defaults)
        var configuration = store.configuration
        let cloud = AudioCloudBinding(binding: followsSession ? "follow_session" : "explicit_profile", profileId: followsSession ? nil : "openai:work")
        configuration.recognition = AudioRecognitionPreference(source: .provider, cloud: cloud)
        configuration.speech = AudioSpeechPreference(source: .provider, cloud: cloud)
        _ = try store.save(configuration, expectedRevision: store.revision)
        let provider = host.makeProvider()
        provider.setSessionContext(sessionID: "session-a", profileID: "openai:work", accountScope: "account-a")
        let recorder = CallbackRecordingDriver()
        let playback = CallbackPlaybackDriver()
        let coordinator = VoiceAudioSessionCoordinator(sessionDriver: CallbackAudioSessionDriver())
        let stt = SttImpl(coordinator: coordinator, speechAuthorization: {
            XCTFail("Cloud callbacks must not request system speech recognition")
            return false
        })
        let service = IOSAudioService(configurationStore: store, stt: stt, recorder: recorder, coordinator: coordinator,
            pcmPlayback: playback, providerService: provider, serviceEpoch: 72)
        return (service, provider, recorder, playback)
    }

    private func request(_ service: IOSAudioService, _ operation: IOSAudioOperation, owner: IOSAudioOwner = .session(sessionID: "session-a")) -> IOSAudioOperationRequest {
        IOSAudioOperationRequest(identity: .init(id: UUID().uuidString.lowercased(), generation: 1, serviceEpoch: service.serviceEpoch), owner: owner, initiator: nil, timeoutBudgetMs: 2_000, maxPayloadBytes: 1_024, operation: operation)
    }
}

@MainActor
private final class CallbackCloudHost: IOSAudioProviderHostDriving {
    var allowSharing = true
    private(set) var sharingRoutes: [AISharingRoute] = []

    func makeProvider(accounts: @escaping @MainActor () -> ProviderAccountSnapshot = { .empty }) -> IOSAudioProviderService {
        let provider = IOSAudioProviderService(accounts: accounts)
        provider.installHostBuilder { _, _ in self }
        provider.installSharingDecisionForTesting { [weak self] route in
            guard let self, !Task.isCancelled else { return false }
            sharingRoutes.append(route)
            return allowSharing && !route.recipients.isEmpty
        }
        return provider
    }

    var onCapabilities: (() -> Void)?
    var onTranscribe: (() -> Void)?
    var transcriptionResponse: String?
    var exhausted = false
    var synthesisTexts: [String] = []
    var previewScopes: [String] = []
    var synthesisScopes: [String] = []
    var operationIDs: [String] = []
    var synthesisResponse: String?
    var onSynthesize: (() -> Void)?
    var lastTranscriptionRequest: [String: Any]?
    var lastSynthesisRequest: [String: Any]?
    var transcribedAudio: [Data] = []
    func capabilities(requestJson: String) async throws -> String {
        let request = try JSONSerialization.jsonObject(with: Data(requestJson.utf8)) as! [String: Any]
        onCapabilities?()
        let kind = request["kind"] as? String ?? ""
        let session = request["session"] as? [String: Any]
        if let scope = session?["accountScope"] as? String { previewScopes.append(scope) }
        let profile = session?["profileId"] as? String ?? "openai:work"
        if exhausted {
            return #"{"profileId":"\#(profile)","supported":true,"readiness":"ready","accountIssue":"quota_exhausted","modelId":"m","models":[{"id":"m","voices":[]}]}"#
        }
        let model = kind == "speech" ? "tts-model" : "asr-model"
        return #"{"profileId":"\#(profile)","providerId":"openai","supported":true,"readiness":"ready","modelId":""# + model + #"","models":[{"id":""# + model + #"","voices":[]}]}"#
    }
    func transcribe(requestJson: String, audio: Data, mimeType: String) async throws -> String {
        lastTranscriptionRequest = try JSONSerialization.jsonObject(with: Data(requestJson.utf8)) as? [String: Any]
        transcribedAudio.append(audio)
        onTranscribe?()
        if let transcriptionResponse { return transcriptionResponse }
        return #"{"text":"recognized","usage":{"audio_seconds":1}}"#
    }
    func synthesize(requestJson: String, text: String) async throws -> String {
        synthesisTexts.append(text)
        onSynthesize?()
        lastSynthesisRequest = try JSONSerialization.jsonObject(with: Data(requestJson.utf8)) as? [String: Any]
        if let scope = (lastSynthesisRequest?["session"] as? [String: Any])?["accountScope"] as? String {
            synthesisScopes.append(scope)
        }
        if let id = lastSynthesisRequest?["operationId"] as? String { operationIDs.append(id) }
        if let synthesisResponse { return synthesisResponse }
        return #"{"pcmBase64":"AAABAA==","sampleRateHz":24000,"usage":{"characters":5,"native":{"text":"secret transcript","tokens":2}},"usageContext":{"profileId":"openai:work","accountScope":"account-a","modelId":"actual-tts-model"}}"#
    }
    func cancel(operationId: String) async throws {}
}

private final class CallbackTestEngine: MobileEngineHandle, @unchecked Sendable {
    required init(unsafeFromHandle handle: UInt64) { super.init(unsafeFromHandle: handle) }
    init() { super.init(noHandle: .init()) }
}

private struct CallbackAudioSessionDriver: VoiceAudioSessionDriving {
    func activate(_ purpose: VoiceAudioSessionCoordinator.Purpose) throws {
        XCTFail("Cloud callbacks must not activate the device audio session for \(purpose)")
        throw AudioServiceFailure.unavailable
    }
    func deactivate() {}
    func deactivateWithReceipt() -> Bool { true }
}

private final class CallbackRecordingDriver: AudioRecordingDriving, @unchecked Sendable {
    private let lock = NSLock()
    private var starts = 0
    var startCount: Int { lock.withLock { starts } }
    private var format: String?
    var startedFormat: String? { lock.withLock { format } }
    func startRecordingOwned(operationID: String, ownerID: String, sampleRateHz: UInt32, format: String, maximumBytes: UInt64) async throws -> String {
        lock.withLock { starts += 1; self.format = format }
        return "finished"
    }
    func stopRecordingOwned(handle: String, ownerID: String, maximumBytes: UInt64) async throws -> IOSAudioRecording { IOSAudioRecording(audioBytes: Data([1, 2, 3]), mimeType: "audio/wav") }
    func isRecordingOwned(handle: String?, ownerID: String) -> Bool { false }
    func cancel(startOperationID: String) async {}
    func end(ownerID: String) async {}
    func stopAll() async {}
}

@MainActor
private final class CallbackPlaybackDriver: IOSPcmPlaybackDriving {
    var playedBytes: [Data] = []
    var onPlay: (() -> Void)?
    var isPlaying = false
    var positionMs: UInt64 { 0 }
    func play(pcm: Data, sampleRateHz: UInt32, maximumBytes: UInt64) async throws -> UInt64 { playedBytes.append(pcm); onPlay?(); return 77 }
    func stop() { isPlaying = false }
    func pause() {}
    func resume() {}
}
