import { tr } from '../../i18n/locale';
import type { CSSProperties, ReactNode } from 'react';
import './SettingsScreen.css';
import { useT } from '../../theme/ThemeContext';
import { rowState, type SettingsSnapshot } from './useEngineSettings';
// Type-only: `EditableLayer` is a subtype of `Provenance` computed in
// `SettingsScreen.tsx`. `import type` is fully erased at compile time, so
// this does NOT create a runtime edge back to `SettingsScreen.tsx` (which
// imports page components that import THIS module at runtime) — only a
// real (non-type) import here would risk that cycle.
import type { EditableLayer } from './SettingsScreen';

/**
 * Where a setting's effective value lives. This is presentation vocabulary
 * only — these primitives render a badge, they do not decide which layer
 * wins. `managed` is not one more layer alongside the others: it means an
 * administrator pinned the value, so a row showing it must disable its
 * control. `device` values never go through engine-layer merging at all —
 * they live in the Electron store and always render as a fixed badge.
 */
export type Provenance = 'device' | 'user' | 'project' | 'local' | 'managed';

const PROVENANCE_LABELS: Record<Provenance, string> = {
  device: 'desktop_shell_device',
  user: 'settings_parity_user_layer',
  project: 'settings_parity_project_layer',
  local: 'settings_parity_local_layer',
  managed: 'desktop_shell_policy',
};

/** Total over `Provenance` — every value has a badge label, so callers can never get `undefined`. */
export function provenanceLabel(d: Provenance): string {
  return tr(PROVENANCE_LABELS[d]);
}

/**
 * 每一层「值落到哪、影响谁」的一句话。这是整套设置界面里唯一解释层含义的地方——
 * 三个裸标签（用户 / 项目 / 本地）本身什么都不说明，而它们的差别有真实后果：
 * `project` 层的文件随仓库提交，团队每个人都会拿到；`local` 层的同名文件被
 * gitignore（`.gitignore`），只在本机生效。一个人在「项目」层加一条
 * 权限规则，是在替整个团队做决定——今天界面上没有任何东西说过这件事。
 *
 * 刻意不写死具体路径：真实路径由引擎在 `files_json` 里逐层回传，界面显示的必须是
 * 那一个（见 `useEngineSettings.ts` 的 `projectDirFromSnapshot`）。这里只讲含义，
 * 于是这张表不会因为引擎换了配置目录而变成谎话。
 */
const PROVENANCE_DESCRIPTIONS: Record<Provenance, string> = {
  device: 'desktop_shell_device_desc',
  user: 'settings_parity_user_layer_desc',
  project: 'settings_parity_project_layer_desc',
  local: 'settings_parity_local_layer_desc',
  managed: 'settings_parity_managed_layer_desc',
};

/** Total over `Provenance`, for the same reason {@link provenanceLabel} is. */
export function provenanceDescription(d: Provenance): string {
  return tr(PROVENANCE_DESCRIPTIONS[d]);
}

// Cards are also mounted outside Settings by standalone page views.
export function settingsControlColors(t: ReturnType<typeof useT>): CSSProperties {
  return {
    '--settings-accent': t.accent,
    '--settings-text': t.text,
    '--settings-secondary': t.text2,
    '--settings-muted': t.text3,
    '--settings-selection': t.accentBg,
    '--settings-fill': t.sidebarBg,
    '--settings-segment': t.dark ? t.surfaceActive : t.surface,
    '--settings-divider': t.border,
  } as CSSProperties;
}

/** A group of settings rows: a rounded card whose rows are separated by hairlines inside it. */
export function Card({ title, children }: { title?: string; children: ReactNode }) {
  const t = useT();
  return (
    <div className="settings-group" style={{ ...settingsControlColors(t), marginBottom: '1.5rem' }}>
      {title && (
        <h2 style={{ fontSize: 'var(--ui-body-size)', fontWeight: 'var(--ui-semibold-weight)', color: t.text, marginBottom: '.5rem', overflowWrap: 'anywhere' }}>{title}</h2>
      )}
      <div className="settings-card" style={{
        border: `0.5px solid ${t.border}`, borderRadius: 12,
        background: t.surface, overflow: 'hidden',
      }}>
        {children}
      </div>
    </div>
  );
}

export function Row({
  title, desc, badge, align = 'start', children,
}: {
  title: ReactNode; desc?: ReactNode; badge?: ReactNode;
  align?: 'start' | 'center'; children: ReactNode;
}) {
  const t = useT();
  return (
    <div className="settings-row" style={{ alignItems: align === 'center' ? 'center' : 'flex-start' }}>
      <div className="settings-row-label">
        <div>
          <span style={{ fontSize: 'var(--ui-body-size)', fontWeight: 'var(--ui-medium-weight)', color: t.text }}>{title}</span>
          {badge}
        </div>
        {desc && (
          <div style={{ fontSize: 'var(--ui-label-size)', color: t.text3, marginTop: 2, lineHeight: 1.5, maxWidth: '68ch' }}>
            {desc}
          </div>
        )}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

/** Names the layer a row's effective value lives in. */
export function ProvenanceBadge({ destination }: { destination: Provenance }) {
  const t = useT();
  return (
    <span style={{
      fontSize: '.6875rem', letterSpacing: '.01em', padding: '2px 7px', borderRadius: 5,
      background: t.surfaceHover, color: t.text2, fontWeight: 500,
    }}>
      {provenanceLabel(destination)}
    </span>
  );
}

/** Shorthand for a policy-locked row: always the `managed` badge, never a plain layer name. */
export function LockedBadge() {
  return <ProvenanceBadge destination="managed" />;
}

/**
 * For a key whose effective value the engine merged across layers, there is
 * no single layer to name — `hooks` written in `user` and in `project`
 * resolves to both at once. `ProvenanceBadge` would have to pick one, and
 * picking one is false, so this badge says what actually happened instead.
 *
 * It is deliberately NOT a `Provenance` value: `merged` is not one more
 * layer, it is the absence of a single one. An expandable per-layer
 * breakdown would be a nicer answer; a badge that does not lie is the bar.
 */
export function MergedBadge() {
  const t = useT();
  return (
    <span
      title={tr('desktop_shell_merged_title')}
      style={{
        fontSize: '.6875rem', letterSpacing: '.01em', padding: '2px 7px', borderRadius: 5,
        background: t.surfaceHover, color: t.text2, fontWeight: 500,
      }}
    >
      {tr('settings_parity_merged_layers')}
    </span>
  );
}

/**
 * The row-level counterpart to [`MergedBadge`], for the same reason
 * `OverriddenNotice` exists: on a merged key, "你写在 X 层的值被 Y 层盖掉了"
 * is not what happened — nothing was overridden, the layers were combined —
 * so that notice must not render, and this says the true thing in its place.
 */
export function MergedNotice({ editingLayer }: { editingLayer: Provenance }) {
  const t = useT();
  return (
    <div style={{ marginTop: 6, fontSize: 12, color: t.text3 }}>
      {tr('desktop_shell_merged_notice', provenanceLabel(editingLayer))}
    </div>
  );
}

/**
 * The user layer is the lowest of the file layers, so "I set this here but
 * a higher layer's value wins" is the common case, not an edge case. This
 * reads as an explanation with a way to act, not as an error.
 */
export function OverriddenNotice({
  editingLayer, effectiveLayer, onJump,
}: { editingLayer: Provenance; effectiveLayer: Provenance; onJump(): void }) {
  const t = useT();
  return (
    <div style={{ marginTop: 6, fontSize: 12, color: t.warn }}>
      {tr('desktop_shell_overridden_notice', provenanceLabel(editingLayer), provenanceLabel(effectiveLayer))}
      <button
        type="button"
        onClick={onJump}
        style={{
          marginLeft: 6, background: 'none', border: 'none', padding: 0,
          color: t.link ?? t.accent, cursor: 'pointer', font: 'inherit', textDecoration: 'underline',
        }}
      >
        {tr('desktop_shell_jump_layer')}
      </button>
    </div>
  );
}

/**
 * Whether `layer` is one of the three tabs the layer switcher can actually
 * jump to — `OverriddenNotice.onJump`/`FieldProvenanceNotice` must not offer
 * to jump to `cli`/`managed`/`env`/`defaults`, which the shell has no tab
 * for. Moved here from `CustomProviders.tsx` (Task 18 fix round 1, Minor)
 * so every page that needs it — not just the one that happened to define it
 * first — imports one copy; `CustomProviders.tsx` re-exports it so its own
 * existing import sites (including the test file) keep working.
 */
export function isEditableLayer(layer: Provenance): layer is EditableLayer {
  return layer === 'user' || layer === 'project' || layer === 'local';
}

/**
 * The "does a write to `editingLayer` actually take effect" banner, factored
 * out of five near-identical copies (`CustomProviders`, `ToolsAgent`,
 * `Plugins`, `Hooks`, `Permissions` — Task 18 fix round 1, Minor). Renders
 * nothing for `unset`/`set-here`/`inherited`/`locked` — only `merged` and
 * `overridden` have anything to say here; `locked` is surfaced by the
 * caller disabling its own control, not by this notice.
 */
export function FieldProvenanceNotice({
  snapshot, fieldKey, editingLayer, onJumpToLayer, label = tr('desktop_shell_effective_layer'),
}: {
  snapshot: SettingsSnapshot | null;
  fieldKey: string;
  editingLayer: Provenance;
  onJumpToLayer(layer: EditableLayer): void;
  label?: string;
}) {
  const state = snapshot ? rowState(snapshot, fieldKey, editingLayer) : null;
  if (state?.kind === 'merged') {
    return <Row title={label} badge={<MergedBadge />} align="center"><MergedNotice editingLayer={editingLayer} /></Row>;
  }
  if (state?.kind === 'overridden') {
    return (
      <Row title={label} align="center">
        <OverriddenNotice
          editingLayer={editingLayer}
          effectiveLayer={state.by}
          onJump={() => { if (isEditableLayer(state.by)) onJumpToLayer(state.by); }}
        />
      </Row>
    );
  }
  return null;
}
