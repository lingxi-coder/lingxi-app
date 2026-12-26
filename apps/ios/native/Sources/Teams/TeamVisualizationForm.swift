import SwiftUI

struct TeamVisualizationForm: View {
    let table: String
    let target: VisualizationWriteTarget
    let proposed: [String: Any]
    let conflict: Bool
    let submit: ([String: Any]?) -> Void
    @State private var draft: [String: String] = [:]

    private var updates: [String: Any]? {
        if target.form != nil { return target.formUpdates(proposed: proposed, draft: draft) }
        var values: [String: Any] = [:]
        for (field, original) in proposed {
            guard let text = draft[field] else { values[field] = original; continue }
            guard let parsed = TeamDataValue.parse(text, like: original) else { return nil }
            values[field] = parsed
        }
        return values
    }

    private func input(_ field: VisualizationFormField) -> some View {
        let binding = Binding<String>(get: { target.text(field, proposed: proposed, draft: draft) },
                                      set: { draft[field.id] = $0 })
        return Section {
            if conflict, let current = target.before[field.id] {
                LabeledContent("teams_data_current", value: TeamDataValue.display(current)).foregroundStyle(.secondary)
            }
            if field.kind == .boolean {
                Picker(field.label, selection: binding) {
                    Text("—").tag("")
                    Text("common_yes").tag("true")
                    Text("common_no").tag("false")
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("teams.visualization.field." + field.id)
            } else {
                TextField(field.label, text: binding, axis: .vertical)
                    .keyboardType(field.kind == .string ? .default : .numbersAndPunctuation)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("teams.visualization.field." + field.id)
            }
        } header: {
            Text(verbatim: field.label + " · " + field.id).textCase(nil)
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                if conflict { Text("teams_visualization_conflict") }
                Section {
                    Text(verbatim: table).font(.headline)
                    if let record = target.fields["record"] as? String { Text(verbatim: record).font(.caption) }
                    if let partition = target.fields["partition"] as? String, partition != "default" {
                        Text(verbatim: partition).font(.caption)
                    }
                }
                if let fields = target.form {
                    ForEach(fields) { field in input(field) }
                    if fields.contains(where: { field in
                        guard let value = draft[field.id], !value.isEmpty else { return false }
                        return field.parse(value) == nil
                    }) { Text("teams_data_invalid_value").foregroundStyle(.secondary) }
                } else {
                    ForEach(proposed.keys.sorted(), id: \.self) { field in
                        Section {
                            if let current = target.before[field] {
                                LabeledContent("teams_data_current", value: TeamDataValue.display(current)).foregroundStyle(.secondary)
                            }
                            TextField(field, text: Binding(get: { draft[field] ?? TeamDataValue.display(proposed[field]) },
                                                           set: { draft[field] = $0 }), axis: .vertical)
                                .autocorrectionDisabled()
                                .accessibilityIdentifier("teams.visualization.field." + field)
                        } header: { Text(verbatim: field).textCase(nil) }
                    }
                    if updates == nil { Text("teams_data_invalid_value").foregroundStyle(.secondary) }
                }
            }
            .navigationTitle(target.fields["record"] == nil ? "teams_data_insert" : "teams_data_patch")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("common_cancel") { submit(nil) } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("common_save") { if let updates { submit(updates) } }
                        .disabled(updates == nil)
                        .accessibilityIdentifier("teams.visualization.save")
                }
            }
        }
    }
}
