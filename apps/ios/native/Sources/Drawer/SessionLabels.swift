import SwiftUI

extension RecentBucket {
    var title: String {
        switch self {
        case .pinned: String(localized: "drawer_recents_pinned")
        case .today: String(localized: "drawer_recents_today")
        case .yesterday: String(localized: "session_relative_yesterday")
        case .lastWeek: String(localized: "drawer_recents_week")
        case .earlier: String(localized: "drawer_recents_earlier")
        }
    }
}

extension SessionMode {
    var modeDescription: String {
        switch self {
        case .chat: String(localized: "session_mode_chat_description")
        case .code: String(localized: "session_mode_code_description")
        }
    }

    var title: String {
        switch self {
        case .chat: String(localized: "session_mode_chat")
        case .code: String(localized: "session_mode_code")
        }
    }

    /// The mode's identifying colour: accent for Chat, the teal accent for Code.
    func color(_ palette: Palette) -> Color {
        switch self {
        case .chat: palette.accent
        case .code: palette.accent3
        }
    }

    @ViewBuilder
    func glyph(_ palette: Palette, size: CGFloat) -> some View {
        LXIcon(name: self == .chat ? .message : .terminal, size: size, color: color(palette), stroke: 1.8)
            .frame(width: size + 4, height: size + 4)
    }
}
