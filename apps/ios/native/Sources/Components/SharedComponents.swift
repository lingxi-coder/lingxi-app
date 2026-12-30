import SwiftUI

// MARK: - Semantic color blending
extension Color {
    /// Preserve dynamic appearance and contrast when blending semantic colors.
    func mix(with other: Color, amount: Double) -> Color {
        let first = UIColor(self)
        let second = UIColor(other)
        let fraction = max(0, min(1, amount))
        return Color(uiColor: UIColor { traits in
            var r1: CGFloat = 0, g1: CGFloat = 0, b1: CGFloat = 0, a1: CGFloat = 0
            var r2: CGFloat = 0, g2: CGFloat = 0, b2: CGFloat = 0, a2: CGFloat = 0
            first.resolvedColor(with: traits).getRed(&r1, green: &g1, blue: &b1, alpha: &a1)
            second.resolvedColor(with: traits).getRed(&r2, green: &g2, blue: &b2, alpha: &a2)
            return UIColor(
                red: r1 * fraction + r2 * (1 - fraction),
                green: g1 * fraction + g2 * (1 - fraction),
                blue: b1 * fraction + b2 * (1 - fraction),
                alpha: a1 * fraction + a2 * (1 - fraction)
            )
        })
    }

    func tint(_ amount: Double) -> Color {
        opacity(max(0, min(1, amount)))
    }
}

// MARK: - Pill (chip)
struct Pill: View {
    @Environment(\.theme) private var t
    let text: String
    var color: Color? = nil

    var body: some View {
        let fg = color ?? t.text3
        Text(text)
            .font(.caption.weight(.medium))
            .padding(.horizontal, 9).padding(.vertical, 3)
            .foregroundColor(fg)
            .background(color != nil ? color!.tint(0.16) : t.surface)
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6)
                .stroke(color != nil ? color!.tint(0.30) : t.border, lineWidth: 0.5))
    }
}

// MARK: - Native switch
private struct SettingsControlLabelKey: EnvironmentKey {
    static let defaultValue = ""
}

extension EnvironmentValues {
    var settingsControlLabel: String {
        get { self[SettingsControlLabelKey.self] }
        set { self[SettingsControlLabelKey.self] = newValue }
    }
}

struct LXToggle: View {
    @Environment(\.theme) private var t
    @Environment(\.settingsControlLabel) private var label
    @Binding var isOn: Bool

    var body: some View {
        Toggle(label, isOn: $isOn)
            .labelsHidden()
            .toggleStyle(.switch)
            .tint(t.accent)
            .fixedSize()
    }
}
