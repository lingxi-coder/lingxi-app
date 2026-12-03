import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { SessionUsageContext, SessionUsageRevision } from '@lingxi/bridge-client';
import { CommandResultPanel } from '../../src/renderer/components/CommandResultPanel';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';
import '../../src/renderer/global.css';
import '../../src/renderer/components/CommandResultPanel.css';
import '../../src/renderer/components/SlashCommandMenu.css';
const credential = new URLSearchParams(location.search).get('session');
const sessionId = '3e2a5b80-2281-43f1-8209-01c40d348611';
const model = 'example-model', profile = 'example';
const revision: SessionUsageRevision = { sessionId, model, profile, contentRevision: 'fixture-v2' };
const context: SessionUsageContext = {
  used: 650, capacity: 1000,
  categories: [{ kind: 'system_prompt', tokens: 250 }, { kind: 'messages', tokens: 400 }, { kind: 'free_space', tokens: 350 }],
};
const sample = JSON.stringify({
  schema: 'lingxi.session-usage.v1', sessionId, cwd: '/work/lingxi', model, profile, messages: 14, turns: 5, backend: 'Responses',
  input: 1500, output: 120, cacheRead: 1000, cacheWrite: 80, reasoning: 30, calls: 4, apiSeconds: 1.25, costUsd: 0.0173, incompletePricing: false,
  account: { id: 'only-this-account', generation: 2, scope: 'fixture', name: 'Work account', authKind: credential },
  ...(credential === 'oauth' ? { contextRevision: revision } : { context }),
});
let contextRequests = 0;
let weekRequests = 0;
const usageSource = {
  sessionId, title: 'Session report', version: '1.0.0',
  accountWeek: async (key: { id: string }) => {
    document.body.dataset.queried = key.id;
    document.body.dataset.weekRequests = String(++weekRequests);
    if (weekRequests > 1) return { status: 'needs_auth' } as const;
    return { usedPercent: 42, resetsAt: Date.now() + 60_000 };
  },
  loadContext: (requested: SessionUsageRevision) => {
    document.body.dataset.contextRequests = String(++contextRequests);
    document.body.dataset.contextRevision = JSON.stringify(requested);
    return new Promise<SessionUsageContext>(resolve => {
      document.addEventListener('fixture-context-ready', () => resolve(context), { once: true });
    });
  },
};
function Fixture() {
  const [open, setOpen] = useState(false);
  const palette = tokens(new URLSearchParams(location.search).get('theme') === 'dark');
  return <Theme.Provider value={palette}><main style={{ padding: 48, height: '100vh', boxSizing: 'border-box', background: palette.stageBg, color: palette.text }}>
    <button id="open" onClick={() => setOpen(true)}>Usage</button>
    <button id="outside" onClick={() => document.body.dataset.outsideClicked = 'true'}>Other action</button>
    <div id="composer" style={{ position: 'absolute', bottom: 24, left: 24, width: 'min(820px, calc(100% - 48px))' }}>
    <div id="prompt" role="textbox" contentEditable suppressContentEditableWarning tabIndex={0} style={{ minHeight: 100, border: `1px solid ${palette.border}`, borderRadius: 20, padding: 16 }}>Draft stays editable</div>
    {open && <CommandResultPanel usageSource={credential ? usageSource : undefined} item={{ type: 'command', id: 'usage', name: '/usage', isError: false, output: credential ? sample : 'Total cost: $3.88\nTotal duration (API): 1h 55m 27s\nTotal duration (wall): 6h 42m 42s\nTotal code changes: 947 lines added, 284 lines removed\ndeepseek-flash: 3.1m input, 308.0k output, 2.7m cache read\nA future metric without a colon\nvery-long-provider-model-name-over-32-characters: 500 input, 20 output' }} onClose={() => { setOpen(false); document.getElementById('prompt')?.focus(); }} onDismiss={() => setOpen(false)} />}
    </div>
  </main></Theme.Provider>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
