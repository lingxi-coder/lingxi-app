import SwiftUI
import Observation
import UIKit

// MARK: - Theme environment
//
// Mirrors the prototype's `Theme` React context + `useT()` hook.
// `AppState` owns the user-facing toggles (theme, accent) and exposes a
// resolved `Palette`. We inject the palette through the SwiftUI environment so
// any view can read `@Environment(\.theme) var t` — the Swift analog of useT().

private struct ThemeKey: EnvironmentKey {
    static let defaultValue: Palette = DesignTokens.dark
}

/// Keep system glyph fallback and tracking for mixed-script text. Message sizes
/// already include Dynamic Type when read from the environment.
enum LXTypography {
    static let body = Font.callout
    static let defaultMessageSize: CGFloat = 16
    static let secondarySize: CGFloat = 14
    static let messageLeading: CGFloat = 1.5
    static let secondaryLeading: CGFloat = 20 / secondarySize

    static func codeSize(for size: CGFloat) -> CGFloat { max(12, size - 2) }

    static func headingSize(level: Int, body: CGFloat) -> CGFloat {
        switch level {
        case 1: body * 1.5
        case 2: body * 1.25
        case 3: body * 1.125
        default: body
        }
    }

    // SwiftUI adds lineSpacing to the font's existing line box.
    static func lineSpacing(for size: CGFloat, leading: CGFloat = messageLeading) -> CGFloat {
        max(0, size * leading - UIFont.systemFont(ofSize: size).lineHeight)
    }
}

private struct SecondaryTypography: ViewModifier {
    @ScaledMetric(relativeTo: .subheadline) private var size = LXTypography.secondarySize

    func body(content: Content) -> some View {
        content.font(.system(size: size))
            .lineSpacing(LXTypography.lineSpacing(for: size, leading: LXTypography.secondaryLeading))
    }
}

extension View {
    func secondaryTypography() -> some View {
        modifier(SecondaryTypography())
    }

    func messageTypography(size: CGFloat) -> some View {
        font(.system(size: size))
            .lineSpacing(LXTypography.lineSpacing(for: size))
    }
}

private struct MessageSizeKey: EnvironmentKey {
    static let defaultValue = LXTypography.defaultMessageSize
}

extension EnvironmentValues {
    var messageBodySize: CGFloat {
        get { self[MessageSizeKey.self] }
        set { self[MessageSizeKey.self] = newValue }
    }

    var theme: Palette {
        get { self[ThemeKey.self] }
        set { self[ThemeKey.self] = newValue }
    }
}

/// Global UI state persisted in `UserDefaults` and shared through the iOS 17
/// Observation environment. Keeping persistence here makes every mutation
/// synchronous and testable without coupling the model to a SwiftUI view.
@Observable
@MainActor
final class AppState {
    @ObservationIgnored private let defaults: UserDefaults

    var themeRaw: String { didSet { defaults.set(themeRaw, forKey: "theme") } }
    /// The selected accent oklch id (matches an `Accents.all` entry).
    var accentId: String { didSet { defaults.set(accentId, forKey: "accent") } }
    var density: String { didSet { defaults.set(density, forKey: "density") } }
    var fontSize: Double { didSet { defaults.set(fontSize, forKey: "fontSize") } }

    // MARK: First-run profile + onboarding (the prototype's `lx_settings` blob +
    // `lx_setup_done` flag). Persisted so the SetupWizard runs once and the
    // inline voice panel / drawer / settings can read the chosen names.
    /// The assistant's display and conversation name (default 灵犀).
    var assistantName: String { didSet { defaults.set(assistantName, forKey: "assistantName") } }
    /// How the assistant addresses the user (prototype `userName`).
    var userName: String { didSet { defaults.set(userName, forKey: "userName") } }
    /// Open FlowMode by default when entering voice (prototype `flowDefault`).
    var flowDefault: Bool { didSet { defaults.set(flowDefault, forKey: "flowDefault") } }
    /// Show the pop-up text input inside FlowMode (prototype `inputDialog`).
    var inputDialog: Bool { didSet { defaults.set(inputDialog, forKey: "inputDialog") } }
    /// Whether first-run setup is complete (prototype `lx_setup_done`).
    var setupDone: Bool { didSet { defaults.set(setupDone, forKey: "setupDone") } }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        themeRaw = defaults.string(forKey: "theme") ?? "system"
        accentId = defaults.string(forKey: "accent") ?? "oklch(70% 0.18 268)"
        density = defaults.string(forKey: "density") ?? "comfortable"
        fontSize = defaults.object(forKey: "fontSize") == nil ? Double(MessageSizeKey.defaultValue) : defaults.double(forKey: "fontSize")
        assistantName = defaults.string(forKey: "assistantName") ?? String(localized: "app_name")
        userName = defaults.string(forKey: "userName") ?? ""
        flowDefault = defaults.object(forKey: "flowDefault") == nil ? true : defaults.bool(forKey: "flowDefault")
        inputDialog = defaults.object(forKey: "inputDialog") == nil ? true : defaults.bool(forKey: "inputDialog")
        #if DEBUG
            // UI tests use real app navigation with a deterministic local
            // source. A separate override keeps the onboarding layout directly
            // testable without clearing the simulator's persisted preferences.
            let environment = ProcessInfo.processInfo.environment
            if environment["LINGXI_FORCE_ONBOARDING"] == "1" {
                setupDone = false
            } else {
                setupDone = environment["LINGXI_UI_TESTING"] == "1"
                    || defaults.bool(forKey: "setupDone")
            }
        #else
            setupDone = defaults.bool(forKey: "setupDone")
        #endif
    }

    /// Updated at the scene boundary so palette-dependent rendering (including
    /// code highlighting) follows the effective system appearance as well.
    var systemIsDark = UITraitCollection.current.userInterfaceStyle == .dark
    var isDark: Bool { themeRaw == "system" ? systemIsDark : themeRaw == "dark" }

    func setTheme(_ value: String) { themeRaw = value }
    func toggleTheme() { themeRaw = isDark ? "light" : "dark" }

    /// Resolved palette with the user's accent override applied.
    var palette: Palette {
        var p = DesignTokens.palette(dark: isDark)
        p.accent = Accents.color(for: accentId)
        return p
    }

    var colorScheme: ColorScheme? {
        switch themeRaw {
        case "light": .light
        case "dark": .dark
        default: nil
        }
    }
}

/// Apply accessibility preferences once at the scene boundary, including sheets.
struct NativeAppearancePreferences: ViewModifier {
    let app: AppState
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .body) private var scaledDefault = MessageSizeKey.defaultValue

    func body(content: Content) -> some View {
        let base = min(19, max(13, CGFloat(app.fontSize)))
        content
            .font(LXTypography.body)
            .environment(\.messageBodySize, base * scaledDefault / MessageSizeKey.defaultValue)
            .onChange(of: scheme, initial: true) { _, value in
                app.systemIsDark = value == .dark
            }
            .transaction { transaction in
                if reduceMotion {
                    transaction.animation = nil
                    transaction.disablesAnimations = true
                }
            }
    }
}
