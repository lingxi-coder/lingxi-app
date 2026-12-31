import SwiftUI

struct PersonalBotMarketReview: View {
    let install: PersonalBotMarketInstall

    var body: some View {
        Section {
            LabeledContent("local_bot_market_name", value: install.name)
            LabeledContent("local_bot_market_summary", value: install.summary)
        }
        PersonalBotMarketDetails(info: install.info, install: install)
        Section("local_bot_market_persona") { Text(verbatim: install.persona).textSelection(.enabled) }
        Section("local_bot_market_license") { file(install.licenseFile) }
        if !install.capabilities.isEmpty {
            Section("local_bot_market_capabilities") {
                ForEach(install.capabilities.indices, id: \.self) { index in
                    Text(verbatim: install.capabilities[index])
                }
            }
        }
        Section("local_bot_market_files") {
            ForEach(install.archive.files.keys.sorted(), id: \.self) { path in file(path) }
        }
    }

    private func file(_ path: String) -> some View {
        NavigationLink {
            MarketTextFile(name: path, install: install)
        } label: {
            Text(verbatim: path)
        }
    }
}

private struct MarketTextFile: View {
    let name: String
    let install: PersonalBotMarketInstall
    @State private var text: String?
    @State private var failed = false

    var body: some View {
        ScrollView {
            if failed || !install.isAuthorized {
                Text("local_bot_market_verify_failed").foregroundStyle(.red)
            } else if let text {
                Text(verbatim: text)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
            } else {
                ProgressView()
            }
        }
        .navigationTitle(Text(verbatim: name))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: name) {
            text = nil
            failed = false
            do {
                let preview = try await install.preview(name)
                try Task.checkCancellation()
                if install.isAuthorized { text = preview }
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
        .onDisappear { text = nil }
    }
}

struct PersonalBotMarketDetails: View {
    let info: PersonalBotMarketInfo
    var install: PersonalBotMarketInstall?

    var body: some View {
        Section("local_bot_market_source") {
            LabeledContent("bot_market_listing", value: info.listingId)
            LabeledContent("bot_market_release", value: info.versionId)
            LabeledContent("local_bot_market_version", value: info.version)
            LabeledContent("local_bot_market_license", value: info.license)
        }
        if !info.skills.isEmpty {
            Section("local_bot_market_skills") {
                ForEach(info.skills, id: \.name) { skill in
                    if let install {
                        NavigationLink {
                            MarketTextFile(name: "skills/\(skill.name)/SKILL.md", install: install)
                        } label: { Text(verbatim: skill.command) }
                    } else {
                        Text(verbatim: skill.command)
                    }
                }
            }
        }
        if !info.resources.isEmpty {
            Section("local_bot_market_resources") {
                ForEach(info.resources) { resource in
                    MarketResourceLabel(resource: resource)
                }
            }
        }
        if !info.examples.isEmpty {
            Section("local_bot_market_examples") {
                ForEach(info.examples.indices, id: \.self) { index in
                    HStack {
                        Text(verbatim: info.examples[index]).textSelection(.enabled)
                        Spacer()
                        Button("local_bot_delegate_copy", systemImage: "doc.on.doc") {
                            UIPasteboard.general.string = info.examples[index]
                        }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.borderless)
                    }
                }
            }
        }
    }
}

private struct MarketResourceLabel: View {
    let resource: PersonalBotMarketInfo.Resource

    var body: some View {
        LabeledContent {
            if resource.text == nil { Text("local_bot_market_unbound") }
            else { Text("local_bot_market_bound") }
        } label: {
            Text(verbatim: resource.id)
            if resource.required { Text("local_bot_market_required") }
            else { Text("local_bot_market_optional") }
        }
    }
}

struct PersonalBotMarketBindings: View {
    @Binding var grants: PersonalBotMarketInfo.GrantDraft

    var body: some View {
        Section {
            // Resource identity and order are fixed for this editor's manifest.
            ForEach(grants.resources.indices, id: \.self) { index in
                NavigationLink {
                    MarketResourceEditor(grants: $grants, index: index)
                } label: { MarketResourceLabel(resource: grants.resources[index]) }
            }
        } header: {
            Text("local_bot_market_resources")
        } footer: {
            Text("local_bot_market_resource_hint")
        }
    }
}

private struct MarketResourceEditor: View {
    @Binding var grants: PersonalBotMarketInfo.GrantDraft
    let index: Int

    var body: some View {
        let current = grants.resources[index]
        Form {
            Section {
                MarketResourceLabel(resource: current)
                TextField("local_bot_market_authorize", text: Binding(
                    get: { grants.resources[index].text ?? "" },
                    set: { grants.setText($0, at: index) }
                ), axis: .vertical)
                .lineLimit(4...14)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                if current.text != nil {
                    Button("local_bot_market_revoke", role: .destructive) { grants.setText("", at: index) }
                }
            } footer: {
                Text("local_bot_market_resource_hint")
            }
            if let error = grants.validationError { Text(error).foregroundStyle(.red) }
        }
        .navigationTitle(Text(verbatim: current.id))
        .navigationBarTitleDisplayMode(.inline)
    }
}
