import SwiftUI
import UIKit

// MARK: - oklch → sRGB helper
//
// SwiftUI has no oklch color space. Every token below was converted from its
// original CSS `oklch(L C H)` value to sRGB (D65) using the standard
// OKLab→linear-sRGB matrix + sRGB gamma, then expressed via
// `Color(.sRGB, red:green:blue:opacity:)`. The original oklch string is kept
// in a trailing comment for traceability.

extension Color {
    /// Build an sRGB color. Values are pre-converted from oklch.
    init(srgb r: Double, _ g: Double, _ b: Double, _ a: Double = 1) {
        self.init(.sRGB, red: r, green: g, blue: b, opacity: a)
    }

    /// Runtime `oklch(L C H / a)` → sRGB. Unlike the pre-converted tokens above,
    /// the voice orb (OrbCanvas) computes colors on the fly — hue shifts, per-
    /// particle hues, gradient stops — so it needs a live OKLCH→sRGB conversion.
    /// `l` is 0…1 lightness (pass 0.85 for the prototype's `85%`), `c` chroma,
    /// `h` hue in degrees. Implements OKLab→linear-sRGB + the sRGB transfer fn.
    init(okl l: Double, _ c: Double, _ h: Double, _ alpha: Double = 1) {
        let hr = h * .pi / 180
        let a = c * cos(hr)
        let b = c * sin(hr)
        let l_ = l + 0.3963377774 * a + 0.2158037573 * b
        let m_ = l - 0.1055613458 * a - 0.0638541728 * b
        let s_ = l - 0.0894841775 * a - 1.2914855480 * b
        let lc = l_ * l_ * l_, mc = m_ * m_ * m_, sc = s_ * s_ * s_
        let rl =  4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc
        let gl = -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc
        let bl = -0.0041960863 * lc - 0.7034186147 * mc + 1.7076147010 * sc
        func enc(_ x: Double) -> Double {
            let v = max(0, min(1, x))
            return v <= 0.0031308 ? 12.92 * v : 1.055 * pow(v, 1 / 2.4) - 0.055
        }
        self.init(.sRGB, red: enc(rl), green: enc(gl), blue: enc(bl), opacity: alpha)
    }
}

/// A resolved palette for one appearance (dark or light).
/// Neutral workspace surfaces with native accessibility and presentation overrides.
struct Palette {
    let appBg: Color
    let windowBg: Color
    let sidebarBg: Color
    let surface: Color
    let surfaceHover: Color
    let surfaceActive: Color
    var selection: Color { accent.opacity(0.10) }
    let border: Color
    let borderStrong: Color
    let text: Color
    let text2: Color
    let text3: Color
    let text4: Color
    var accent: Color          // var → overridable by Appearance accent picker
    let accent2: Color
    let accent3: Color
    let ok: Color
    let composerBg: Color
    /// The radial ambient gradient painted behind the chat view.
    let ambient: LinearGradientStops

    // Status dots (shared across dark/light in the prototype)
    let statusConnected: Color   // oklch(70% 0.15 155)
    let statusIdle: Color        // == text4
    let statusTesting: Color     // oklch(75% 0.15 75)
    let statusError: Color       // oklch(65% 0.20 25)
    let danger: Color            // oklch(65% 0.20 25)

    // MARK: Diff + code rendering
    //
    /// Which appearance this palette is. `SyntaxPalette` needs the ramp and a
    /// segment's baked `rgb` is only usable on the dark ground it was resolved
    /// against, so the palette carries its own identity rather than making every
    /// call site read `@Environment(\.colorScheme)`.
    let isDark: Bool
    // Diff row/word backgrounds. These are deliberately NOT on the wire: the
    // terminal's blends are alpha-over-BLACK and are unreadable over a light
    // ground, so each client derives its own from `kind` / `emph`.
    let diffAddBg: Color
    let diffRemoveBg: Color
    let diffAddWordBg: Color
    let diffRemoveWordBg: Color
    let diffAddGutter: Color
    let diffRemoveGutter: Color

}

/// Helper carrying the ambient gradient color + the window bg fade target.
struct LinearGradientStops {
    let top: Color
    let bottom: Color
}

enum DesignTokens {
    static let dark = nativePalette(isDark: true)
    static let light = nativePalette(isDark: false)

    static func palette(dark isDark: Bool) -> Palette { isDark ? dark : light }

    // Keep system colors on elevated sheets and in Increase Contrast. Resolve
    // per trait collection, including views that outlive an appearance switch.
    static func tone(_ day: UInt32, _ night: UInt32, native: UIColor? = nil) -> Color {
        Color(uiColor: UIColor { traits in
            if let native, traits.accessibilityContrast == .high || traits.userInterfaceLevel == .elevated {
                return native.resolvedColor(with: traits)
            }
            let rgb = traits.userInterfaceStyle == .dark ? night : day
            return UIColor(red: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                           blue: CGFloat(rgb & 255) / 255, alpha: 1)
        })
    }

    private static func nativePalette(isDark: Bool) -> Palette {
        let muted = tone(0x636366, 0xB0B0B5, native: .secondaryLabel)
        let positive = tone(0x276A45, 0x8CDAA2, native: .systemGreen)
        let negative = tone(0xBA1A1A, 0xFF958E, native: .systemRed)
        return Palette(
            appBg: tone(0xF2F2F4, 0x272729, native: .systemGroupedBackground),
            windowBg: tone(0xFFFFFF, 0x1E1E20, native: .systemBackground),
            sidebarBg: tone(0xF8F8FA, 0x2B2B2D, native: .systemGroupedBackground),
            surface: tone(0xF8F8FA, 0x2C2C2E, native: .secondarySystemGroupedBackground),
            surfaceHover: tone(0xF2F2F4, 0x363638, native: .tertiarySystemFill),
            surfaceActive: tone(0xE5E5EA, 0x414144, native: .secondarySystemFill),
            border: tone(0xE1E1E5, 0x404043, native: .separator),
            borderStrong: tone(0x86868B, 0x919196, native: .opaqueSeparator),
            text: tone(0x1D1D1F, 0xF5F5F7, native: .label),
            text2: tone(0x515154, 0xC2C2C7, native: .secondaryLabel),
            text3: muted,
            text4: muted,
            accent: Accents.all[0].color,
            accent2: tone(0x5745A2, 0xC6B7FF, native: .systemPurple),
            accent3: tone(0x00696E, 0x80D5D9, native: .systemTeal),
            ok: positive,
            composerBg: tone(0xFFFFFF, 0x2C2C2E, native: .secondarySystemGroupedBackground),
            ambient: LinearGradientStops(top: .clear, bottom: .clear),
            statusConnected: positive,
            statusIdle: muted,
            statusTesting: tone(0x815500, 0xFFB95C, native: .systemOrange),
            statusError: negative,
            danger: negative,
            isDark: isDark,
            diffAddBg: Color.green.opacity(isDark ? 0.13 : 0.11),
            diffRemoveBg: Color.red.opacity(isDark ? 0.12 : 0.09),
            diffAddWordBg: Color.green.opacity(isDark ? 0.32 : 0.26),
            diffRemoveWordBg: Color.red.opacity(isDark ? 0.30 : 0.22),
            diffAddGutter: Color(uiColor: .systemGreen),
            diffRemoveGutter: Color(uiColor: .systemRed)
        )
    }
}

// MARK: - Accent options (Appearance screen) -------------------------------

/// The 6 accent swatches from the prototype's Appearance page.
struct AccentOption: Identifiable, Equatable {
    let id: String      // the original oklch string (used as the selection key)
    let name: String
    let color: Color
}

enum Accents {
    static let all: [AccentOption] = [
        .init(id: "oklch(70% 0.18 268)", name: String(localized: "settings_badge_default"), color: DesignTokens.tone(0x005CBD, 0x86BCFF)),
        .init(id: "oklch(70% 0.18 320)", name: String(localized: "settings_accent_rose"), color: DesignTokens.tone(0x9A405D, 0xFFB1C8)),
        .init(id: "oklch(72% 0.16 195)", name: String(localized: "settings_accent_cyan"), color: DesignTokens.tone(0x00696E, 0x80D5D9)),
        .init(id: "oklch(72% 0.16 155)", name: String(localized: "settings_accent_teal"), color: DesignTokens.tone(0x276A45, 0x8CDAA2)),
        .init(id: "oklch(74% 0.16 75)",  name: String(localized: "settings_accent_amber"), color: DesignTokens.tone(0x815500, 0xFFB95C)),
        .init(id: "oklch(70% 0.20 30)",  name: String(localized: "settings_accent_brick"), color: DesignTokens.tone(0xBA1A1A, 0xFFB4AB)),
    ]
    static func color(for id: String) -> Color {
        all.first(where: { $0.id == id })?.color ?? all[0].color
    }
}
