import SwiftUI
import UniformTypeIdentifiers

struct TeamBotDocumentsView: View {
    @Binding var documents: [TeamBotDocument]
    @State private var selection: TeamBotDocument?
    @State private var picking = false
    @State private var loading = false
    @State private var failed = false
    @State private var reading: Task<Void, Never>?

    var body: some View {
        Section {
            Text("bot_team_docs_hint").font(.footnote).foregroundStyle(.secondary)
            ForEach($documents) { $doc in
                VStack(alignment: .leading, spacing: 8) {
                    if let slot = doc.slot {
                        Text("bot_team_docs_required").font(.caption).foregroundStyle(.secondary)
                        Text(verbatim: slot)
                    } else {
                        TextField(LocalizedStringKey(doc.skill ? "local_bot_market_skill_name" : "bot_team_docs_name"), text: $doc.name)
                            .accessibilityIdentifier("bots.team.docName." + doc.id)
                    }
                    TextField(LocalizedStringKey(doc.skill ? "local_bot_market_skill_text" : "bot_team_docs_text"), text: $doc.text, axis: .vertical)
                        .lineLimit(2...7).accessibilityIdentifier("bots.team.docText." + doc.id)
                    HStack {
                        Button("bot_team_docs_import") {
                            selection = doc
                            picking = true
                        }.disabled(loading)
                        Spacer()
                        if doc.slot == nil {
                            Button("common_delete", role: .destructive) {
                                let id = doc.id
                                documents.removeAll { $0.id == id }
                            }.accessibilityIdentifier("bots.team.docRemove." + doc.id)
                        }
                    }.buttonStyle(.borderless)
                }
            }
            if loading { ProgressView() }
            if failed { Text("bot_team_docs_invalid").foregroundStyle(.red) }
            if documents.count < TeamBotDocument.countLimit {
                Button("bot_team_docs_file") { documents.append(TeamBotDocument()) }
                    .accessibilityIdentifier("bots.team.addFile")
                Button("bot_team_docs_skill") { documents.append(TeamBotDocument(skill: true)) }
                    .accessibilityIdentifier("bots.team.addSkill")
            }
        } header: { Text("bot_team_docs") }
          footer: {
              if !documents.isEmpty { Text("bot_team_docs_review") }
          }
          .fileImporter(isPresented: $picking, allowedContentTypes: [.text, .data]) { result in
              guard let selection else { return }
              loading = true
              failed = false
              reading = Task {
                  defer { loading = false }
                  do {
                      let url = try result.get()
                      let text = try await Task.detached { try BotFiles.teamText(url) }.value
                      guard !Task.isCancelled, let index = documents.firstIndex(of: selection) else { return }
                      documents[index].text = text
                      if JSText.isBlank(documents[index].name) { documents[index].name = url.lastPathComponent }
                  } catch { failed = true }
              }
          }
          .onDisappear { reading?.cancel() }
    }
}
