import SwiftUI

private struct OpenLocalAppKey: EnvironmentKey {
    static let defaultValue: ((String) -> Void)? = nil
}

extension EnvironmentValues {
    /// Opens an app made in chat full screen; nil where nothing can open one.
    var openLocalApp: ((String) -> Void)? {
        get { self[OpenLocalAppKey.self] }
        set { self[OpenLocalAppKey.self] = newValue }
    }
}

/// A published app in the conversation: tap it to open the app.
struct LocalAppCard: View {
    let app: PublishedLocalApp

    var body: some View {
        if DistributionFeatures.localApps {
            LocalAppCardContent(app: app, library: LocalApps.library)
        } else {
            Text(verbatim: app.name).font(.subheadline).foregroundStyle(.secondary)
        }
    }
}

private struct LocalAppCardContent: View {
    @Environment(\.theme) private var t
    @Environment(\.openLocalApp) private var openLocalApp
    let app: PublishedLocalApp
    let library: UnifiedLocalApps

    @State private var exists: Bool?

    var body: some View {
        // Until the library answers, the app is assumed to be there.
        let openable = openLocalApp != nil && exists != false
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        Button { openLocalApp?(app.id) } label: {
            HStack(spacing: 12) {
                AppCover(name: app.name, category: "", size: 44)
                VStack(alignment: .leading, spacing: 2) {
                    Text(app.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(t.text)
                        .lineLimit(1)
                    if exists == false {
                        Text("chat_local_app_deleted").font(.footnote).foregroundStyle(t.text3)
                    } else if let summary = app.summary {
                        Text(verbatim: summary).font(.footnote).foregroundStyle(t.text3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 8)
                if openable {
                    Text("common_open")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(t.accent)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(t.accent.opacity(0.12), in: Capsule())
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(t.surface, in: shape)
            .overlay(shape.stroke(t.border, lineWidth: 0.5))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .disabled(!openable)
        // Asks again whenever the library changes.
        .task(id: library.records) { await library.refresh(); exists = library.record(app.id) != nil }
        .accessibilityIdentifier("conversation.local-app.\(app.id)")
    }
}
