import SwiftUI

/// Computers, their live or last-known Bots, and remote conversations. The manager and its
/// uid-scoped snapshots belong to the app root; signed-out users can jump to Settings/Account.
struct BotsTab: View {
    @Environment(AppNavigationModel.self) private var navigation

    var body: some View {
        #if canImport(harness_runtimeFFI)
        RemoteControlView(openAccount: { navigation.showSettings(.account, origin: .bots) })
        #else
        NavigationStack {
            ContentUnavailableView {
                Label(AppTab.bots.title, systemImage: "desktopcomputer")
            } description: {
                Text("chat_engine_unavailable")
            }
            .navigationTitle(AppTab.bots.title)
            .mainDrawerToolbar(.bots)
        }
        #endif
    }
}
