import SwiftUI

/// The text column also sets the native list separator inset, including at larger Dynamic Type sizes.
struct ConversationListRow<Avatar: View, Badges: View>: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.messageBodySize) private var bodySize
    let title: String
    let preview: ConversationPreview
    let time: String
    let unread: Bool
    var compact = false
    var attention = false
    @ViewBuilder let avatar: () -> Avatar
    @ViewBuilder let badges: () -> Badges

    var body: some View {
        let accessible = typeSize.isAccessibilitySize
        let columns = accessible ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6)) : AnyLayout(HStackLayout(spacing: compact ? 8 : 12))
        let headline = accessible ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
        let summary = accessible ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(alignment: .bottom, spacing: 8))
        columns {
            avatar().clipShape(Circle()).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                headline {
                    Text(verbatim: title)
                        .font((compact ? Font.footnote : .system(size: bodySize)).weight(unread ? .semibold : .medium))
                        .lineLimit(accessible ? nil : 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if !time.isEmpty {
                        Text(verbatim: time).font(compact ? .caption : .footnote).monospacedDigit().foregroundStyle(.secondary)
                            .fixedSize()
                    }
                }
                summary {
                    Group {
                        if compact { excerpt.font(.caption) }
                        else { excerpt.secondaryTypography() }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    badges().fixedSize(horizontal: true, vertical: false)
                }
            }
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
        }
        .padding(.vertical, 4)
        .frame(minHeight: compact ? 58 : 64)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var excerpt: some View {
        let accessible = typeSize.isAccessibilitySize
        return VStack(alignment: .leading, spacing: 0) {
            if let byline = preview.byline, !byline.isEmpty {
                Text(verbatim: byline)
                    .fontWeight(compact ? .medium : nil)
                    .lineLimit(accessible ? nil : 1)
            }
            let message = Text(verbatim: preview.text)
                .foregroundStyle(attention ? Color.primary : Color.secondary)
                .fontWeight(attention ? .semibold : nil)
            if accessible { message } else {
                message.lineLimit(preview.byline == nil ? 2 : 1, reservesSpace: true)
            }
        }
    }
}

struct ConversationRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.background(configuration.isPressed ? Color.primary.opacity(0.08) : .clear)
    }
}
