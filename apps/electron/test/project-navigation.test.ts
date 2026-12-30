import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: typeof React }).React = React;

import { canResumePendingSession } from '../src/renderer/bridge/bridgeRuntimeState.js';
import { emptyConversation } from '../src/renderer/bridge/conversation.js';
import {
  BetaComposer,
  BetaSidebar,
  BetaTopBar,
  ContextSummaryPanel,
  DictationRecorderBar,
  clampSidebarWidth,
  composerGoalActive,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from '../src/renderer/components/BetaDesktop';
import { Theme } from '../src/renderer/theme/ThemeContext';
import { tokens } from '../src/renderer/theme/tokens';
import { tr } from '../src/renderer/i18n/locale';
import { defaultNativeAudioSnapshot } from '../src/shared/nativeAudio.js';
import {
  formatClockTime,
  formatRelativeSessionTime,
  formatSessionMetadata,
} from '../src/renderer/bridge/sessionPresentation';

const projectPath = '/Users/tester/Projects/LingXi-Next';
const pinnedProjectPath = '/Users/tester/Projects/MLPlatform';

function bridgeFixture() {
  // Keep the active session in the first five updated-sorted rows while
  // retaining a newer Session 5 than Session 4 for manual-order assertions.
  const sessionDays = [31, 2, 3, 4, 5, 1];
  const sessions = Array.from({ length: 6 }, (_, index) => ({
    uuid: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    title: `Session ${index + 1}`,
    modified_rfc3339: `2026-08-${String(sessionDays[index]).padStart(2, '0')}T00:00:00Z`,
    message_count: index + 1, mode: 'code',
    path: `/tmp/session-${index + 1}.jsonl`,
  }));
  return {
    bootstrap: {
      conversationSpaces: {
        activeMode: 'code', globalWorkspaces: { chat: '/tmp/global-chat', code: '/tmp/global-code' },
        projects: { [projectPath]: ['code'], [pinnedProjectPath]: ['code'] },
        navigation: { chat: { projectId: null }, code: { projectId: projectPath } },
        sessions: [
          ...sessions.map(session => ({ projectPath, projectId: projectPath, sessionId: session.uuid, mode: 'code' })),
          { projectPath: pinnedProjectPath, projectId: pinnedProjectPath, sessionId: '11111111-1111-4111-8111-111111111111', mode: 'code' },
        ], drafts: [],
      },
      settings: {
        version: 1,
        activeProject: projectPath,
        activeSession: { projectPath, sessionId: sessions[0]!.uuid },
        projects: [projectPath, pinnedProjectPath],
        pinnedSessions: [{
          projectPath: pinnedProjectPath,
          sessionId: '11111111-1111-4111-8111-111111111111',
          title: 'Pinned work',
          pinnedAt: '2026-08-26T00:00:00Z',
        }],
      },
      workspace: { path: projectPath, trusted: true },
      activeSession: { projectPath, sessionId: sessions[0]!.uuid },
      runtimes: [{ projectPath, sessionId: sessions[0]!.uuid, connection: { status: 'connected' }, turnActive: true, pendingInteractions: 0, pendingAskUserQuestions: 0 }],
      projectCatalogs: {
        [projectPath]: { sessions },
        [pinnedProjectPath]: { sessions: [] },
      },
      connection: { status: 'connected' },
      diagnostics: [],
    },
    // Deliberately disagree with the legacy desktop snapshot: the sidebar must
    // use bootstrap.activeSession as the visible transcript identity.
    desktop: { sessions, activeSessionId: sessions[1]?.uuid },
    connection: { status: 'connected' },
    connected: true,
    running: false,
    newSession: async () => undefined,
    addProject: async () => null,
    activateProject: async () => ({ path: projectPath, trusted: true }),
    removeProject: async () => undefined,
    openSession: async () => undefined,
    setSessionPinned: async () => undefined,
    listProjectSessions: async () => undefined,
    sessionRuntimeStatus: (sessionId: string) => sessionId === sessions[0]!.uuid
      ? { connection: { status: 'connected' }, turnActive: true, pendingInteractions: 0, pendingAskUserQuestions: 0 }
      : undefined,
  };
}

function openingTag(markup: string, marker: string): string {
  const markerIndex = markup.indexOf(marker);
  assert.ok(markerIndex >= 0, `missing markup marker: ${marker}`);
  const start = markup.lastIndexOf('<button', markerIndex);
  const end = markup.indexOf('>', markerIndex);
  assert.ok(start >= 0 && end > markerIndex, `missing button for marker: ${marker}`);
  return markup.slice(start, end + 1);
}

function composerBridgeFixture() {
  const bridge = bridgeFixture();
  // These composer tests assert the supported-audio UI. The production
  // default snapshot intentionally advertises no native audio operations,
  // which correctly hides both controls; model a host with usable system
  // recognition and speech instead of relying on that unsupported default.
  const audioSnapshot = defaultNativeAudioSnapshot();
  audioSnapshot.permissions.microphone = 'granted';
  audioSnapshot.permissions.speech = 'authorized';
  audioSnapshot.recognizerAvailable = true;
  audioSnapshot.localeTag = 'en-US';
  audioSnapshot.voices = [{ id: 'system:fixture', label: 'Fixture voice', languageTag: 'en-US', source: 'system', familyId: 'fixture', isDefault: true }];
  audioSnapshot.capabilities!.supported_operations = ['listen', 'speak'];
  return {
    ...bridge,
    conversation: emptyConversation(),
    activeSession: bridge.bootstrap.activeSession,
    audioSnapshot,
    audioRealtimeState: { phase: 'paused', detail: '实时会话已停止', generation: 0 },
    audioRealtimeCommand: async () => undefined,
    desktop: {
      ...bridge.desktop,
      models: [],
      modelDetails: [],
      currentModel: null,
      conversationControls: null,
      fastMode: false,
      permissionMode: 'default',
      slashCommands: [],
      tasks: {},
      taskOutput: {},
    },
    running: true,
    isCancelling: false,
    searchWorkspaceFiles: async () => ({ files: [], truncated: false }),
    setModel: async () => undefined,
    setReasoningSelection: async () => undefined,
    setFastMode: async () => undefined,
    setPermissionMode: async () => undefined,
    emitCommandOutput: () => undefined,
    beginLocalCommand: async () => undefined,
    runSlashCommand: async () => false,
    sendPrompt: async () => undefined,
    cancel: async () => undefined,
  };
}

test('dictation recording bar exposes live amplitude with separate cancel and finish actions', () => {
  const audio = {
    request: async () => ({ type: 'cancelled', snapshot: {} }),
    onEvent: () => () => undefined,
    executeEngineRequest: async () => ({ type: 'ok' }),
  };
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(DictationRecorderBar, {
      audio: audio as any,
      onCancel: () => undefined,
      onFinish: () => undefined,
    }),
  ));

  assert.match(markup, /aria-label="Cancel dictation"/);
  assert.match(markup, /aria-label="Live microphone amplitude"/);
  assert.match(markup, /aria-label="Stop dictation"/);
  assert.match(openingTag(markup, 'aria-label="Cancel dictation"'), /width:40px/);
  assert.match(openingTag(markup, 'aria-label="Stop dictation"'), /width:40px/);
});

test('desktop topbar keeps command and engine controls out of the chrome', () => {
  const bridge = {
    ...bridgeFixture(),
    usage: null,
    conversation: { sessionKey: 'session-a', summaries: [] },
    runtimeCenter: { inspectorOpen: false },
  };
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaTopBar, {
      bridge: bridge as any,
      runtimeCenterOpen: false,
      onToggleRuntimeCenter: () => undefined,
    }),
  ));

  assert.doesNotMatch(markup, /More chat actions|desktop-topbar-more|git-topbar/);
  assert.match(markup, /aria-label="Toggle pinned summary"/);
  assert.match(markup, /aria-label="Toggle right panel"/);
  assert.doesNotMatch(markup, /aria-label="Toggle theme"|aria-label="Open context summaries"/);
  assert.doesNotMatch(markup, /Open command palette|Open session status|Engine ready|>Commands</);
  assert.doesNotMatch(openingTag(markup, 'aria-label="Toggle pinned summary"'), /background:/);

  const css = readFileSync(join(import.meta.dirname, '../src/renderer/global.css'), 'utf8');
  assert.match(css, /\.desktop-topbar-action\s*\{[^}]*background:\s*transparent/s);
  assert.match(css, /\.desktop-topbar-action:focus-visible\s*\{[^}]*background:/s);
});

test('context summary panel selects one saved item and expands its full detail', () => {
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(ContextSummaryPanel, {
      summaries: [
        { id: 'summary-1', content: '## Provider routing\n\nKeep the OpenRouter key bound to the session.', messagesBefore: 24, messagesAfter: 6, bytesSaved: 8192 },
        { id: 'summary-2', content: '## Topbar polish\n\nUse transparent icon controls.', messagesBefore: 18, messagesAfter: 4, bytesSaved: 4096 },
      ],
      selectedId: 'summary-1',
      onSelect: () => undefined,
      onClose: () => undefined,
    }),
  ));

  assert.match(markup, /role="listbox"/);
  assert.equal((markup.match(/role="option"/g) ?? []).length, 2);
  assert.match(markup, /aria-selected="true"/);
  assert.match(markup, /Context summary/);
  assert.match(markup, /Provider routing/);
  assert.match(markup, /Keep the OpenRouter key bound to the session/);
});

test('pending sessions resume only after the matching project is trusted and connected', () => {
  const pending = { projectPath, sessionId: '11111111-1111-4111-8111-111111111111' };
  assert.equal(canResumePendingSession(pending, { path: projectPath, trusted: true }, { status: 'connected' }), true);
  assert.equal(canResumePendingSession(pending, { path: projectPath, trusted: false }, { status: 'connected' }), false);
  assert.equal(canResumePendingSession(pending, { path: '/different', trusted: true }, { status: 'connected' }), false);
  assert.equal(canResumePendingSession(pending, { path: projectPath, trusted: true }, { status: 'restarting' }), false);
});

test('sidebar renders global pins before projects and limits each project sessions to five', () => {
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaSidebar, { bridge: bridgeFixture() as any, onOpenSettings: () => undefined }),
  ));

  assert.ok(markup.indexOf('Pinned work') < markup.indexOf('id="projects-heading"'));
  const rail = markup.slice(markup.indexOf('aria-label="Main navigation"'), markup.indexOf('</nav>'));
  assert.match(rail, /class="desktop-rail-button desktop-rail-settings" aria-label="Settings"/);
  assert.ok(rail.indexOf('aria-label="Review changes"') < rail.indexOf('aria-label="Settings"'));
  assert.match(rail, /aria-label="Private chats"/);
  assert.match(rail, /aria-label="AI"/);
  assert.match(markup, /id="projects-heading"[^>]*>Projects<\/h2>/);
  assert.doesNotMatch(rail, /aria-label="Activity"/);
  assert.doesNotMatch(markup, /desktop-sidebar-footer/);
  assert.match(markup, /MLPlatform/);
  assert.match(markup, /LingXi-Next/);
  assert.match(markup, /Session 5/);
  assert.doesNotMatch(markup, /Session 6/);
  assert.match(markup, /Show more \(1\)/);
  assert.match(markup, /aria-label="Unpin Pinned work"/);
  assert.match(markup, /aria-expanded="true"/);
  assert.match(markup, /aria-label="Running"/);
  assert.match(markup, /aria-current="page" title="Session 1"/);
  assert.match(markup, /disabled/); // project actions remain independently guarded by project activity
});

test('the rail shows the selected model and its sign-in method just above the account button', () => {
  const rail = (currentModel: string | null, currentModelSource?: string, sessionLoading = false) => {
    const bridge = bridgeFixture();
    const markup = renderToStaticMarkup(React.createElement(
      Theme.Provider,
      { value: tokens(false) },
      React.createElement(BetaSidebar, {
        bridge: { ...bridge, sessionLoading, desktop: { ...bridge.desktop, currentModel, currentModelSource } } as any,
        onOpenSettings() {},
      }),
    ));
    return markup.slice(markup.indexOf('aria-label="Main navigation"'), markup.indexOf('</nav>'));
  };
  const subscription = rail('openai-chatgpt/gpt-6.3-astra');
  assert.match(subscription, /title="GPT 6.3 Astra · ChatGPT subscription"/);
  assert.match(subscription, /desktop-rail-model-brand[^]*?openai\.svg/);
  assert.ok(subscription.indexOf('desktop-rail-model') < subscription.indexOf('desktop-rail-settings'));
  assert.match(rail('openai/gpt-6.3-astra'), /title="GPT 6.3 Astra · API key"/);
  assert.match(rail('gemini/gemini-pro', 'openai/latest'), /title="Latest · Google Gemini"[^]*?gemini-color\.svg/);
  assert.match(rail('builtin/claude-sonnet'), /claude-color\.svg/);
  assert.match(rail('custom/my-model'), /title="My Model"/);
  assert.doesNotMatch(rail(null), /desktop-rail-model/);
  assert.doesNotMatch(rail('openai/gpt-6.3-astra', undefined, true), /desktop-rail-model/);
});

test('Datasets has its own sidebar and sits directly below Apps in the rail', () => {
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaSidebar, {
      bridge: bridgeFixture() as any,
      onOpenSettings() {},
      sidebarMode: 'apps',
      datasets: true,
      onOpenDatasets() {},
      modePanel: () => React.createElement('nav', { 'aria-label': 'App library' }),
    }),
  ));
  const rail = markup.slice(markup.indexOf('aria-label="Main navigation"'), markup.indexOf('</nav>'));
  const buttons = [...rail.slice(0, rail.indexOf('desktop-rail-divider')).matchAll(/<button[^>]*>/g)].map(match => match[0]);
  const [apps, datasets] = buttons.slice(-2);
  assert.match(apps, /aria-label="Apps"/);
  assert.doesNotMatch(apps, /aria-current/);
  assert.match(datasets, /aria-current="page" aria-label="Datasets"/);
  assert.match(markup, /class="desktop-page-sidebar"/);
  assert.doesNotMatch(markup, /aria-label="App library"/);
});

test('sidebar exposes a bounded drag handle for resizing', () => {
  assert.equal(clampSidebarWidth(SIDEBAR_MIN_WIDTH - 40), SIDEBAR_MIN_WIDTH);
  assert.equal(clampSidebarWidth(318), 318);
  assert.equal(clampSidebarWidth(SIDEBAR_MAX_WIDTH + 40), SIDEBAR_MAX_WIDTH);

  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaSidebar, { bridge: bridgeFixture() as any, onOpenSettings: () => undefined }),
  ));
  assert.match(markup, /role="separator"/);
  assert.match(markup, /aria-label="Resize sidebar"/);
  assert.match(markup, /aria-orientation="vertical"/);
  assert.match(markup, new RegExp(`aria-valuenow="${SIDEBAR_DEFAULT_WIDTH}"`));
  assert.match(markup, new RegExp(`aria-valuemin="${SIDEBAR_MIN_WIDTH}"`));
  assert.match(markup, new RegExp(`aria-valuemax="${SIDEBAR_MAX_WIDTH}"`));

  const source = readFileSync(join(process.cwd(), 'src/renderer/components/BetaDesktop.tsx'), 'utf8');
  assert.match(source, /setPointerCapture\(event\.pointerId\)/);
  assert.match(source, /onPointerMove=\{resizeSidebar\}/);
});

test('project rows omit the disclosure arrow and the active session matches Settings selection styling', () => {
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaSidebar, { bridge: bridgeFixture() as any, onOpenSettings: () => undefined }),
  ));
  const activeSessionTag = openingTag(markup, 'aria-current="page" title="Session 1"');
  const source = readFileSync(join(process.cwd(), 'src/renderer/components/BetaDesktop.tsx'), 'utf8');

  assert.doesNotMatch(source, /\{active \? <Icon name="chevron"[^\n]+rotate/);
  assert.ok(activeSessionTag.includes(`background:${tokens(true).surfaceActive}`));
});

test('a running session does not lock global project and session navigation', () => {
  const bridge = bridgeFixture();
  bridge.running = true;

  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaSidebar, { bridge: bridge as any, onOpenSettings: () => undefined }),
  ));

  for (const marker of [
    'class="sidebar-primary-action sidebar-new-chat"',
    'title="Pinned work\n/Users/tester/Projects/MLPlatform"',
    'aria-label="Add project"',
    'title="Session 1"',
  ]) {
    assert.doesNotMatch(openingTag(markup, marker), /\bdisabled\b/, `${marker} must remain interactive`);
  }
});

test('a running turn keeps drafting and local composer controls interactive', () => {
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaComposer, {
      bridge: composerBridgeFixture() as any,
      ready: true,
      onOpenSettings: () => undefined,
      onSetTheme: () => undefined,
      onOpenProviderSettings: () => undefined,
    }),
  ));
  const promptMarker = 'aria-label="Prompt"';
  const markerIndex = markup.indexOf(promptMarker);
  const promptStart = markup.lastIndexOf('<div', markerIndex);
  const promptEnd = markup.indexOf('>', markerIndex);
  assert.ok(markerIndex >= 0 && promptStart >= 0 && promptEnd > markerIndex);
  const promptTag = markup.slice(promptStart, promptEnd + 1);

  assert.match(promptTag, /contentEditable="true"/i);
  assert.match(promptTag, /aria-disabled="false"/);
  assert.doesNotMatch(markup, /aria-label="Attach files"/);
  for (const marker of ['aria-label="Add context"', 'aria-label="Start ordinary recording"']) {
    assert.doesNotMatch(openingTag(markup, marker), /\bdisabled\b/, `${marker} must remain interactive`);
  }
  assert.doesNotMatch(markup, /aria-label="Goal active"/);
  assert.doesNotMatch(openingTag(markup, 'aria-label="Stop current turn"'), /\bdisabled\b/);
  assert.match(markup, /class="composer-send-presence" data-visible="false" aria-hidden="true"/);
  assert.match(openingTag(markup, 'aria-label="Send pending message"'), /\bdisabled\b/);
  assert.match(openingTag(markup, 'aria-label="Send pending message"'), /tabindex="-1"/i);

  const source = readFileSync(join(process.cwd(), 'src/renderer/components/BetaDesktop.tsx'), 'utf8');
  const submitStart = source.indexOf('const submit = async');
  const submitEnd = source.indexOf('const chooseSlashCommand', submitStart);
  assert.ok(submitStart >= 0 && submitEnd > submitStart);
  assert.doesNotMatch(source.slice(submitStart, submitEnd), /if \(!ready \|\| bridge\.running\) return/);
});

test('composer keeps its idle input compact and aligns the primary action controls', () => {
  const bridge = composerBridgeFixture();
  bridge.running = false;
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaComposer, {
      bridge: bridge as any,
      ready: true,
      onOpenSettings: () => undefined,
      onSetTheme: () => undefined,
      onOpenProviderSettings: () => undefined,
    }),
  ));
  const promptMarker = 'aria-label="Prompt"';
  const promptIndex = markup.indexOf(promptMarker);
  const promptStart = markup.lastIndexOf('<div', promptIndex);
  const promptEnd = markup.indexOf('>', promptIndex);
  assert.ok(promptIndex >= 0 && promptStart >= 0 && promptEnd > promptIndex);
  const shared = readFileSync(new URL('../../../packages/chat-ui/composer-surface.css', import.meta.url), 'utf8');
  const desktop = readFileSync(new URL('../src/renderer/global.css', import.meta.url), 'utf8');
  assert.match(markup.slice(promptStart, promptEnd + 1), /\bcomposer-editor-control\b/);
  assert.match(shared, /\.composer-surface \.composer-editor-control\s*\{[^}]*min-block-size:\s*56px/);
  assert.match(shared, /\.composer-surface\s*\{[^}]*border-radius:\s*20px/);
  assert.match(openingTag(markup, 'aria-label="Send prompt"'), /class="composer-submit-button"/);
  assert.match(desktop, /\.composer-submit-button\s*\{[^}]*width:\s*40px[^}]*height:\s*40px[^}]*border-radius:\s*50%/);
  assert.match(markup, /class="composer-action-icon" data-action="send"/);
  assert.match(markup, /class="composer-action-icon" data-action="stop"/);

  for (const marker of ['aria-label="Start ordinary recording"', `aria-label="${tr('composer_flow_mode')}"`]) {
    const tag = openingTag(markup, marker);
    assert.match(tag, /width:40px/);
    assert.match(tag, /height:40px/);
    assert.match(tag, /border-radius:50%/);
  }

  const microphoneTag = openingTag(markup, 'aria-label="Start ordinary recording"');
  const flowTag = openingTag(markup, `aria-label="${tr('composer_flow_mode')}"`);
  assert.match(microphoneTag, /background:transparent/);
  assert.match(flowTag, /background:transparent/, 'the flow icon must use the same transparent treatment as the microphone');
  assert.doesNotMatch(flowTag, /box-shadow/, 'the flow icon must not restore the old circular halo');

  assert.doesNotMatch(markup, /aria-label="Goal active"/);
  assert.doesNotMatch(markup, /Enter to send/);
  assert.doesNotMatch(markup, /Goal mode enabled/);
});

test('composer hides an inactive goal and shows only an active goal status', () => {
  const userGoal = { type: 'narration', id: 'g1', role: 'user', text: '/goal ship the desktop' } as const;
  const cleared = { type: 'command', id: 'g2', name: '/goal', output: 'Goal cleared: ship the desktop', isError: false } as const;
  assert.equal(composerGoalActive([]), false);
  assert.equal(composerGoalActive([userGoal]), true);
  assert.equal(composerGoalActive([userGoal, cleared]), false);

  const bridge = composerBridgeFixture();
  bridge.running = false;
  (bridge as any).conversation = { items: [userGoal] };
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaComposer, {
      bridge: bridge as any,
      ready: true,
      onOpenSettings: () => undefined,
      onSetTheme: () => undefined,
      onOpenProviderSettings: () => undefined,
    }),
  ));
  assert.match(markup, /role="status" aria-label="Goal active"/);
  assert.match(markup, />Goal ready<\/span>/);
  assert.match(markup, /aria-label="Resume goal"/);
  assert.match(markup, /aria-label="Expand goal"/);
  assert.match(markup, /aria-label="Clear goal"/);
  assert.doesNotMatch(markup, /Toggle goal mode/);
});

test('each project row exposes a focused edit action routed to that project draft', () => {
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaSidebar, { bridge: bridgeFixture() as any, onOpenSettings: () => undefined }),
  ));

  assert.match(markup, /aria-label="Edit LingXi-Next"/);
  assert.match(markup, /aria-label="Edit MLPlatform"/);

  const source = readFileSync(join(process.cwd(), 'src/renderer/components/BetaDesktop.tsx'), 'utf8');
  assert.match(source, /bridge\.newSession\(projectPath\)/);
});

test('session navigation exposes immediate opening feedback instead of failing silently', () => {
  const source = readFileSync(join(process.cwd(), 'src/renderer/components/BetaDesktop.tsx'), 'utf8');
  assert.match(source, /tr\('desktop_chat_opening_session'\)/);
  assert.match(source, /aria-busy=\{opening/);
  assert.match(source, /setOpeningSessionKey/);
});

test('opening a session preserves its cached renderer runtime until the host responds', () => {
  const source = readFileSync(join(process.cwd(), 'src/renderer/bridge/useBridge.ts'), 'utf8');
  const appSource = readFileSync(join(process.cwd(), 'src/renderer/App.tsx'), 'utf8');
  const start = source.indexOf('const openSession = useCallback');
  const end = source.indexOf('const sessionRuntimeStatus', start);
  assert.ok(start >= 0 && end > start);
  const openSessionSource = source.slice(start, end);

  assert.doesNotMatch(openSessionSource, /setRuntimeStates/);
  assert.doesNotMatch(openSessionSource, /turnActiveRefs\.current\.set/);
  assert.doesNotMatch(openSessionSource, /removeRuntimeFromMaps\(sessionId, cancellingRefs/);
  assert.match(appSource, /: bridge\.activeSession\s+\? tr\('desktop_shell_empty_session'\)/);
});

test('session menus are hidden and closed while the active session is loading', () => {
  const source = readFileSync(join(process.cwd(), 'src/renderer/components/BetaDesktop.tsx'), 'utf8');

  const useBridgeSource = readFileSync(join(process.cwd(), 'src/renderer/bridge/useBridge.ts'), 'utf8');

  assert.match(source, /\{ready && permissionOpen && \(/);
  assert.match(source, /if \(ready\) return;\s+setPermissionOpen\(false\);/);

  // The child uses its own readiness. The main model control is NOT on `ready` — `ready` also demands a configured
  // provider, and this control is the way to configure one. It still must not
  // outlive the session it commands, and `bridge.connected` is what carries
  // that: `useBridge` defines it to exclude a session that is still loading, so
  // the last assertion is the half of the chain this file cannot see.
  assert.match(
    source,
    /const modelControlReady = sideChat \? ready : Boolean\(bridge\.hosted && !bridge\.loading && bridge\.connected && activeSessionId\);/,
  );
  assert.match(source, /\{modelControlReady && modelOpen && \(/);
  assert.match(
    source,
    /if \(modelControlReady\) return;\s+setModelOpen\(false\);\s+setModelSubmenu\(null\);/,
  );
  assert.match(useBridgeSource, /connected: !sessionLoading && connection\.status === 'connected',/);
});

test('session rows expose deterministic relative activity metadata', () => {
  const now = Date.parse('2026-08-26T12:00:00.000Z');
  assert.equal(formatRelativeSessionTime('2026-08-26T11:58:00.000Z', now), '2 minutes ago');
  assert.equal(formatRelativeSessionTime('not-a-date', now), 'just now');
  assert.equal(formatRelativeSessionTime('2026-08-26T12:05:00.000Z', now), 'just now');
  assert.equal(formatSessionMetadata('2026-08-26T11:58:00.000Z', 2, now), '2 minutes ago · 2 messages');
  assert.equal(formatSessionMetadata('2026-08-26T11:59:00.000Z', 1, now), '1 minute ago · 1 message');
});

test('message clocks render the 12-hour time of the local send instant', () => {
  // Built from LOCAL parts on purpose: the clock is a local wall time, so a
  // UTC literal would assert a different string in every timezone.
  const at = (hours: number, minutes: number) => new Date(2026, 7, 26, hours, minutes).getTime();
  assert.equal(formatClockTime(at(23, 35)), '11:35 PM');
  assert.equal(formatClockTime(at(0, 5)), '12:05 AM');
  assert.equal(formatClockTime(at(12, 0)), '12:00 PM');
  assert.equal(formatClockTime(at(9, 7)), '9:07 AM');
  assert.equal(formatClockTime(undefined), '');
  assert.equal(formatClockTime(Number.NaN), '');
});

test('sidebar renders activity metadata for normal and pinned sessions', () => {
  const markup = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaSidebar, { bridge: bridgeFixture() as any, onOpenSettings: () => undefined }),
  ));
  assert.match(markup, /message/);
  assert.match(markup, /Pinned work/);
  assert.match(markup, /MLPlatform · Unavailable/);
  assert.doesNotMatch(markup, /MLPlatform · just now · 0 messages/);
  assert.match(readFileSync(join(process.cwd(), 'src/renderer/components/BetaDesktop.tsx'), 'utf8'), /formatSessionMetadata/);
});

test('sidebar uses project groups and last update by default, with new sessions above the saved drag order', () => {
  const bridge = bridgeFixture();
  const sessions = bridge.bootstrap.projectCatalogs[projectPath]!.sessions;
  const savedOrder = [sessions[1]!.uuid, sessions[0]!.uuid, sessions[2]!.uuid];
  const newSession = { ...sessions[4]!, path: '', modified_rfc3339: '2026-08-01T00:00:00Z' };
  const renderIds = (testBridge: typeof bridge) => {
    const markup = renderToStaticMarkup(React.createElement(
      Theme.Provider, { value: tokens(true) },
      React.createElement(BetaSidebar, { bridge: testBridge as any, onOpenSettings: () => undefined }),
    ));
    return [...markup.matchAll(/data-session-id="([^"]+)"/g)].map((match) => match[1]);
  };
  const makeBridge = (
    chatSort: 'priority' | 'updated' | 'manual',
    rows: typeof sessions,
    organization: 'project' | 'list' = 'project',
  ) => {
    const testBridge = bridgeFixture();
    Object.assign(testBridge.bootstrap.settings, {
      pinnedSessions: [],
      sidebar: { organization, chatSort, manualSessionOrder: { [projectPath]: savedOrder } },
    });
    testBridge.bootstrap.projectCatalogs[projectPath]!.sessions = rows;
    return testBridge;
  };
  for (const chatSort of ['priority', 'updated', 'manual'] as const) {
    const testBridge = makeBridge(chatSort, [newSession, ...sessions.slice(0, 3)]);
    assert.equal(renderIds(testBridge)[0], newSession.uuid, `${chatSort} should put a new session first`);
  }
  const legacy = makeBridge('priority', sessions.slice(0, 3), 'list');
  legacy.bootstrap.activeSession.sessionId = sessions[1]!.uuid;
  assert.deepEqual(renderIds(legacy), [sessions[0]!.uuid, sessions[2]!.uuid, sessions[1]!.uuid],
    'legacy priority and inactive manual order do not override recent activity');
  const legacyMarkup = renderToStaticMarkup(React.createElement(
    Theme.Provider, { value: tokens(true) },
    React.createElement(BetaSidebar, { bridge: legacy as any, onOpenSettings: () => undefined }),
  ));
  assert.ok(legacyMarkup.includes(`id="project-sessions-${encodeURIComponent(projectPath)}"`));
  assert.match(legacyMarkup, /aria-label="Add project"/);
  assert.doesNotMatch(legacyMarkup, /Project sidebar options|projects-one-list/);

  const manualBridge = makeBridge('manual', sessions.slice(0, 3));
  assert.deepEqual(renderIds(manualBridge), savedOrder);

  // Catalog refreshes need not arrive in activity order; both additions precede
  // the saved rows, newest first, even though an older saved row is active.
  manualBridge.bootstrap.projectCatalogs[projectPath]!.sessions.push(sessions[3]!, sessions[4]!);
  const refreshedMarkup = renderToStaticMarkup(React.createElement(
    Theme.Provider, { value: tokens(true) },
    React.createElement(BetaSidebar, { bridge: manualBridge as any, onOpenSettings: () => undefined }),
  ));
  assert.deepEqual(
    [...refreshedMarkup.matchAll(/data-session-id="([^"]+)"/g)].map((match) => match[1]),
    [sessions[4]!.uuid, sessions[3]!.uuid, ...savedOrder],
  );
  assert.deepEqual(savedOrder, [sessions[1]!.uuid, sessions[0]!.uuid, sessions[2]!.uuid]);
});

test('standalone Chats use the same draft, activity and drag rules across workspace paths', () => {
  const bridge = bridgeFixture();
  const { projectCatalogs, conversationSpaces, settings } = bridge.bootstrap;
  const rows = projectCatalogs[projectPath]!.sessions.slice(0, 3);
  const draft = { ...rows[1]!, path: '' };
  Object.assign(conversationSpaces, {
    activeMode: 'chat', projects: {},
    sessions: rows.map(({ uuid }, index) => ({
      sessionId: uuid, projectId: null, mode: 'chat', projectPath: index === 2 ? '/moved' : '/tmp/global-chat',
    })),
  });
  Object.assign(projectCatalogs, {
    '/tmp/global-chat': { sessions: [rows[0], draft].map(row => ({ ...row, mode: 'chat' })) },
    '/moved': { sessions: [{ ...rows[2], mode: 'chat' }] },
  });
  const renderChats = () => {
    const markup = renderToStaticMarkup(React.createElement(
      Theme.Provider, { value: tokens(true) },
      React.createElement(BetaSidebar, { bridge: bridge as any, onOpenSettings: () => undefined }),
    ));
    assert.equal(markup.match(/data-session-reorderable="true"/g)?.length, 3);
    return [...markup.matchAll(/data-session-id="([^"]+)"/g)].map(match => match[1]);
  };
  assert.deepEqual(renderChats(), [draft.uuid, rows[0]!.uuid, rows[2]!.uuid]);
  Object.assign(settings, { sidebar: { organization: 'project', chatSort: 'manual', manualSessionOrder: {
    'global:chat': [rows[2]!.uuid, rows[0]!.uuid], 'global:code': [rows[0]!.uuid, rows[2]!.uuid],
  } } });
  assert.deepEqual(renderChats(), [draft.uuid, rows[2]!.uuid, rows[0]!.uuid]);
});

test('pinned metadata distinguishes loading from an unavailable catalog row', () => {
  const bridge = bridgeFixture();
  delete (bridge.bootstrap.projectCatalogs as Record<string, unknown>)[pinnedProjectPath];
  const loading = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaSidebar, { bridge: bridge as any, onOpenSettings: () => undefined }),
  ));
  assert.match(loading, /MLPlatform · Loading…/);

  (bridge.bootstrap.projectCatalogs as Record<string, unknown>)[pinnedProjectPath] = { sessions: [], error: 'missing' };
  const unavailable = renderToStaticMarkup(React.createElement(
    Theme.Provider,
    { value: tokens(true) },
    React.createElement(BetaSidebar, { bridge: bridge as any, onOpenSettings: () => undefined }),
  ));
  assert.match(unavailable, /MLPlatform · Unavailable/);
});

test('setup stays out of the transcript while project and provider controls remain available', () => {
  const desktopSource = readFileSync(join(process.cwd(), 'src/renderer/components/BetaDesktop.tsx'), 'utf8');
  const appSource = readFileSync(join(process.cwd(), 'src/renderer/App.tsx'), 'utf8');
  assert.doesNotMatch(desktopSource, /<SettingsSection title="Workspace">/);
  assert.doesNotMatch(desktopSource, /export function SetupCard/);
  assert.doesNotMatch(desktopSource, /Set up LingXi Code Beta/);
  assert.doesNotMatch(desktopSource, /Trust this project/);
  assert.doesNotMatch(desktopSource, /Complete setup/);
  assert.doesNotMatch(appSource, /<SetupCard/);
  assert.doesNotMatch(desktopSource, /setWorkspaceTrusted/);
  assert.doesNotMatch(readFileSync(join(process.cwd(), 'src/preload/index.ts'), 'utf8'), /lingxi:trust:set|setWorkspaceTrusted/);
  assert.doesNotMatch(readFileSync(join(process.cwd(), 'src/main/host.ts'), 'utf8'), /CH_TRUST_SET|lingxi:trust:set/);
  assert.match(desktopSource, /aria-label=\{tr\('desktop_chat_add_project'\)\}/);
  // The provider directory and account controls remain reachable through
  // Settings even though setup no longer occupies the conversation panel.
  const providers = readFileSync(join(process.cwd(), 'src/renderer/components/settings/pages/ProviderCredentials.tsx'), 'utf8');
  assert.match(providers, /<h2>\{tr\('provider_accounts_all_providers'\)\}<\/h2>/);
  assert.match(providers, /<h2>\{selectedProvider\.label\}<\/h2>/);
  assert.match(providers, /<ProviderAccounts\b/);
  assert.match(readFileSync(join(process.cwd(), 'src/renderer/components/settings/SettingsScreen.tsx'), 'utf8'), /'provider-credentials': ProviderCredentials/);
});

test('session interaction prompts are scoped to the main panel instead of covering global navigation', () => {
  const source = readFileSync(join(process.cwd(), 'src/renderer/App.tsx'), 'utf8');
  const mainStart = source.indexOf('<main ');
  const mainEnd = source.indexOf('</main>');
  assert.ok(mainStart >= 0 && mainEnd > mainStart);
  for (const prompt of ['<PermissionPrompt', '<ComputerAccessPrompt', '<AskUserQuestionPrompt']) {
    const promptIndex = source.indexOf(prompt);
    assert.ok(promptIndex > mainStart && promptIndex < mainEnd, `${prompt} must stay inside the session panel`);
  }
});

test('sidebar uses indeterminate progress for main turns and background agents', () => {
  for (const turnActive of [true, false]) {
    const bridge = bridgeFixture();
    bridge.sessionRuntimeStatus = () => ({ connection: { status: 'connected' }, turnActive, backgroundAgentsRunning: !turnActive, pendingInteractions: 0, pendingAskUserQuestions: 0 });
    const markup = renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(true) }, React.createElement(BetaSidebar, { bridge: bridge as any, onOpenSettings() {} })));
    assert.match(markup, /class="sidebar-session-progress" role="progressbar" aria-label="Running"/);
    assert.doesNotMatch(markup, /role="progressbar"[^>]*aria-valuenow/);
    assert.doesNotMatch(markup, /aria-label="Running" title="Running"/);
  }
});

test('space navigation remains available during a turn without changing the conversation mode', () => {
  const bridge = bridgeFixture() as any;
  bridge.running = true;
  for (const homeView of ['chats', 'projects'] as const) {
    const markup = renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(true) },
      React.createElement(BetaSidebar, {
        bridge, homePanel: React.createElement('div'), homeView,
        onHomeViewChange: () => undefined, onOpenSettings: () => undefined,
      })));
    const messages = openingTag(markup, 'aria-label="Private chats"');
    const ai = openingTag(markup, 'aria-label="AI"');
    assert.equal(messages.includes('aria-current="page"'), homeView === 'chats');
    assert.equal(ai.includes('aria-current="page"'), homeView === 'projects');
    assert.doesNotMatch(messages + ai, /disabled/);
    assert.equal(bridge.bootstrap.conversationSpaces.activeMode, 'code');
    assert.doesNotMatch(markup, /Next: Chat/);
  }
});

test('sidebar coalesces overlapping sources and staggered reads within one bootstrap revision', async () => {
  const { sidebarCatalogLoader } = await import('../src/renderer/bridge/bridgeRuntimeState.js');
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const calls: string[] = [];
  const load = sidebarCatalogLoader((path, scope) => {
    assert.equal(scope, 'current');
    calls.push(path);
    const request = Promise.withResolvers<void>();
    pending.set(path, request);
    return request.promise;
  });
  const paths = Array.from({ length: 6 }, (_, index) => '/project-' + index);
  const catalogs: Record<string, { sessions: [] }> = {};
  const render = () => load(1, catalogs, [...paths, ...paths, ...paths]);
  render();
  for (const path of paths) {
    catalogs[path] = { sessions: [] };
    pending.get(path)!.resolve();
    await Promise.resolve();
    render();
  }
  assert.deepEqual(calls, paths);
  load(2, catalogs, paths);
  assert.deepEqual(calls, paths);
  load(2, {}, ['/new']);
  const old = pending.get('/new')!;
  load(3, {}, ['/new']);
  old.resolve();
  await Promise.resolve();
  load(3, {}, ['/new']);
  assert.equal(calls.length, 8, 'a stale completion cannot release the new revision');
  pending.get('/new')!.reject(new Error('retry'));
  await Promise.resolve();
  load(3, {}, ['/new']);
  assert.equal(calls.length, 9);
  pending.get('/new')!.resolve();
});
