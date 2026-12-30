import SwiftUI
import UniformTypeIdentifiers
import CryptoKit
import Foundation

/// A ShareLink keeps its current file pinned for the lifetime of the view.
final class RemoteFileExport: Sendable {
    let url: URL
    private let cache: RemoteExportCache

    fileprivate init(url: URL, cache: RemoteExportCache) {
        self.url = url
        self.cache = cache
    }

    deinit {
        let cache = cache, url = url
        Task { await cache.release(url) }
    }
}

/// Only verified files moved here are candidates. Uploads, resumable downloads
/// and their Rust sidecars live outside this directory and are never scanned.
actor RemoteExportCache {
    static let shared = RemoteExportCache(
        root: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("RemoteFiles/Exports", isDirectory: true)
    )
    private let root: URL
    private let manager = FileManager.default
    // FileManager can enumerate /var paths as /private/var. Pin the unique folder ID.
    private var active = Set<String>()

    init(root: URL) { self.root = root }

    func publish(_ staged: URL) throws -> RemoteFileExport {
        let folder = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let url = folder.appendingPathComponent(staged.lastPathComponent)
        try manager.createDirectory(at: folder, withIntermediateDirectories: true)
        do {
            try manager.moveItem(at: staged, to: url)
        } catch {
            try? manager.removeItem(at: folder)
            throw error
        }
        active.insert(folder.lastPathComponent)
        prune()
        return RemoteFileExport(url: url, cache: self)
    }

    fileprivate func release(_ url: URL) {
        // Allow an external share extension time to finish reading the URL.
        try? manager.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
        active.remove(url.deletingLastPathComponent().lastPathComponent)
    }

    func prune(now: Date = Date(), budget: Int = 512 * 1024 * 1024) {
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentModificationDateKey]
        guard let folders = try? manager.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isSymbolicLinkKey]) else { return }
        var copies: [(url: URL, date: Date, bytes: Int)] = []
        var total = 0
        for folder in folders {
            guard UUID(uuidString: folder.lastPathComponent) != nil,
                  (try? folder.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false,
                  let files = try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys)),
                  files.count == 1, let url = files.first,
                  let info = try? url.resourceValues(forKeys: keys), info.isRegularFile == true, info.isSymbolicLink == false,
                  let bytes = info.fileSize, let date = info.contentModificationDate else { continue }
            total += bytes
            if !active.contains(folder.lastPathComponent) { copies.append((url, date, bytes)) }
        }
        var count = copies.count + active.count
        for copy in copies.sorted(by: { $0.date < $1.date }) {
            let age = now.timeIntervalSince(copy.date)
            guard age >= 3600, age >= 7 * 86400 || total > budget || count > 128 else { break }
            do {
                try manager.removeItem(at: copy.url)
                // rmdir only removes empty directories, never new contents.
                _ = rmdir(copy.url.deletingLastPathComponent().path)
                total -= copy.bytes
                count -= 1
            } catch { continue }
        }
    }
}

#if canImport(harness_runtimeFFI)
/// Original-file transfers have a separate picker from camera/image compression.
@MainActor
struct RemoteFilesView: View {
    let ownerUID: String?
    let manager: RemoteControlManager
    let hostID: String
    let sessionID: String
    let enabled: Bool
    @State private var files: [RemoteFileFfi] = []
    @State private var picking = false
    @State private var expanded = false
    @State private var busy = false
    @State private var status = ""
    @State private var problem: String?
    @State private var selected: URL?
    @State private var prepared: RemoteFileFfi?
    @State private var transferID: String?
    @State private var total: UInt64 = 0
    @State private var committed: UInt64 = 0
    @State private var exported: RemoteFileExport?
    @State private var operation: Task<Void, Never>?

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Button("remote_file_upload") { picking = true }.disabled(!enabled || busy)
                    if selected != nil && !busy { Button("common_retry") { upload() }.disabled(!enabled) }
                    if busy { Button("common_cancel") { cancel() } }
                }
                if busy {
                    ProgressView(value: Double(committed), total: Double(max(total, 1)))
                    Text(status).font(.caption)
                    Text("\(committed.formatted()) / \(total.formatted()) B").font(.caption.monospacedDigit())
                }
                if let problem { Text(problem).font(.caption).foregroundStyle(.red).textSelection(.enabled) }
                ForEach(files, id: \.transferId) { file in
                    HStack {
                        Text(file.name).lineLimit(1)
                        Spacer()
                        Button("remote_file_attach") { send(file) }.disabled(!enabled || busy)
                        Button("remote_file_download") { download(file) }.disabled(!enabled || busy)
                    }.font(.caption)
                }
                if let exported { ShareLink(item: exported.url) { Label("remote_file_export", systemImage: "square.and.arrow.up") } }
                if !enabled { Text("remote_file_requires_webrtc").font(.caption).foregroundStyle(.secondary) }
            }.padding(.top, 8)
        } label: { Label("remote_files", systemImage: "doc") }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .fileImporter(isPresented: $picking, allowedContentTypes: [.data], allowsMultipleSelection: false) { result in
            guard !busy, enabled, case let .success(urls) = result, let url = urls.first else { return }
            busy = true; problem = nil; status = String(localized: "remote_file_preparing")
            operation = Task {
                var staged: URL?
                do {
                    let destination = try cacheRoot().appendingPathComponent(UUID().uuidString, isDirectory: true)
                    try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
                    staged = destination
                    let target = destination.appendingPathComponent(url.lastPathComponent)
                    let copy = Task.detached(priority: .utility) {
                        let scoped = url.startAccessingSecurityScopedResource()
                        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                        guard FileManager.default.createFile(atPath: target.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
                        let input = try FileHandle(forReadingFrom: url)
                        defer { try? input.close() }
                        let output = try FileHandle(forWritingTo: target)
                        defer { try? output.close() }
                        do {
                            while let bytes = try input.read(upToCount: 64 * 1024), !bytes.isEmpty {
                                try Task.checkCancellation()
                                try output.write(contentsOf: bytes)
                            }
                        } catch { try? FileManager.default.removeItem(at: destination); throw error }
                    }
                    try await withTaskCancellationHandler { try await copy.value } onCancel: { copy.cancel() }
                    try Task.checkCancellation()
                    _ = try client()
                    if let selected { try? FileManager.default.removeItem(at: selected.deletingLastPathComponent()) }
                    selected = target; prepared = nil; busy = false; upload()
                } catch {
                    if let staged { try? FileManager.default.removeItem(at: staged) }
                    problem = error.localizedDescription; busy = false
                }
            }
        }
        .onDisappear { operation?.cancel() }
        .task(id: enabled) { if enabled { await refresh() } }
        .task(id: transferID) {
            guard let id = transferID else { return }
            while !Task.isCancelled && busy {
                if let active = try? client() { committed = active.fileProgress(transferId: id) }
                try? await Task.sleep(for: .milliseconds(300))
            }
        }
    }
    private func client() throws -> IosRemoteControlClient {
        try Task.checkCancellation()
        guard let ownerUID, manager.connectionTicket(hostID: hostID, uid: ownerUID) != nil else { throw RemoteFfiError.NotConnected }
        return try manager.activeClient()
    }

    private func admitRequest() throws -> IosRemoteControlClient {
        guard let ownerUID, let ticket = manager.connectionTicket(hostID: hostID, uid: ownerUID) else { throw RemoteFfiError.NotConnected }
        return try manager.admitSessionRequest(hostID: hostID, uid: ownerUID, ticket: ticket)
    }
    private func cacheRoot() throws -> URL {
        let scope = "\(ownerUID ?? "")\0\(hostID)\0\(sessionID)"
        let key = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
        let root = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("RemoteFiles", isDirectory: true).appendingPathComponent(key, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }
    private func refresh() async {
        do {
            let active = try admitRequest()
            defer { manager.finishSessionRequest() }
            let result = try await active.listFiles(sessionId: sessionID)
            _ = try client()
            files = result
        }
        catch { problem = error.localizedDescription }
    }
    private func upload() {
        guard !busy, enabled, let selected else { return }
        guard let active = try? admitRequest() else { problem = String(localized: "remote_err_generic"); return }
        busy = true; problem = nil; committed = 0; status = String(localized: "remote_file_preparing")
        operation = Task {
            defer { busy = false; transferID = nil; manager.finishSessionRequest() }
            do {
                transferID = selected.path
                let file: RemoteFileFfi
                if let prepared { file = prepared }
                else { file = try await active.prepareFile(sessionId: sessionID, path: selected.path, name: selected.lastPathComponent); prepared = file }
                transferID = file.transferId; total = file.size; status = String(localized: "remote_file_uploading")
                let receipt = try await active.uploadFile(file: file, path: selected.path)
                _ = try client()
                files.removeAll { $0.transferId == receipt.transferId }; files.append(receipt)
                self.selected = nil; prepared = nil
                try? FileManager.default.removeItem(at: selected.deletingLastPathComponent())
            } catch { problem = error.localizedDescription }
        }
    }
    private func download(_ file: RemoteFileFfi) {
        guard !busy, enabled else { return }
        guard let active = try? admitRequest() else { problem = String(localized: "remote_err_generic"); return }
        busy = true; problem = nil; committed = 0; total = file.size; transferID = file.transferId
        operation = Task {
            status = String(localized: "remote_file_downloading")
            defer { busy = false; transferID = nil; manager.finishSessionRequest() }
            do {
                guard file.transferId.utf8.count == 32, file.transferId.allSatisfy({ $0.isHexDigit }),
                      !file.name.isEmpty, file.name == (file.name as NSString).lastPathComponent, file.name != ".", file.name != ".." else { throw CocoaError(.fileReadInvalidFileName) }
                let directory = try cacheRoot().appendingPathComponent(file.transferId, isDirectory: true)
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let path = directory.appendingPathComponent(file.name)
                _ = try await active.downloadFile(file: file, path: path.path)
                _ = try client()
                let item = try await RemoteExportCache.shared.publish(path)
                _ = try client()
                exported = item
            } catch { problem = error.localizedDescription }
        }
    }
    private func send(_ file: RemoteFileFfi) {
        guard !busy, enabled else { return }
        guard let active = try? admitRequest() else { problem = String(localized: "remote_err_generic"); return }
        busy = true
        operation = Task {
            defer { busy = false; manager.finishSessionRequest() }
            let route = AISharingRoute(remoteHost: hostID, model: "")
            guard await SafetyConsent.shared.request(route), ownerUID == manager.uid, !Task.isCancelled else { return }
            do { try await active.sendPromptWithFiles(sessionId: sessionID, text: file.name, images: [], fileRefs: [file.fileRef]) }
            catch { problem = error.localizedDescription }
        }
    }
    private func cancel() {
        operation?.cancel()
        // Keep the source selection so Retry can reuse its durable transfer id.
    }
}
#endif
