import { voiceFlowPresentation } from './voiceOverlayView.js';
import { useI18n } from '../../i18n/useI18n.js';
import type { VoiceFlowState } from '../../audio/flow/controller.js';
import { useT } from '../../theme/ThemeContext.js';
import { Icon } from '../Icon.js';
import { VoiceOrbCanvas } from './VoiceOrbCanvas.js';

export function VoiceFlowPanel({
  state,
  duplex = false,
  realtimeTurnBased = false,
  recordedTurn = false,
  onOrb,
  onClose,
}: {
  state: VoiceFlowState;
  duplex?: boolean;
  realtimeTurnBased?: boolean;
  recordedTurn?: boolean;
  onOrb(): void;
  onClose(): void;
}) {
  const t = useT();
  useI18n();
  const { view, detail, hint } = voiceFlowPresentation({ state, duplex, realtimeTurnBased, recordedTurn });

  return (
    <section
      role="group"
      aria-label={view.label}
      style={{
        position: 'relative',
        maxWidth: 980,
        height: 212,
        margin: '0 auto 12px',
        overflow: 'hidden',
        borderRadius: 26,
        border: `1px solid ${t.accentBorder}`,
        background: `linear-gradient(180deg, color-mix(in oklab, ${t.windowBg} 90%, black 10%) 0%, color-mix(in oklab, ${t.surface} 88%, ${t.windowBg} 12%) 100%)`,
        boxShadow: '0 18px 46px rgba(0,0,0,.18)',
      }}
    >
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          background: `radial-gradient(circle at 50% 48%, color-mix(in oklab, ${t.accent} 28%, transparent) 0%, transparent 60%)`,
          opacity: state.phase === 'failed' ? 0.4 : 0.75,
        }}
      />
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '15px 16px 0' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
          <span style={{ width: 8, height: 8, borderRadius: 999, background: state.phase === 'failed' ? t.danger : t.accent, boxShadow: `0 0 16px ${state.phase === 'failed' ? t.danger : t.accent}` }} />
          <div style={{ display: 'grid', gap: 2 }}>
            <span style={{ color: t.text, fontSize: 13, fontWeight: 650 }}>
              {view.title}
            </span>
            <span style={{ color: t.text3, fontSize: 11.5 }}>{view.status}</span>
          </div>
        </div>
        <button type="button" aria-label={view.closeLabel} title={view.closeLabel} onClick={onClose} style={{ width: 32, height: 32, display: 'grid', placeItems: 'center', borderRadius: 999, border: `1px solid ${t.border}`, background: t.surfaceHover, color: t.text3, cursor: 'pointer' }}>
          <Icon name="x" size={13} color="currentColor" stroke={1.9} />
        </button>
      </div>
      <div style={{ position: 'relative', display: 'grid', justifyItems: 'center', alignContent: 'center', gap: 10, paddingTop: 8 }}>
        <button
          type="button"
          onClick={onOrb}
          aria-label={view.orbLabel}
          disabled={!view.orbEnabled}
          title={view.orbLabel}
          style={{
            width: 138,
            height: 138,
            display: 'grid',
            placeItems: 'center',
            padding: 0,
            border: 0,
            borderRadius: 999,
            background: 'transparent',
            cursor: 'pointer',
          }}
        >
          <VoiceOrbCanvas phase={state.phase} size={124} />
        </button>
        <div
          role={state.phase === 'failed' ? 'alert' : 'status'}
          aria-live="polite"
          style={{
            maxWidth: 720,
            padding: '0 24px',
            textAlign: 'center',
            color: t.text2,
            fontSize: 12.5,
            lineHeight: 1.45,
            minHeight: 36,
          }}
        >
          {detail}
        </div>
      </div>
      <div style={{ position: 'absolute', left: 0, right: 0, bottom: 14, textAlign: 'center', color: t.text4, fontSize: 11 }}>
        {hint}
      </div>
    </section>
  );
}
