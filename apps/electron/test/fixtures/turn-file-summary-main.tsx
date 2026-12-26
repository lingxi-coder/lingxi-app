import type { GitApi } from '../../src/shared/git';
import { Profiler, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Stage } from '../../src/renderer/components/Stage';
import { BetaTopBar } from '../../src/renderer/components/BetaDesktop';
import { RuntimeCenterInspector } from '../../src/renderer/components/RuntimeCenter';
import {
  closeRuntimeCenterItem,
  emptyRuntimeCenterState,
  openRuntimeCenterItem,
} from '../../src/renderer/bridge/runtimeCenterState';
import { emptyConversation } from '../../src/renderer/bridge/conversation';
import { emptyDesktopState } from '../../src/renderer/bridge/desktopState';
import type { UseBridge } from '../../src/renderer/bridge/bridgeTypes.js';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';
import { setLanguagePreference } from '../../src/renderer/i18n/useI18n';
import '../../src/renderer/global.css';
import '../../src/renderer/components/RuntimeCenter.css';

setLanguagePreference('en');

const snapshot = 'b8b00575-1199-41ae-a48b-63bb944c878d';
let undone = false;
let evicted = false;
const git: GitApi = {
  onChanged: () => () => {},
  async request(scope, request) {
    if (request.kind !== 'turnFiles' || scope.sessionId !== 'turn-review-fixture' || request.snapshot !== snapshot || request.ids.join() !== '0,1') throw new Error('Unexpected request');
    if (evicted) return { turnAction: 'unavailable' };
    if (location.search.includes('lost') && request.action === 'undo') {
      undone = true;
      throw new Error('lost reply');
    }
    if (location.search.includes('conflict') && request.action === 'undo') {
      undone = true;
      return { turnAction: 'conflict' };
    }
    if (location.search.includes('partial') && request.action === 'undo') return { turnAction: 'partial', paths: ['src/recover.ts'] };
    if (request.action === 'undo') undone = true;
    if (request.action === 'redo') undone = false;
    return { turnAction: undone ? 'redo' : 'undo' };
  },
};
Object.assign(window, { lingxi: { git } });

const files = ['apps/electron/src/renderer/components/Stage.tsx', 'apps/electron/src/renderer/global.css'].map((path, index) => ({
  path, snapshot, toolIds: [String(index)], additions: index ? 2 : 44, removals: index ? 0 : 10,
  diffs: [{ file_path: path, additions: index ? 2 : 44, removals: index ? 0 : 10, gutter_width: 2, truncated_rows: 0,
    rows: [{ kind: 'add' as const, line_no: 1, hunk: 0, segments: [{ text: index ? 'Historical stylesheet change' : 'Historical component change', class: 'plain' as const }] }] }],
}));
if (location.search.includes('large')) {
  const sample = files[0]!;
  const rows = Array.from({ length: 1200 }, (_, row) => ({ kind: 'add' as const, line_no: row + 1, hunk: Math.floor(row / 10),
    segments: [{ text: 'Review row ' + row + ' ' + '界'.repeat(row < 3 ? 300 : 2), class: 'plain' as const }] }));
  files.splice(0, files.length, ...Array.from({ length: 75 }, (_, file) => ({
    ...sample, path: 'example-' + file + '.ts', additions: 1200,
    diffs: Array.from({ length: 3 }, (_, edit) => ({ ...sample.diffs[0]!, file_path: 'file-' + file + '-edit-' + edit, rows, truncated_rows: 4 })),
  })));
}
function Fixture() {
  const [running, setRunning] = useState(false);
  const [runtimeCenter, setCenter] = useState(emptyRuntimeCenterState);
  const t = tokens(new URLSearchParams(location.search).has('dark'));
  const bridge = {
    runtimeCenter,
    conversation: { ...emptyConversation(), sessionKey: 'turn-review-fixture' },
    desktop: emptyDesktopState(),
    openRuntimeItem: item => setCenter(center => openRuntimeCenterItem(center, item)),
    closeRuntimeItem: item => setCenter(center => closeRuntimeCenterItem(center, item)),
    setRuntimeInspectorOpen: inspectorOpen => setCenter(center => ({ ...center, inspectorOpen })),
    setRuntimeCenterOverviewOpen: overviewOpen => setCenter(center => ({ ...center, overviewOpen })),
  } as UseBridge;
  return <Theme.Provider value={t}><div className="desktop-shell" style={{ display: 'flex', position: 'relative', height: '100vh', overflow: 'hidden', background: t.transcriptBg }}>
    <main style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <BetaTopBar bridge={bridge} runtimeCenterOpen={runtimeCenter.overviewOpen}
        onToggleRuntimeCenter={() => bridge.setRuntimeCenterOverviewOpen(!runtimeCenter.overviewOpen)} />
      {location.search.includes('evict') && <button id="toggle-turn" onClick={() => {
        if (running) evicted = true;
        setRunning(!running);
      }}>Toggle turn</button>}
      <Stage running={running} turnFileScope={{ projectPath: '/fixture', sessionId: 'turn-review-fixture' }} sessionKey="turn-review-fixture" liveItems={[{ type: 'meta', id: 'turn-1', dur: '', tokens: '', files }]}
        onReviewFiles={(id, changes, path) => bridge.openRuntimeItem({ kind: 'turn-review', id, files: changes, path })} />
    </main>
    <Profiler id="review" onRender={() => { (window as any).reviewCommits = ((window as any).reviewCommits ?? 0) + 1; }}>
      <RuntimeCenterInspector bridge={bridge} />
    </Profiler>
  </div></Theme.Provider>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
