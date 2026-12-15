// The Teams workspace (packages/teams) is themed through --teams-* variables with a light and a dark fallback of
// its own. The Desktop sets every one of them from its tokens, so the workspace follows the Desktop's appearance
// choice rather than the system's, and its colors are the Desktop's.

import type { Tokens } from './tokens';

const channels = (hex: string): [number, number, number] => [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];

/** `weight` of `from` and the rest of `to`, both `#rrggbb`. */
export function mixColors(from: string, to: string, weight: number): string {
  const [a, b] = [channels(from), channels(to)];
  return `#${a.map((value, index) => Math.round(value * weight + b[index]! * (1 - weight)).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The outline of a control (a button, a field, a card that is pressed): the text color weighed 55% against the surface
 * it sits on, which reads at 3:1 or more in both palettes where the Desktop's hairline `t.border` gives about 1.2:1. The
 * hairline stays the color of dividers and of frames that hold controls without being one. Teams and Bots outline their
 * controls alike.
 */
export const controlBorder = (t: Pick<Tokens, 'text' | 'surface'>): string => mixColors(t.text, t.surface, 0.55);

/**
 * The public variables of `packages/teams/workspace.css`, from a palette. Pairs that carry text meet 4.5:1 and
 * outlines and fills 3:1 against the surfaces they sit on, in both palettes (see teams-desktop.test.ts).
 */
export function teamsThemeVariables(t: Tokens): Record<string, string> {
  return {
    '--teams-bg': t.stageBg,
    // The Desktop's sidebar panel, which the workspace's sidebar sits on without a seam.
    '--teams-sidebar-bg': t.sidebarPanelBg,
    '--teams-surface': t.surface,
    '--teams-fg': t.text,
    // A selected row is the darkest surface text sits on; this is the muted text that still reads there.
    '--teams-muted': t.text3OnActive,
    // Outlines of controls need 3:1, which the Desktop's hairline border does not give; the hairline is for dividers.
    '--teams-border': controlBorder(t),
    '--teams-line': t.border,
    '--teams-hover': t.surfaceHover,
    '--teams-selected': mixColors(t.accent2, t.sidebarPanelBg, 0.10),
    '--teams-accent': t.accent2,
    '--teams-accent-fg': t.windowBg,
    '--teams-accent-text': t.accent2,
    '--teams-danger': t.danger,
    '--teams-badge-bg': t.danger,
    '--teams-badge-fg': t.windowBg,
    '--teams-online': t.ok,
    '--teams-focus': t.accent2,
    '--teams-font': 'var(--font-sans-default)',
  };
}
