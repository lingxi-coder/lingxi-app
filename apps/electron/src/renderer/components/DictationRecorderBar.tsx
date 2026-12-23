import type { CSSProperties, ReactNode } from 'react';
import type { NativeAudioApi } from '../bridge/lingxi';
import { tr } from '../i18n/locale';
import { useT } from '../theme/ThemeContext';
import { Icon } from './Icon';

import { DictationWaveform } from './DictationWaveform';

export function DictationRecorderBar({ audio, onCancel, onFinish, turnAction }: {
  audio: NativeAudioApi | undefined;
  onCancel(): void;
  onFinish(): void;
  turnAction?: ReactNode;
}) {
  const t = useT();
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
      <DictationWaveform audio={audio} />
      <button className="dictation-recorder-action" type="button" aria-label={tr('desktop_chat_stop_dictation')} title={tr('desktop_chat_stop_dictation')} onClick={onFinish} style={actionStyle}>
        <span aria-hidden="true" style={{ width: 14, height: 14, borderRadius: 2, background: 'currentColor' }} />
      </button>
      {turnAction}
    </div>
  );
}
