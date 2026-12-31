import Foundation

/// Owns exactly one finite system grant. A late deadline or expiration callback
/// from an earlier grant must never stop a replacement worker.
@MainActor
final class MobileTeamBotWindow<Grant> {
    typealias Expire = @MainActor @Sendable () -> Void
    private var identifier: UUID?
    private var release: (() -> Void)?
    private var timer: Task<Void, Never>?
    var isOpen: Bool { release != nil }

    func begin(duration: Duration, acquire: (@escaping Expire) -> Grant?,
               end: @escaping (Grant) -> Void, expired: @escaping Expire) -> Bool {
        close()
        let id = UUID()
        identifier = id
        let expire: Expire = { [weak self] in
            guard let self, self.identifier == id else { return }
            let finish = self.takeRelease()
            expired()
            finish?()
        }
        guard let grant = acquire(expire) else {
            identifier = nil
            return false
        }
        guard identifier == id else {
            end(grant)
            return false
        }
        release = { end(grant) }
        timer = Task {
            do { try await Task.sleep(for: duration) } catch { return }
            expire()
        }
        return true
    }

    func close() { takeRelease()?() }

    private func takeRelease() -> (() -> Void)? {
        identifier = nil
        timer?.cancel()
        timer = nil
        let finish = release
        release = nil
        return finish
    }
}

extension MobileTeamBotWindow where Grant == Task<Void, Never> {
    /// The BGTask registrar cancels its handler on expiry. Do not leave a
    /// detached model call running if this window ends while awaiting a reply.
    func process(duration: Duration, stopped: @escaping @MainActor () -> Void,
                 work: @escaping @MainActor () async -> Void) async {
        guard !Task.isCancelled, !isOpen else { return }
        let task = Task {
            guard !Task.isCancelled else { return }
            await work()
        }
        guard begin(duration: duration, acquire: { _ in task }, end: { task in
            task.cancel()
            stopped()
        }, expired: {}) else { task.cancel(); return }
        let current = identifier
        defer { if identifier == current { close() } }
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
            Task { @MainActor [weak self] in
                if self?.identifier == current { self?.close() }
            }
        }
    }
}
