import { useT } from '../../theme/ThemeContext';

export function Toggle({ value, onChange, label, describedBy, disabled = false }: {
  value: boolean; onChange: (v: boolean) => void; label: string; describedBy?: string; disabled?: boolean;
}) {
  const t = useT();
  return (
    <button
      type="button"
      role="switch"
      className="settings-toggle"
      disabled={disabled}
      aria-checked={value}
      aria-label={label}
      aria-describedby={describedBy}
      onClick={() => onChange(!value)}
      style={{
        width: 'var(--settings-toggle-width, 38px)', height: 'var(--settings-toggle-height, 22px)',
        borderRadius: 99, border: 'none', cursor: disabled ? 'default' : 'pointer', padding: 0,
        background: `var(--settings-toggle-background, ${value ? t.accent : t.surfaceActive})`,
        position: 'relative', transition: 'background-color var(--settings-toggle-motion, 150ms)', flexShrink: 0,
      }}
    >
      <span
        style={{
          position: 'absolute', top: 'calc(50% - 9px)',
          insetInlineStart: value ? 'calc(100% - var(--settings-toggle-thumb-inset, 2px) - 18px)' : 'var(--settings-toggle-thumb-inset, 2px)',
          width: 18, height: 18, borderRadius: '50%', background: '#fff',
          transition: 'inset-inline-start var(--settings-toggle-motion, 150ms)', boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
          pointerEvents: 'none',
        }}
      />
    </button>
  );
}
