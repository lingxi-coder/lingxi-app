import XCTest
import SwiftUI
import UIKit
@testable import LingxiCode

@MainActor
final class NativeAppearanceTests: XCTestCase {
    func testWorkspaceTextAndActionContrastInBothAppearances() {
        for dark in [false, true] {
            let traits = UITraitCollection(userInterfaceStyle: dark ? .dark : .light)
            let theme = DesignTokens.palette(dark: dark)
            func luminance(_ color: Color) -> CGFloat {
                var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
                let resolved = UIColor(color).resolvedColor(with: traits)
                XCTAssertTrue(resolved.getRed(&r, green: &g, blue: &b, alpha: &a))
                XCTAssertEqual(a, 1)
                func linear(_ v: CGFloat) -> CGFloat {
                    v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
                }
                return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
            }
            let inks = [theme.text, theme.text2, theme.text4, theme.danger] + Accents.all.map(\.color)
            for background in [theme.windowBg, theme.sidebarBg, theme.surfaceHover, theme.surfaceActive, theme.composerBg] {
                for ink in inks {
                    let a = luminance(ink), b = luminance(background)
                    XCTAssertGreaterThanOrEqual((max(a, b) + 0.05) / (min(a, b) + 0.05), 4.5)
                }
            }
        }
    }

    func testMessageSizeTracksAppearanceAndDynamicType() {
        struct Measure: View {
            @Environment(\.messageBodySize) var size
            var body: some View { Color.primary.frame(width: size, height: 1) }
        }
        let name = "NativeAppearanceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let app = AppState(defaults: defaults)
        func width(_ type: DynamicTypeSize) -> CGFloat {
            let view = Measure().modifier(NativeAppearancePreferences(app: app)).dynamicTypeSize(type)
            return ImageRenderer(content: view).uiImage?.size.width ?? 0
        }
        XCTAssertEqual(width(.large), 16)
        app.fontSize = 15
        XCTAssertEqual(width(.large), 15)
        XCTAssertEqual(AppState(defaults: defaults).fontSize, 15)
        app.fontSize = 19
        XCTAssertEqual(width(.large), 19)
        XCTAssertGreaterThan(width(.accessibility1), 19)
    }

    func testMessageMetricsScaleWithTheSelectedBodySize() {
        XCTAssertEqual((1...4).map { LXTypography.headingSize(level: $0, body: 16) }, [24, 20, 18, 16])
        XCTAssertEqual(LXTypography.codeSize(for: 13), 12)
        XCTAssertEqual(LXTypography.codeSize(for: 16), 14)
        XCTAssertEqual(LXTypography.codeSize(for: 19), 17)
        for size: CGFloat in [14, 16, 19, 28] {
            let lineHeight = UIFont.systemFont(ofSize: size).lineHeight + LXTypography.lineSpacing(for: size)
            XCTAssertEqual(lineHeight, size * 1.5, accuracy: 0.01)
        }
    }

    func testSettingsAndStatusLabelsGrowAtAccessibilitySizes() {
        func height<V: View>(_ content: V, _ size: DynamicTypeSize) -> CGFloat {
            let view = content
                .environment(\.theme, DesignTokens.light)
                .dynamicTypeSize(size)
                .frame(width: 300)
                .fixedSize(horizontal: false, vertical: true)
            return ImageRenderer(content: view).uiImage?.size.height ?? 0
        }

        let row = SettingsRow(icon: .plug, label: "Discord", sub: "Configured", value: "Enabled")
        let pill = Pill(text: "Running", color: DesignTokens.light.accent)
        let badge = TeamsUnreadBadge(count: 120)
        XCTAssertGreaterThanOrEqual(height(row, .large), 44)
        XCTAssertGreaterThan(height(row, .accessibility2), height(row, .large))
        XCTAssertGreaterThan(height(pill, .accessibility2), height(pill, .large))
        XCTAssertGreaterThan(height(badge, .accessibility2), height(badge, .large))
    }

    func testSystemAppearanceTracksTheEffectiveScheme() {
        let name = "NativeAppearanceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let app = AppState(defaults: defaults)
        XCTAssertEqual(app.themeRaw, "system")
        XCTAssertNil(app.colorScheme)
        app.systemIsDark = false
        XCTAssertFalse(app.palette.isDark)
        app.systemIsDark = true
        XCTAssertTrue(app.palette.isDark)
    }

    func testExplicitAppearancePersistsAndOverridesTheSystem() {
        let name = "NativeAppearanceTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let app = AppState(defaults: defaults)
        app.setTheme("light")
        app.systemIsDark = true
        XCTAssertFalse(app.isDark)
        XCTAssertEqual(app.colorScheme, .light)
        XCTAssertEqual(AppState(defaults: defaults).themeRaw, "light")
        app.setTheme("dark")
        app.systemIsDark = false
        XCTAssertTrue(app.isDark)
        XCTAssertEqual(app.colorScheme, .dark)
        app.setTheme("system")
        XCTAssertNil(app.colorScheme)
        XCTAssertFalse(app.isDark)
    }

    func testEverySharedIconHasAnAvailableSystemSymbol() {
        for icon in LXIconName.allCases {
            XCTAssertNotNil(UIImage(systemName: icon.systemName), icon.rawValue)
        }
    }
}
