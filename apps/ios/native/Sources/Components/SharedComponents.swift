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
            .font(.footnote.weight(.medium))
            .foregroundStyle(fg)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(color?.opacity(0.08) ?? t.surface, in: .rect(cornerRadius: 8))
    }
}

/// The default prominent style uses white labels even when the active dark-mode
/// accent is pale. Use the paired surface color on enabled accent buttons.
private struct NativeAccentButton: ViewModifier {
    @Environment(\.theme) private var theme
    @Environment(\.isEnabled) private var enabled

    func body(content: Content) -> some View {
        content
            .buttonStyle(.borderedProminent)
            .tint(theme.accent)
            .foregroundStyle(enabled ? theme.windowBg : theme.text2)
    }
}

extension View {
    func accentButtonStyle() -> some View {
        modifier(NativeAccentButton())
    }
}

/// Highlight the entire custom row on touch-down. Native List rows use their system style.
struct InsetRowButtonStyle: ButtonStyle {
    @Environment(\.theme) private var theme
    var selected = false
    var cornerRadius: CGFloat = 12

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                configuration.isPressed ? theme.surfaceActive : (selected ? theme.selection : Color.clear),
                in: .rect(cornerRadius: cornerRadius)
            )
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
