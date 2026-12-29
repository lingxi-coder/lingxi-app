import SwiftUI
import UIKit

/// Content, scrim and menu share a clamped reveal distance. Drag updates have
/// no animation; only release and explicit open/close actions settle.
struct MainNavigationDrawer<Menu: View, Content: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var isOpen: Bool
    let persistent: Bool
    let covered: Bool
    let gesturesEnabled: Bool
    /// Called with `true` while any part of the menu is revealed (dragging or open), `false` when it is
    /// fully closed.
    let onRevealChange: (Bool) -> Void
    @ViewBuilder let menu: () -> Menu
    @ViewBuilder let content: () -> Content
    @GestureState private var drag = DrawerDrag()
    @AccessibilityFocusState private var menuFocused: Bool

    private var settlingAnimation: Animation? {
        reduceMotion ? nil : .snappy(duration: 0.3, extraBounce: 0)
    }

    var body: some View {
        GeometryReader { geometry in
            let width = persistent ? 232 : min(320, max(1, geometry.size.width - 56))
            let reveal = covered ? 0 : persistent ? width : min(max((isOpen ? width : 0) + drag.translation, 0), width)
            let progress = reveal / width

            ZStack(alignment: .leading) {
                content()
                    .padding(.leading, persistent && !covered ? width : 0)
                    .allowsHitTesting(persistent || reveal == 0)
                    .accessibilityHidden(!persistent && (isOpen || drag.direction == .horizontal))

                if !persistent && reveal > 0 {
                    Color.black.opacity(0.3 * progress)
                        .ignoresSafeArea()
                        .contentShape(Rectangle())
                        .onTapGesture { setOpen(false) }
                        .accessibilityHidden(true)
                }

                menu()
                    .frame(width: width, height: geometry.size.height)
                    .offset(x: reveal - width)
                    .opacity(reveal > 0 ? 1 : 0)
                    .allowsHitTesting(!covered && (persistent || isOpen) && drag.direction != .horizontal)
                    .disabled(drag.direction == .horizontal)
                    .accessibilityElement(children: .contain)
                    .accessibilityAddTraits(!persistent && (isOpen || drag.direction == .horizontal) ? .isModal : [])
                    .accessibilityFocused($menuFocused)
                    .accessibilityAction(.escape) { setOpen(false) }
                    .accessibilityHidden(reveal == 0)
            }
            .frame(width: geometry.size.width, height: geometry.size.height)
            .contentShape(Rectangle())
            // Simultaneous recognition preserves scrolling and row taps. Lock
            // intent once; vertical drags never become drawer drags.
            .simultaneousGesture(
                drawerGesture(width: width),
                including: !covered && !persistent && (gesturesEnabled || isOpen) ? .all : .subviews
            )
            .animation(settlingAnimation, value: isOpen)
            .animation(settlingAnimation, value: drag.direction == .horizontal)
            .onChange(of: !persistent && reveal > 0) { _, revealed in onRevealChange(revealed) }
        }
        .onChange(of: isOpen) { _, open in
            dismissKeyboard()
            menuFocused = open
        }
        .onDisappear { onRevealChange(false) }
    }

    private func drawerGesture(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .local)
            .updating($drag) { value, state, transaction in
                guard !covered, !persistent, gesturesEnabled || isOpen else { return }
                if state.direction == .undecided {
                    guard isOpen || value.startLocation.x <= 24 else {
                        state.direction = .ignored
                        return
                    }
                    let horizontal = abs(value.translation.width) > abs(value.translation.height) * 1.2
                    state.direction = horizontal ? .horizontal : .ignored
                }
                guard state.direction == .horizontal else { return }
                transaction.disablesAnimations = true
                state.translation = value.translation.width
            }
            .onEnded { value in
                guard !covered, !persistent, gesturesEnabled || isOpen,
                      abs(value.translation.width) > abs(value.translation.height) * 1.2,
                      isOpen || value.startLocation.x <= 24
                else { return }
                let projectedReveal = (isOpen ? width : 0) + value.predictedEndTranslation.width
                setOpen(projectedReveal > width / 2)
            }
    }

    private func setOpen(_ open: Bool) {
        dismissKeyboard()
        withAnimation(settlingAnimation) { isOpen = open }
    }

    private func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

private struct DrawerDrag {
    enum Direction { case undecided, horizontal, ignored }
    var direction: Direction = .undecided
    var translation: CGFloat = 0
}
