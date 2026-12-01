import SwiftUI

/// The rows of a cloud live dataset, read page by page with `queryLive`: sort by one column, filter one column for a value, and load more.
/// The columns are the ones the service returns for this reader.
struct TeamLiveRecordsView: View {
    let table: LiveTable
    /// Sends one `queryLive` query and returns the reply.
    let read: ([String: Any]) async throws -> [String: Any]

    @State private var query = LiveQuery()
    @State private var filterColumn: String?
    @State private var filterText = ""
    @State private var records = LiveRecords()
    @State private var loading = false
    @State private var failure: LiveFailure?
    @State private var attempt = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            controls
            if let failure {
                Text(LocalizedStringKey(failure.messageKey)).foregroundStyle(.red)
                Button("common_retry") { attempt += 1 }
            }
            LazyVStack(alignment: .leading, spacing: 10) {
                ForEach(records.rows) { row in
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(row.cells, id: \.column) { cell in
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text(verbatim: cell.column).font(.caption).foregroundStyle(.secondary)
                                Text(verbatim: cell.value ?? "—").textSelection(.enabled)
                            }
                        }
                    }
                    .accessibilityElement(children: .combine)
                    Divider()
                }
            }
            if loading { ProgressView() }
            else if records.rows.isEmpty && failure == nil { Text("teams_live_no_rows").foregroundStyle(.secondary) }
            if records.hasMore && !loading {
                Button("teams_live_load_more") { Task { await more() } }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: Reload(query: query, attempt: attempt)) { await first() }
    }

    private struct Reload: Equatable {
        let query: LiveQuery
        let attempt: Int
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Picker("teams_live_sort", selection: $query.sort) {
                    Text("teams_live_sort_default").tag(String?.none)
                    ForEach(table.columns, id: \.name) { Text(verbatim: $0.name).tag(String?.some($0.name)) }
                }.pickerStyle(.menu)
                Picker("teams_live_direction", selection: $query.descending) {
                    Text("teams_live_ascending").tag(false)
                    Text("teams_live_descending").tag(true)
                }.pickerStyle(.segmented)
            }
            HStack {
                Picker("teams_live_filter", selection: $filterColumn) {
                    Text("teams_live_filter_none").tag(String?.none)
                    ForEach(table.columns, id: \.name) { Text(verbatim: $0.name).tag(String?.some($0.name)) }
                }.pickerStyle(.menu)
                if filterColumn != nil {
                    TextField("teams_live_filter_value", text: $filterText)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .submitLabel(.search).onSubmit(applyFilter)
                    Button("teams_live_apply", action: applyFilter).disabled(!draft.valid(in: table))
                }
            }
        }
        .onChange(of: filterColumn) { _, column in
            if column == nil { filterText = ""; applyFilter() }
        }
    }

    private var draft: LiveQuery {
        var next = query
        next.filterColumn = filterColumn
        next.filterText = filterText
        return next
    }

    private func applyFilter() {
        let next = draft
        if next.valid(in: table) { query = next }
    }

    private func first() async {
        records = LiveRecords()
        await page(after: nil)
    }

    private func more() async { await page(after: records.after) }

    private func page(after: [Any]?) async {
        loading = true
        failure = nil
        defer { if !Task.isCancelled { loading = false } }
        do {
            let reply = try await read(query.command(in: table, after: after))
            try Task.checkCancellation()
            var next = records
            try next.append(reply, table: table)
            records = next
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled { failure = LiveFailure(error) }
        }
    }
}
