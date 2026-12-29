@preconcurrency import AVFoundation
@preconcurrency import Speech
import SwiftUI

@MainActor
final class BotSpeechSession: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
    enum Phase: String { case idle, connecting, listening, capturing, recognizing, review, speaking, stopping, unconfirmed, ended }
    enum Job: String { case idle, submitting, approval, thinking, rendering, stopping, unknown }
    @Published var phase = Phase.idle
    @Published var job = Job.idle
    @Published var draft = ""
    @Published var issue: String?
    @Published var reply = ""
    @Published var muted = false
    @Published var busy = false
    @Published var recording = false
    @Published var wave: BotWave?
    @Published var pass = 0
    @Published var done = 0
    @Published var minimized = false
    @Published var turn: String?
    var port: BotVoicePort?
    @Published var offer: BotLiveLink.Offer?
    @Published var move: BotLiveLink.Move?
    @Published private(set) var direct = false
    @Published private(set) var unavailable = false
    private var live: BotLiveLink?
    private var finishVoice: (() -> Void)?
    private var parts: SpeechParts?
    private var epoch = 0
    private var closed = false
    private var cancelRequested = false
    private var suppressed = false
    private let device = IOSRealtimeAudioDevice()
    private let voice = AVSpeechSynthesizer()
    private var utterance: AVSpeechUtterance?
    private var capture: TeamVoiceCapture?
    private var detector = CallDetector()
    private var speaking: BotVoiceReply?
    private var work, lifetime, expiry, output, waitAudio, listener: Task<Void, Never>?
    private let language = Locale.preferredLanguages.first ?? Locale.current.identifier
    var active: Bool { !closed && phase != .idle }
    private var granted = false
    var duplex: Bool { device.botVoiceProcessing }
    private var valid: Bool { !closed && (port?.current() ?? true) }

    func reset() {
        epoch &+= 1
        work?.cancel()
        work = nil
        lifetime?.cancel()
        lifetime = nil
        expiry?.cancel()
        if let capture { Task { await capture.stop() } }
        capture = nil
        recording = false
        detector.reset()
        wave = nil
        parts = nil
        pass = 0
        done = 0
        busy = false
        draft = ""
        issue = nil
        granted = false
    }

    func select(_ url: URL?) {
        guard valid, phase == .idle, !busy else { return }
        reset()
        busy = true
        let version = epoch
        work = Task {
            defer { if version == epoch { busy = false; recording = false; capture = nil } }
            do {
                let bytes: Data
                if let url {
                    guard url.isFileURL else { throw CancellationError() }
                    bytes = try await Self.read(url)
                } else {
                    let recorder = TeamVoiceCapture()
                    capture = recorder
                    bytes = try await recorder.record(limitSeconds: 59) { self.recording = true }
                }
                guard valid, version == epoch else { return }
                guard let data = BotWave(bytes) else { throw CancellationError() }
                wave = data
                parts = SpeechParts(count: data.count)
            } catch AudioServiceFailure.busy { if version == epoch { issue = "busy" } }
            catch { if version == epoch { issue = url == nil ? "permission" : "invalid" } }
        }
    }

    nonisolated private static func read(_ url: URL) async throws -> Data {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        guard try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else { throw CancellationError() }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        var bytes = Data()
        while let block = try file.read(upToCount: 65536), !block.isEmpty {
            try Task.checkCancellation()
            guard bytes.count + block.count <= BotWave.maxBytes else { throw CancellationError() }
            bytes.append(block)
        }
        return bytes
    }

    func finishRecording() {
        if let capture { Task { await capture.stop() } }
    }

    private func allow() async -> Bool {
        if granted { return valid }
        let status = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
        guard valid, !Task.isCancelled else { return false }
        guard status == .authorized else { issue = "denied"; return false }
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language)), recognizer.isAvailable,
              recognizer.supportsOnDeviceRecognition else { issue = "unavailable"; return false }
        granted = true
        lifetime = Task {
            do { try await Task.sleep(for: .seconds(1800)) } catch { return }
            if active { close() } else { reset() }
            issue = "denied"
        }
        return true
    }

    private func recognize(_ pcm: Data) async -> String? {
        guard valid, granted, !Task.isCancelled else { return nil }
        let samples = pcm.withUnsafeBytes { raw in raw.bindMemory(to: Int16.self).map { Float($0) / 32768 } }
        let recognizer = BotSegmentRecognizer()
        return try? await recognizer.recognize(samples, language: language).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func transcribe() {
        guard valid, !busy, let wave, pass < 3, phase == .idle else { return }
        busy = true
        issue = nil
        let version = epoch
        work = Task {
            defer { if version == epoch { busy = false } }
            guard await allow() else { return }
            while let index = parts?.next(pass) {
                let pcm = await Self.decode(wave, index)
                let text = await recognize(pcm)
                guard valid, !Task.isCancelled, version == epoch else { return }
                parts?.finish(index, text)
                done = parts?.done ?? 0
            }
            pass += 1
            guard let text = parts?.joined() else { issue = "failed"; return }
            draft = text
            parts = nil
        }
    }

    nonisolated private static func decode(_ wave: BotWave, _ index: Int) async -> Data { wave.decode(index) }

    func probe() async {
        guard valid, phase == .idle, let port, let wire = port.raw else { return }
        let link = BotLiveLink(wire: wire, current: port.current)
        guard let info = try? await link.probe() else { unavailable = true; return }
        guard !Task.isCancelled, phase == .idle, valid, port.current() else { return }
        live = link
        offer = info
    }

    private var audioClaim: UUID?

    private func reserveCallAudio() -> Bool {
        guard let id = try? VoiceInteractionOwnership.shared.acquireMedia() else {
            issue = "busy"
            return false
        }
        audioClaim = id
        issue = nil
        return true
    }

    func beginLive() {
        guard valid, phase == .idle, wave == nil, !busy, let port, !port.busy, let offer, let live else { return }
        guard reserveCallAudio() else { return }
        finishVoice = port.retainUntilStopped?()
        direct = true
        phase = .connecting
        live.start(offer) { [weak self] event in self?.accept(event) }
    }

    private func accept(_ event: BotLiveLink.Event) {
        guard active, valid, let port else { close("disconnected"); return }
        switch event {
        case let .ready(value):
            guard phase == .connecting, listener == nil else { close("disconnected"); return }
            muted = value
            listen(port)
        case let .move(request): move = request
        case .failed: close("disconnected")
        case .cut: cutLive()
        case let .audio(data, rate):
            guard !minimized, phase == .speaking || phase == .listening else { return }
            if phase != .speaking {
                detector.reset()
                phase = .speaking
                updateInput()
            }
            do { _ = try device.enqueueMediaOutput(pcm16le: data, sampleRateHz: rate, channels: 1) }
            catch { close("playback") }
        case let .done(index):
            guard phase == .speaking else { live?.played(index); return }
            output?.cancel()
            output = Task {
                do { _ = try await device.flushMediaOutput() }
                catch { if !Task.isCancelled && active { close("playback") }; return }
                guard !Task.isCancelled, active, valid else { return }
                live?.played(index)
                if active { discard() }
            }
        }
    }

    private func cutLive() {
        output?.cancel()
        _ = device.interruptMediaOutput()
        if phase == .speaking { discard() }
    }

    func begin() {
        guard valid, phase == .idle, wave == nil, !busy, let port, !port.busy else { return }
        guard reserveCallAudio() else { return }
        phase = .connecting
        listen(port)
    }

    private func listen(_ port: BotVoicePort) {
        listener = Task {
            guard active, !Task.isCancelled, audioClaim != nil else { return }
            if !direct, !(await allow()) { if active { close(issue) }; return }
            guard active, !Task.isCancelled, port.current() else { if active { close("disconnected") }; return }
            let events = await VoiceAudioSessionCoordinator.shared.invalidationEvents()
            // A hangup can complete while the invalidation stream is registering.
            // Never reopen a stopped device for the cancelled call.
            guard active, !Task.isCancelled, audioClaim != nil, port.current() else {
                if active { close("disconnected") }
                return
            }
            do {
                let stream = try await device.startTimestamped(inputSampleRateHz: 16000, outputSampleRateHz: 16000)
                guard active, port.current(), !Task.isCancelled else { close("disconnected"); return }
                phase = .listening
                updateInput()
                let observe = Task {
                    for await event in events where await device.owns(event) { close("disconnected"); return }
                }
                defer { observe.cancel() }
                for try await frame in stream {
                    guard active, !Task.isCancelled, port.current() else { break }
                    if device.admitsBotInput(frame) { feed(frame.pcm16le) }
                }
                if active { close("disconnected") }
            } catch { if active { close(phase == .connecting ? "permission" : "disconnected") } }
        }
    }

    func feed(_ bytes: Data) {
        guard active, !muted, phase == .capturing || phase == .listening || phase == .speaking && duplex else { return }
        if direct {
            guard valid else { close("disconnected"); return }
            if phase == .speaking {
                var heard = false
                _ = detector.accept(bytes) { heard = true }
                if heard { interrupt() }
            }
            if active { live?.feed(bytes) }
            return
        }
        var started = false
        let pcm = detector.accept(bytes) { started = true }
        if started {
            suppressed = true
            interrupt(clear: false)
            if active { phase = .capturing }
        }
        if let pcm { finish(pcm) }
    }

    func finish(_ samples: Data? = nil) {
        guard active, phase == .capturing else { return }
        guard let pcm = samples ?? detector.finish() else { discard(); return }
        phase = .recognizing
        updateInput()
        issue = pcm.count == 800000 ? "limit" : nil
        work = Task {
            let text = await recognize(pcm)
            guard valid, !Task.isCancelled else { return }
            guard let text, !text.isEmpty, text.utf16.count <= 8192 else { discard(); issue = "recognition"; return }
            draft = text
            phase = .review
            expiry = Task {
                do { try await Task.sleep(for: .seconds(120)) } catch { return }
                discard()
            }
        }
    }

    private func updateInput() {
        let listen = phase == .listening || phase == .capturing || (phase == .speaking && duplex)
        device.setBotInputEnabled(active && !muted && listen)
    }

    func mute(_ value: Bool) {
        guard active, phase != .connecting else { return }
        muted = value
        if direct { live?.mute(value) }
        if value {
            detector.reset()
            if phase == .capturing || phase == .recognizing { work?.cancel(); discard() }
        }
        updateInput()
    }

    func discard() {
        expiry?.cancel()
        detector.reset()
        draft = ""
        if active { phase = .listening; updateInput() }
    }

    func confirm() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard active, let port, port.current(), job == .idle, phase == .review, validCallText(text) else { return }
        discard()
        job = .submitting
        suppressed = false
        cancelRequested = false
        issue = nil
        reply = ""
        Task {
            do {
                let key = try await port.submit(text)
                guard active, port.current() else { return }
                job = .thinking
                turn = key
                refresh()
            } catch { if active { job = .unknown } }
        }
    }

    func stopTask() {
        guard let turn, active, let port, port.current(), !cancelRequested else { return }
        cancelRequested = true
        job = .stopping
        Task {
            do {
                try await port.cancel(turn)
                try await Task.sleep(for: .seconds(15))
            } catch {}
            if active && self.turn == turn { issue = "stop"; job = .unknown }
        }
    }

    func refresh() {
        guard active else { return }
        guard let port, port.current() else { close("disconnected"); return }
        guard let key = turn else { return }
        guard let next = try? port.read(key) else { close("disconnected"); return }
        if let speaking {
            if speaking != next { interrupt() }
            return
        }
        if cancelRequested && (next == .thinking || next == .approval) { return }
        switch next {
        case .approval: job = .approval
        case .thinking: job = .thinking
        case .finished:
            if !cancelRequested { issue = "task" }
            complete()
        case .personal(let text):
            reply = text
            play(next, key: key)
        case let .team(message, file):
            reply = message.text
            if message.visibleVoice?.state == "pending" && !suppressed && !cancelRequested && !minimized {
                job = .rendering
                if waitAudio == nil {
                    waitAudio = Task {
                        do { try await Task.sleep(for: .seconds(45)) } catch { return }
                        if turn == key { complete() }
                    }
                }
            } else if file == nil { complete() }
            else { play(next, key: key) }
        }
    }

    private func complete() {
        waitAudio?.cancel()
        waitAudio = nil
        turn = nil
        job = .idle
        speaking = nil
    }

    private func play(_ update: BotVoiceReply, key: String) {
        guard let port, !suppressed, !cancelRequested, phase == .listening, !minimized else { complete(); return }
        detector.reset()
        waitAudio?.cancel()
        speaking = update
        phase = .speaking
        updateInput()
        job = .idle
        output = Task {
            do {
                switch update {
                case let .team(message, file?):
                    let bytes = try await port.audio(message, file)
                    guard let wave = BotWave(bytes) else { throw CancellationError() }
                    for index in 0..<wave.count {
                        let pcm = await Self.decode(wave, index)
                        try Task.checkCancellation()
                        guard valid, turn == key, try port.read(key) == update else { throw CancellationError() }
                        _ = try device.enqueueMediaOutput(pcm16le: Data(pcm.dropFirst(index == 0 ? 0 : 20800)), sampleRateHz: 16000, channels: 1)
                    }
                    _ = try await device.flushMediaOutput()
                case let .personal(text):
                    guard valid, turn == key, !Task.isCancelled, text.count <= 4096, try port.read(key) == update,
                          let inventory = await SystemSpeechInventoryLoader.shared.snapshot(language: language),
                          !Task.isCancelled, valid, turn == key, try port.read(key) == update,
                          let id = inventory.standardVoiceID(for: language),
                          let local = AVSpeechSynthesisVoice(identifier: id),
                          !local.voiceTraits.contains(.isPersonalVoice) else { throw CancellationError() }
                    let phrase = AVSpeechUtterance(string: text)
                    phrase.voice = local
                    utterance = phrase
                    voice.delegate = self
                    voice.speak(phrase)
                    return
                default: break
                }
            } catch { if active, turn == key { issue = "playback"; _ = device.interruptMediaOutput() } }
            if active, turn == key { complete(); discard() }
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in
            guard self.utterance === utterance, self.active else { return }
            self.utterance = nil
            self.complete()
            self.discard()
        }
    }

    private func stopOutput() -> Bool {
        output?.cancel()
        _ = device.interruptMediaOutput()
        utterance = nil
        return !voice.isSpeaking || voice.stopSpeaking(at: .immediate)
    }

    func interrupt(clear: Bool = true) {
        if direct {
            if active, phase == .speaking { cutLive(); live?.interrupt() }
            return
        }
        guard active, speaking != nil || job == .rendering else { return }
        suppressed = true
        complete()
        guard stopOutput() else { close("stop"); return }
        if phase == .speaking { phase = .listening; updateInput() }
        if clear { detector.reset() }
    }

    func close(_ problem: String? = nil, transfer: BotLiveLink.Move? = nil) {
        if let transfer, transfer != move || !active || !direct { return }
        guard !closed || phase == .unconfirmed else { return }
        closed = true
        live?.stop()
        move = nil
        phase = .stopping
        updateInput()
        listener?.cancel()
        reset()
        reply = ""
        issue = problem
        complete()
        let stopped = stopOutput()
        let version = epoch
        let deadline = Task {
            do { try await Task.sleep(for: .milliseconds(6500)) } catch { return }
            if version == epoch && phase == .stopping {
                finishVoice?()
                finishVoice = nil
                phase = .unconfirmed
            }
        }
        Task {
            var released = await device.stop()
            released = released && stopped && !voice.isSpeaking
            guard version == epoch else { return }
            // Network handoff may still fail after the local device is free.
            if released, let claim = audioClaim {
                audioClaim = nil
                VoiceInteractionOwnership.shared.releaseMedia(claim)
            }
            if direct && released {
                released = (try? await live?.confirmStopped(transfer)) == true
            }
            deadline.cancel()
            guard version == epoch else { return }
            finishVoice?()
            finishVoice = nil
            phase = released ? .ended : .unconfirmed
        }
    }
}
