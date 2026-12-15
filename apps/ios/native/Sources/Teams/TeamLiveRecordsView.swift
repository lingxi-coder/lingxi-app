import SwiftUI

/// The rows of a cloud live dataset, read page by page with `queryLive`: sort by one column, filter one column for a value, and load more.
/// The columns are the ones the service returns for this reader.
struct TeamLiveRecordsView: View {
    let table: LiveTable
    /// Sends one `queryLive` query and returns the reply.
    let onRevoked: () -> Void
    let read: LivePages.Read

    @State private var query = LiveQuery()
    @State private var filterColumn: String?
    @State private var filterText = ""
    @State private var pages = LivePages()
    private var records: LiveRecords { pages.records }
    private var loading: Bool { pages.loading }
    private var failure: LiveFailure? { pages.failure }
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
                Button("teams_live_load_more") { pages.load(table: table, query: query, more: true, read: read) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: Reload(table: table, query: query, attempt: attempt)) {
            guard !Task.isCancelled else { return }
            pages.load(table: table, query: query, read: read)
        }
        .onChange(of: failure) { _, value in if value == .access { onRevoked() } }
        .onDisappear { pages.cancel() }
    }

    private struct Reload: Equatable {
        let table: LiveTable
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
}
