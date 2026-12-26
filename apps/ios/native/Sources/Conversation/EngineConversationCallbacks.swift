import Combine
import Foundation
import OSLog
import SwiftUI

#if canImport(harness_runtimeFFI)
import UIKit
import harness_runtimeFFI
#endif



#if canImport(harness_runtimeFFI)
/// Swift implementation of the `IosPermissionSink` UniFFI callback interface
/// (SHIP-BLOCKER #3). Rust calls `onRequest(_:)` on the engine's runtime when a
/// tool needs approval; we hop to the main actor and enqueue the request so the
/// app-level presenter can prompt. Returns promptly — the engine's turn parks
/// on its own oneshot and is resolved later by `ApprovePermission` /
/// `DenyPermission`.
final class EnginePermissionSink: IosPermissionSink {
    private let listener: EngineListener

    init(listener: EngineListener) {
        self.listener = listener
    }

    func onRequest(request: PermissionRequest) async {
        // Do not await the main actor here. The Rust engine constructor is
        // synchronous from Swift and may emit an event/permission while it
        // is running on the main actor. Awaiting `MainActor.run` from this
        // callback would make Rust wait for the main actor while the main
        // actor is waiting for the constructor: a startup deadlock that
        // leaves every control unresponsive. Enqueue and return so the
        // engine can finish construction; the actor preserves UI state
        // mutation on the main thread.
        // Share the event listener's FIFO. A separately scheduled actor task
        // can otherwise present this request after an earlier pump has already
        // applied its cancellation/expiry event.
        listener.enqueuePermission(request)
    }
}
#endif

#if canImport(harness_runtimeFFI)
/// Swift implementation of the `IosEventListener` UniFFI callback interface.
/// Rust calls `onEvent(_:)` on the engine's runtime; we hop to the main actor
/// and forward to the source so all state mutation is main-actor-confined.
final class EngineListener: IosEventListener, @unchecked Sendable {
    private weak var source: EngineConversationSource?
    private static let drainBatchSize = 256
    private enum PendingItem: Sendable {
        case event(ClientEvent)
        case permission(PermissionRequest)
        case workflowProgress(
            originSessionId: String,
            taskId: String,
            runId: String,
            progress: WorkflowProgressDto
        )
    }

    /// Keep actual event boundaries. In particular every text delta has its
    /// own speech sequence number, even when a burst is buffered together.
    private static let residentCount = 512
    private static let residentBytes = 2 * 1024 * 1024
    private static let spoolHighWater: UInt64 = 32 * 1024 * 1024

    private struct Record: Sendable {
        let item: PendingItem
        let bytes: Int
    }

    /// Once either memory limit is reached, write subsequent records to one
    /// protected, unlinked temporary file until the consumer catches up. The
    /// UniFFI wire format preserves raw UTF-16, permission IDs and all payloads.
    /// A spool only lives for one listener and is never replayed after restart.
    private final class Overflow {
        let handle: FileHandle
        var readOffset: UInt64 = 0
        var endOffset: UInt64 = 0
        init() throws {
            let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try Data().write(to: path, options: [.withoutOverwriting, .completeFileProtectionUnlessOpen])
            defer { try? FileManager.default.removeItem(at: path) }
            handle = try FileHandle(forUpdating: path)
        }
        func append(_ data: Data) throws {
            try handle.seek(toOffset: endOffset)
            var length = UInt64(data.count)
            try withUnsafeBytes(of: &length) { try handle.write(contentsOf: $0) }
            try handle.write(contentsOf: data)
            endOffset += UInt64(data.count + 8)
        }
        func next(remaining: Int, first: Bool) throws -> Record? {
            guard readOffset < endOffset else { return nil }
            try handle.seek(toOffset: readOffset)
            guard let header = try handle.read(upToCount: 8), header.count == 8 else { throw CocoaError(.fileReadCorruptFile) }
            let count = header.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self) }
            guard count > 0, count <= endOffset - readOffset - 8 else { throw CocoaError(.fileReadCorruptFile) }
            guard first || Int(count) <= remaining else { return nil }
            guard let bytes = try handle.read(upToCount: Int(count)), bytes.count == count else {
                throw CocoaError(.fileReadCorruptFile)
            }
            let record = Record(item: try decode(bytes), bytes: bytes.count)
            readOffset += count + 8
            return record
        }
        static func encode(_ item: PendingItem) throws -> Data {
            var buffer = [UInt8]()
            switch item {
            case .event(let event):
                buffer.append(0)
                FfiConverterTypeClientEvent.write(event, into: &buffer)
            case .permission(let request):
                buffer.append(1)
                FfiConverterTypePermissionRequest.write(request, into: &buffer)
            case let .workflowProgress(session, task, run, progress):
                buffer.append(2)
                FfiConverterTypeWorkflowProgressDto.write(progress, into: &buffer)
                buffer.append(contentsOf: try JSONEncoder().encode([session, task, run]))
            }
            return Data(buffer)
        }
        private func decode(_ data: Data) throws -> PendingItem {
            var input = (data: data, offset: 1)
            switch data.first {
            case 0: return .event(try FfiConverterTypeClientEvent.read(from: &input))
            case 1: return .permission(try FfiConverterTypePermissionRequest.read(from: &input))
            case 2:
                let progress = try FfiConverterTypeWorkflowProgressDto.read(from: &input)
                let keys = try JSONDecoder().decode([String].self, from: data[input.offset...])
                guard keys.count == 3 else { throw CocoaError(.fileReadCorruptFile) }
                return .workflowProgress(originSessionId: keys[0], taskId: keys[1], runId: keys[2], progress: progress)
            default: throw CocoaError(.fileReadCorruptFile)
            }
        }
    }

    /// Callbacks can arrive from the engine runtime while the main actor is
    /// synchronously constructing the handle. Keep the callback fire-and-
    /// return, but serialize all later projection through one FIFO pump.
    /// The lock protects enqueueing from concurrent runtime callbacks; the
    /// pump itself only touches the source on MainActor.
    private let queueLock = NSLock()
    private var queue: [Record?] = []
    private var queuedBytes = 0
    private var overflow: Overflow?
    private var storageFailed = false
    private var nativeReady = false
    private var detached = false
    private var emergency: [Record] = []
    private(set) var spooledCountForTesting = 0
    private(set) var peakResidentCountForTesting = 0
    private(set) var peakResidentBytesForTesting = 0
    private var queueHead = 0
    private var pumpScheduled = false
    private var idleWaiters: [CheckedContinuation<Void, Never>] = []
    /// A gate can be cancelled after parking its entry but before notifying
    /// Swift. IDs are monotonic for this listener's engine generation; retain
    /// its terminal IDs until that listener is disposed, including across
    /// transcript switches, so a late notification cannot revive a dead ask.
    /// Evicting an ID early would admit an arbitrarily delayed notification.
    @MainActor private var resolvedPermissionIDs: Set<UInt64> = []
    /// Test-only counters make the batch/yield contract deterministic to
    /// assert without exposing scheduling hooks to production callers.
    private(set) var pumpInvocationsForTesting = 0
    private(set) var pumpYieldCountForTesting = 0

    var isIdleForTesting: Bool {
        queueLock.lock()
        defer { queueLock.unlock() }
        return queueHead == queue.count && !pumpScheduled
    }

    init(source: EngineConversationSource) {
        self.source = source
    }

    func finishBootstrap() {
        queueLock.lock()
        nativeReady = true
        queueLock.unlock()
    }

    @MainActor
    func detachSource() {
        source = nil
        queueLock.lock()
        detached = true
        queue.removeAll()
        queueHead = 0
        queuedBytes = 0
        overflow = nil
        emergency.removeAll()
        let waiters = idleWaiters
        idleWaiters.removeAll()
        queueLock.unlock()
        for waiter in waiters { waiter.resume() }
    }

    func onEvent(event: ClientEvent) async {
        if enqueue(.event(event)) { await waitUntilIdle() }
    }

    func enqueuePermission(_ request: PermissionRequest) {
        enqueue(.permission(request))
    }

    func onWorkflowProgress(
        originSessionId: String,
        taskId: String,
        runId: String,
        progress: WorkflowProgressDto
    ) async {
        if enqueue(.workflowProgress(
            originSessionId: originSessionId,
            taskId: taskId,
            runId: runId,
            progress: progress
        )) { await waitUntilIdle() }
    }


    /// Wait for all callbacks enqueued before this call to be applied. This
    /// is also used by durable reattach so terminal recovery state is seen
    /// before replay envelopes can project onto the restored transcript.
    func waitUntilIdle() async {
        await withCheckedContinuation { continuation in
            queueLock.lock()
            if detached || (queueHead == queue.count && !pumpScheduled) {
                queueLock.unlock()
                continuation.resume()
            } else {
                idleWaiters.append(continuation)
                queueLock.unlock()
            }
        }
    }

    /// Test seam for asserting that event order is preserved without
    /// constructing the Rust engine.
    func enqueueForTesting(_ event: ClientEvent) {
        enqueue(.event(event))
    }

    @discardableResult
    private func enqueue(_ item: PendingItem) -> Bool {
        // Encoding a large tool result must not block the UI from dequeuing
        // earlier input. Queue order is established by admission under the lock.
        let encoded: Data?
        if case .event(.textDelta) = item { encoded = nil }
        else { encoded = try? Overflow.encode(item) }
        queueLock.lock()
        guard !detached else { queueLock.unlock(); return false }
        let size: Int
        if case let .event(.textDelta(text)) = item {
            // Variant tag, sequence length, UInt16 payload and record tag.
            size = 9 + text.codeUnits.count * 2
        } else {
            size = encoded?.count ?? Self.residentBytes + 1
        }
        if overflow == nil, !storageFailed, queue.count - queueHead < Self.residentCount,
           queuedBytes + size <= Self.residentBytes {
            queue.append(Record(item: item, bytes: size))
            queuedBytes += size
            peakResidentCountForTesting = max(peakResidentCountForTesting, queue.count - queueHead)
            peakResidentBytesForTesting = max(peakResidentBytesForTesting, queuedBytes)
        } else {
            do {
                guard !storageFailed else { throw CocoaError(.fileWriteOutOfSpace) }
                let file = try overflow ?? Overflow()
                try file.append(encoded ?? Overflow.encode(item))
                overflow = file
                spooledCountForTesting += 1
            } catch {
                // Preserve ordering even on a full volume. Normal native producers
                // pause until the FIFO drains instead of accumulating more work.
                storageFailed = true
                emergency.append(Record(item: item, bytes: size))
            }
        }
        // Never park the synchronous constructor on the MainActor. Permission
        // requests also always return immediately to the native gate.
        let throttle = nativeReady && (storageFailed || (overflow?.endOffset ?? 0) >= Self.spoolHighWater)
        let shouldSchedulePump = !pumpScheduled
        pumpScheduled = true
        queueLock.unlock()
        if shouldSchedulePump {
            Task { @MainActor [weak self] in self?.drain() }
        }
        return throttle
    }

    /// Always decode spilled records off the main actor. A single oversized
    /// event is processed alone, never together with the following batch.
    private func refill() throws {
        queueLock.lock()
        defer { queueLock.unlock() }
        if let file = overflow {
            while queue.count < Self.drainBatchSize,
                  let record = try file.next(remaining: Self.residentBytes - queuedBytes, first: queue.isEmpty) {
                queue.append(record)
                queuedBytes += record.bytes
            }
            if file.readOffset == file.endOffset { overflow = nil }
        }
        if overflow == nil, queue.isEmpty, !emergency.isEmpty {
            for record in emergency.prefix(Self.drainBatchSize) {
                guard queue.isEmpty || queuedBytes + record.bytes <= Self.residentBytes else { break }
                queue.append(record)
                queuedBytes += record.bytes
            }
            emergency.removeFirst(queue.count)
            storageFailed = !emergency.isEmpty
        }
    }

    @MainActor
    private func scheduleNextBatch() {
        queueLock.lock()
        let needsRefill = queueHead == queue.count && (overflow != nil || !emergency.isEmpty)
        if queueHead == queue.count {
            queue.removeAll(keepingCapacity: true)
            queueHead = 0
            if !needsRefill {
                pumpScheduled = false
                let waiters = idleWaiters
                idleWaiters.removeAll(keepingCapacity: true)
                queueLock.unlock()
                for waiter in waiters { waiter.resume() }
                return
            }
        }
        pumpYieldCountForTesting += 1
        queueLock.unlock()
        if needsRefill {
            Task.detached(priority: .userInitiated) { [self] in
                do { try refill() }
                catch {
                    // An interrupted file read leaves the unread cursor in place.
                    try? await Task.sleep(for: .milliseconds(200))
                }
                await drain()
            }
        } else {
            Task { @MainActor [weak self] in self?.drain() }
        }
    }

    @MainActor
    private func drain() {
        if source == nil { detachSource() }
        pumpInvocationsForTesting += 1
        var processed = 0
        while processed < Self.drainBatchSize {
            queueLock.lock()
            guard queueHead < queue.count else {
                queueLock.unlock()
                break
            }
            let record = queue[queueHead]!
            let item = record.item
            queue[queueHead] = nil
            queuedBytes -= record.bytes
            queueHead += 1
            if queueHead > 256, queueHead * 2 > queue.count {
                queue.removeFirst(queueHead)
                queueHead = 0
            }
            queueLock.unlock()

            processed += 1
            guard let source else { continue }
            switch item {
            case let .event(event):
                if source.needsQueuedTurnClaim(event) {
                    // Keep pumpScheduled set while the owner ledger is being
                    // switched. Later output stays in this FIFO until its
                    // durable correlator is ready.
                    Task { @MainActor [self, source] in
                        if await source.prepareQueuedTurnClaim(event) { source.apply(event) }
                        drain()
                    }
                    return
                }
                if case let .permissionRequestResolved(requestId, _) = event {
                    resolvedPermissionIDs.insert(requestId)
                }
                source.apply(event)
                if case .sessionResumed = event {
                    // Restore persisted queued IDs and query native admission
                    // before any cold executor output can reach the reducer.
                    Task { @MainActor [self, source] in
                        let attempt = await source.waitForQueuedAdmissionRestore()
                        drain()
                        await waitUntilIdle()
                        source.finishQueuedAdmissionRestore(attempt)
                    }
                    return
                }
            case let .permission(request):
                guard !resolvedPermissionIDs.contains(request.requestId) else { continue }
                source.enqueuePermission(request)
            case let .workflowProgress(originSessionId, taskId, runId, progress):
                source.applyWorkflowProgress(
                    originSessionId: originSessionId,
                    taskId: taskId,
                    runId: runId,
                    progress: progress
                )
            }
        }

        scheduleNextBatch()
    }
}
#endif
