import { useCallback, useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import type { NativeAudioApi } from '../bridge/lingxi';
import { tr } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';
import { Icon } from './Icon';

const DICTATION_WAVEFORM_SAMPLES = 160;

export function DictationRecorderBar({ audio, onCancel, onFinish, turnAction }: {
  audio: NativeAudioApi | undefined;
  onCancel(): void;
  onFinish(): void;
  turnAction?: ReactNode;
}) {
  const t = useT();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const levelsRef = useRef<Float32Array>(new Float32Array(DICTATION_WAVEFORM_SAMPLES));
  const frameRef = useRef<number | null>(null);

  const drawWaveform = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const width = Math.max(1, Math.floor(canvas.clientWidth));
    const height = Math.max(1, Math.floor(canvas.clientHeight));
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    const renderWidth = Math.floor(width * pixelRatio);
    const renderHeight = Math.floor(height * pixelRatio);
    if (canvas.width !== renderWidth || canvas.height !== renderHeight) {
      canvas.width = renderWidth;
      canvas.height = renderHeight;
    }
    const context = canvas.getContext('2d');
    if (!context) return;
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, width, height);
    context.lineWidth = 2.5;
    context.lineCap = 'round';

    const spacing = 7;
    const count = Math.max(1, Math.min(levelsRef.current.length, Math.floor(width / spacing)));
    const startX = (width - ((count - 1) * spacing)) / 2;
    const offset = levelsRef.current.length - count;
    for (let index = 0; index < count; index += 1) {
      const rawLevel = levelsRef.current[offset + index] ?? 0;
      const visibleLevel = rawLevel <= 0.004
        ? 0
        : Math.min(1, Math.sqrt((rawLevel - 0.004) / 0.12));
      const barHeight = 2.5 + (visibleLevel * Math.max(0, height - 8));
      const x = startX + (index * spacing);
      context.strokeStyle = visibleLevel > 0.02 ? t.text3 : t.text4;
      context.globalAlpha = visibleLevel > 0.02 ? 0.82 : 0.48;
      context.beginPath();
      context.moveTo(x, (height - barHeight) / 2);
      context.lineTo(x, (height + barHeight) / 2);
      context.stroke();
    }
    context.globalAlpha = 1;
  }, [t.text3, t.text4]);

  useEffect(() => {
    drawWaveform();
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(drawWaveform);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [drawWaveform]);

  useEffect(() => {
    if (!audio) return;
    const unsubscribe = audio.onEvent((event) => {
      if (event.type !== 'input_level' || event.owner.kind !== 'ui') return;
      const levels = levelsRef.current;
      levels.copyWithin(0, 1);
      levels[levels.length - 1] = event.level;
      if (frameRef.current !== null) return;
      frameRef.current = window.requestAnimationFrame(() => {
        frameRef.current = null;
        drawWaveform();
      });
    });
    return () => {
      unsubscribe();
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [audio, drawWaveform]);

  const actionStyle: CSSProperties = {
    width: 40,
    height: 40,
    flex: '0 0 40px',
    display: 'grid',
    placeItems: 'center',
    padding: 0,
    border: 0,
    borderRadius: '50%',
    background: t.surfaceHover,
    color: t.text,
    cursor: 'pointer',
  };

  return (
    <div role="group" aria-label={tr('desktop_chat_dictation_controls')} style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 48, padding: '0 8px 8px' }}>
      <button className="dictation-recorder-action" type="button" aria-label={tr('desktop_chat_cancel_dictation')} title={tr('desktop_chat_cancel_dictation')} onClick={onCancel} style={actionStyle}>
        <Icon name="x" size={16} color="currentColor" stroke={1.8} />
      </button>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={tr('desktop_chat_microphone_amplitude')}
        width={640}
        height={36}
        style={{ display: 'block', flex: '1 1 auto', width: '100%', minWidth: 0, height: 36 }}
      />
      <button className="dictation-recorder-action" type="button" aria-label={tr('desktop_chat_stop_dictation')} title={tr('desktop_chat_stop_dictation')} onClick={onFinish} style={actionStyle}>
        <span aria-hidden="true" style={{ width: 14, height: 14, borderRadius: 2, background: 'currentColor' }} />
      </button>
      {turnAction}
    </div>
  );
}
