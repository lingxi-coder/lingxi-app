import FirebaseAuth
import SwiftUI

private final class ReportTransport: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    @MainActor static func submit(_ report: SafetyReport, owner: String?) async throws {
        guard !IsolatedSimulatorTesting.enabled,
              ["com.lingxi.code", "com.lingxi.code.full"].contains(Bundle.main.bundleIdentifier),
              owner == Auth.auth().currentUser?.uid else { throw URLError(.userAuthenticationRequired) }
        let token = try await Auth.auth().currentUser?.getIDToken()
        guard owner == Auth.auth().currentUser?.uid else { throw URLError(.userAuthenticationRequired) }
        let request = try report.request(token: token)
        let session = URLSession(configuration: .ephemeral, delegate: ReportTransport(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: request)
        try report.validate(data, response)
    }
}

struct SafetyReportSubject: Identifiable {
    let id = UUID()
    let kind: SafetyReport.Kind
    let reference: String
    var title: String { SafetyText.value("report." + kind.rawValue) }
}

struct SafetyReportButton: View {
    let kind: SafetyReport.Kind
    let reference: String
    @State private var selected: SafetyReportSubject?

    var body: some View {
        Button {
            selected = SafetyReportSubject(kind: kind, reference: reference)
        } label: {
            Label(SafetyText.value("report." + kind.rawValue), systemImage: "flag")
        }
        .buttonStyle(.borderless)
        .accessibilityIdentifier("safety.report." + kind.rawValue)
        .sheet(item: $selected) { SafetyReportPage(subject: $0) }
    }
}

struct SafetyReportPage: View {
    @Environment(\.dismiss) private var dismiss
    let subject: SafetyReportSubject
    @State private var owner = FirebaseAccount.shared.user?.uid
    @State private var reason = SafetyReport.Reason.harmful
    @State private var description = ""
    @State private var includeReference = false
    @State private var reportID = UUID()
    @State private var sending = false
    @State private var failed = false
    @State private var received = false

    private var details: String {
        let trimmed = description.trimmingCharacters(in: .whitespacesAndNewlines)
        return includeReference && !trimmed.isEmpty ? subject.reference + "\n" + trimmed : trimmed
    }

    private var report: SafetyReport? {
        SafetyReport(id: reportID, kind: subject.kind, reason: reason, details: details, anonymous: owner == nil)
    }

    var body: some View {
        NavigationStack {
            Form {
                if received {
                    Section {
                        Label(SafetyText.value("received"), systemImage: "checkmark.circle")
                        Text(verbatim: reportID.uuidString).font(.caption).textSelection(.enabled)
                    }
                } else {
                    Section {
                        Picker(SafetyText.value("reason"), selection: $reason) {
                            ForEach(SafetyReport.Reason.allCases, id: \.self) { item in
                                Text(SafetyText.value("reason." + item.rawValue)).tag(item)
                            }
                        }
                        TextField(SafetyText.value("details"), text: $description, axis: .vertical)
                            .lineLimit(4...12)
                        if !subject.reference.isEmpty {
                            Toggle(SafetyText.value("reference"), isOn: $includeReference)
                            Text(verbatim: subject.reference).font(.caption).textSelection(.enabled)
                        }
                        Text(verbatim: "\(details.utf16.count) / 2000").font(.caption).foregroundStyle(.secondary)
                    } footer: {
                        Text(SafetyText.value(owner == nil ? "reportAnonymous" : "reportSignedIn"))
                    }
                    if failed { Text(SafetyText.value("failed")).foregroundStyle(.red) }
                    Button(SafetyText.value("send")) {
                        guard let report, !sending else { return }
                        sending = true
                        Task {
                            defer { sending = false }
                            do {
                                try await ReportTransport.submit(report, owner: owner)
                                received = true
                            } catch { failed = true }
                        }
                    }
                    .disabled(report == nil || sending)
                    .accessibilityIdentifier("safety.report.submit")
                }
            }
            .disabled(sending)
            .interactiveDismissDisabled(sending)
            .navigationTitle(subject.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(received ? "common_close" : "common_cancel") { dismiss() }.disabled(sending)
                }
            }
            .onChange(of: details) { _, _ in changed() }
            .onChange(of: reason) { _, _ in changed() }
            .onChange(of: FirebaseAccount.shared.user?.uid) { _, uid in if uid != owner { dismiss() } }
        }
    }

    // A network retry may repeat the original ID only for the identical payload.
    private func changed() { reportID = UUID(); failed = false }
}
