import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HostNotifier, NOTIFICATION_COPY, type DelegatedTask, type HostNotifierDeps } from '../src/main/notifications';
import { NotificationPresentations } from '../src/main/inbox/notificationPresentations';
import { nativeTr, setNativeLocale } from '../src/shared/nativeLocale';
import {
  DEFAULT_IDLE_NOTIF_THRESHOLD_MS,
  PERMISSION_PROMPT_NOTIFY_DELAY_MS,
  defaultNotificationPreferences,
  isKindEnabled,
  parseNotificationPreferences,
  type NotificationPreferences,
} from '../src/shared/notificationPreferences';
import type { SessionRef } from '../src/shared/settings';

const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const REF: SessionRef = { projectPath: '/tmp/project', sessionId: SESSION };

interface Harness {
  notifier: HostNotifier;
  shown: { title: string; body: string; ref?: SessionRef }[];
  /** Advance the fake clock and run every timer that comes due. */
  advance(ms: number): void;
  focus(focused: boolean): void;
  prefs(patch: Partial<NotificationPreferences>): void;
}

function harness(initial: Partial<NotificationPreferences> = {}, deps: Partial<HostNotifierDeps> = {}): Harness {
  const shown: { title: string; body: string; ref?: SessionRef }[] = [];
  let clock = 1_000_000;
  let focused = false;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  const notifier = new HostNotifier({
    show: (title, body, ref) => { shown.push({ title, body, ref }); },
    isWindowFocused: () => focused,
    now: () => clock,
    schedule: ((fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { at: clock + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as never,
    unschedule: ((handle: unknown) => { timers.delete(handle as number); }) as never,
    ...deps,
  });
  notifier.setPreferences({ ...defaultNotificationPreferences(), showPreviews: true, ...initial });

  return {
    notifier,
    shown,
    advance(ms) {
      const target = clock + ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of timers) if (entry[1].at <= target && (!due || entry[1].at < due[1].at)) due = entry;
        if (!due) break;
        timers.delete(due[0]);
        clock = due[1].at;
        due[1].fn();
      }
      clock = target;
    },
    focus(value) { focused = value; },
    prefs(patch) { notifier.setPreferences({ ...defaultNotificationPreferences(), showPreviews: true, ...initial, ...patch }); },
  };
}

// ── the gate can actually fire ───────────────────────────────────────────────
// Without this, every "nothing was shown" assertion below could pass because
// the harness never delivers anything at all.

test('idle_prompt fires once the threshold elapses with no interaction', () => {
  const h = harness();
  h.notifier.turnEnded(SESSION, REF);
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS - 1);
  assert.deepEqual(h.shown, [], 'nothing may fire before the threshold');
  h.advance(2);
  assert.equal(h.shown.length, 1);
  assert.equal(h.shown[0]?.title, NOTIFICATION_COPY.idleTitle);
  assert.deepEqual(h.shown[0]?.ref, REF, 'the notification must carry the ref its click restores');
});

test('a turn the host ran on its own arms no idle_prompt, and the next turn of the owner still does', () => {
  const h = harness();
  h.notifier.turnStarted(SESSION, REF);
  h.notifier.turnEnded(SESSION, REF, { idle: false });
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS * 4);
  assert.equal(h.shown.length, 0, 'nobody is waiting to come back to a task');
  h.notifier.turnStarted(SESSION, REF);
  h.notifier.turnEnded(SESSION, REF, { idle: true });
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS + 1);
  assert.equal(h.shown.length, 1);
  assert.equal(h.shown[0]?.title, NOTIFICATION_COPY.idleTitle);
});

test('a host turn that follows an owner\'s turn leaves no countdown running', () => {
  const h = harness();
  h.notifier.turnEnded(SESSION, REF);
  h.notifier.turnStarted(SESSION, REF);
  h.notifier.turnEnded(SESSION, REF, { idle: false });
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS * 4);
  assert.equal(h.shown.length, 0, 'one timer per session, and the last turn did not arm it');
});

// ── upstream `class See`'s fire-time re-check, clause by clause ──────────────

test('a turn ending does not itself notify — there is no "turn finished" notification', () => {
  const h = harness();
  h.notifier.turnEnded(SESSION, REF);
  h.advance(1_000);
  assert.deepEqual(h.shown, []);
});

test('coming back before the threshold suppresses idle_prompt', () => {
  const h = harness();
  h.notifier.turnEnded(SESSION, REF);
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS / 2);
  h.notifier.noteInteraction();
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS);
  assert.deepEqual(h.shown, []);
});

test('a new turn during the countdown suppresses idle_prompt', () => {
  const h = harness();
  h.notifier.turnEnded(SESSION, REF);
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS / 2);
  h.notifier.turnStarted(SESSION, REF);
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS * 2);
  assert.deepEqual(h.shown, []);
});

test('a dialog on screen at fire time suppresses idle_prompt', () => {
  const h = harness();
  h.notifier.turnEnded(SESSION, REF);
  h.notifier.setDialogsOnScreen(SESSION, 1, REF);
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS * 2);
  assert.deepEqual(h.shown, []);
});

test('a focused window suppresses idle_prompt', () => {
  const h = harness();
  h.focus(true);
  h.notifier.turnEnded(SESSION, REF);
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS * 2);
  assert.deepEqual(h.shown, []);
});

test('the configured threshold, not the default, is what is waited out', () => {
  const h = harness({ messageIdleNotifThresholdMs: 15_000 });
  h.notifier.turnEnded(SESSION, REF);
  h.advance(14_000);
  assert.deepEqual(h.shown, []);
  h.advance(2_000);
  assert.equal(h.shown.length, 1);
});

// ── permission_prompt: upstream's 6s arm/clear ───────────────────────────────

test('a permission answered inside 6s notifies nothing', () => {
  const h = harness();
  h.notifier.permissionRequested(SESSION, 7, 'Bash', REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS - 1_000);
  h.notifier.permissionSettled(SESSION, 7);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS * 4);
  assert.deepEqual(h.shown, []);
});

test('a permission left unanswered past 6s notifies, naming the tool', () => {
  const h = harness();
  h.notifier.permissionRequested(SESSION, 7, 'Bash', REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS + 1);
  assert.equal(h.shown.length, 1);
  assert.equal(h.shown[0]?.title, NOTIFICATION_COPY.permissionTitle);
  assert.match(h.shown[0]?.body ?? '', /Bash/);
});

test('two pending permissions each get their own timer', () => {
  const h = harness();
  h.notifier.permissionRequested(SESSION, 1, 'Bash', REF);
  h.notifier.permissionRequested(SESSION, 2, 'Write', REF);
  h.notifier.permissionSettled(SESSION, 1);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS + 1);
  assert.equal(h.shown.length, 1);
  assert.match(h.shown[0]?.body ?? '', /Write/);
});

// ── a Bot that needs its owner's answer for a task from another Bot ─────────

function inTask(task: { current: DelegatedTask | undefined }): Partial<HostNotifierDeps> {
  return { delegation: (sessionKey) => (sessionKey === SESSION ? task.current : undefined) };
}

test('a permission in a session that is doing a task says whose task it is, and still opens that session', () => {
  setNativeLocale('en');
  const h = harness({}, inTask({ current: { receiver: 'Bob', sender: 'Alice' } }));
  h.notifier.permissionRequested(SESSION, 7, 'Bash', REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS + 1);
  assert.equal(h.shown.length, 1, 'the one notification there already was, not another');
  assert.equal(h.shown[0]?.title, 'Bob needs your answer for a task from Alice');
  assert.equal(h.shown[0]?.body, 'It is waiting for your permission to use Bash.');
  assert.deepEqual(h.shown[0]?.ref, REF, 'a click shows the session that does the task');
});

test('a question in a session that is doing a task says whose task it is', () => {
  setNativeLocale('en');
  const h = harness({}, inTask({ current: { receiver: 'Bob', sender: 'Alice' } }));
  h.notifier.askUserQuestion(SESSION, 3, REF);
  h.notifier.askUserQuestion(SESSION, 3, REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS);
  assert.equal(h.shown.length, 1);
  assert.equal(h.shown[0]?.title, 'Bob needs your answer for a task from Alice');
  assert.equal(h.shown[0]?.body, 'It is waiting for your reply to a question.');
  assert.deepEqual(h.shown[0]?.ref, REF);
});

test('whose task it is, is read when the notification goes out, and a session that is doing none says what it always said', () => {
  setNativeLocale('en');
  const task: { current: DelegatedTask | undefined } = { current: undefined };
  const h = harness({}, inTask(task));
  h.notifier.permissionRequested(SESSION, 1, 'Bash', REF);
  task.current = { receiver: 'Bob', sender: 'Alice' };
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS + 1);
  assert.equal(h.shown[0]?.title, nativeTr('native_task_input_title', 'Bob', 'Alice'));
  task.current = undefined;
  h.notifier.permissionRequested(SESSION, 2, 'Write', REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS + 1);
  h.notifier.askUserQuestion(SESSION, 4, REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS);
  assert.equal(h.shown[1]?.title, NOTIFICATION_COPY.permissionTitle);
  assert.equal(h.shown[1]?.body, NOTIFICATION_COPY.permissionBody('Write'));
  assert.equal(h.shown[2]?.title, NOTIFICATION_COPY.idleTitle);
  assert.equal(h.shown[2]?.body, NOTIFICATION_COPY.idleBody);
});

test('the wording of a task is in every language, with the Bots in the places the language wants them', () => {
  for (const locale of ['zh-Hans', 'zh-Hant', 'en', 'ja', 'ko'] as const) {
    setNativeLocale(locale);
    const title = nativeTr('native_task_input_title', 'RECEIVER', 'SENDER');
    assert.ok(title.includes('RECEIVER') && title.includes('SENDER'), `${locale}: ${title}`);
    assert.ok(nativeTr('native_task_input_permission', 'TOOL').includes('TOOL'), locale);
    assert.ok(!nativeTr('native_task_input_question').startsWith('native_'), locale);
  }
  setNativeLocale('en');
});

// ── immediate kinds ──────────────────────────────────────────────────────────

test('a question remaining pending for six seconds notifies once per request', () => {
  const h = harness();
  h.notifier.askUserQuestion(SESSION, 3, REF);
  h.notifier.askUserQuestion(SESSION, 3, REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS);
  assert.equal(h.shown.length, 1);
});

test('a failure appears immediately and completions in the same five seconds produce one generic banner', () => {
  const h = harness();
  h.notifier.taskFinished(SESSION, 'task-1', 'Reindex the docs', false, REF);
  h.notifier.taskFinished(SESSION, 'task-2', undefined, true, REF);
  h.notifier.taskFinished(SESSION, 'task-3', 'private', false, REF);
  assert.deepEqual(h.shown.map(n=>n.title),[NOTIFICATION_COPY.failedTitle]);
  h.advance(5000);
  assert.deepEqual(h.shown.map(n=>n.body),[NOTIFICATION_COPY.failedBody,NOTIFICATION_COPY.completedBody]);
  h.notifier.taskFinished(SESSION, 'task-3', 'private', false, REF);
  h.advance(5000);
  assert.equal(h.shown.length,2);
});

test('current conversation stays inline, another focused conversation receives only an in-app banner', () => {
  const banners:string[]=[];
  let visible=true;
  const h=harness({}, {isConversationVisible:()=>visible,inApp:(_title,body)=>banners.push(body)});
  h.focus(true);
  h.notifier.permissionRequested(SESSION,7,'Bash',REF);
  h.advance(6000);
  assert.deepEqual(banners,[]);
  visible=false;
  h.notifier.askUserQuestion(SESSION,2,REF);
  h.notifier.questionSettled(SESSION,2);
  h.advance(6000);
  assert.deepEqual(banners,[]);
  h.notifier.permissionRequested(SESSION,8,'Write',REF);
  h.advance(6000);
  assert.equal(banners.length,1);
  assert.deepEqual(h.shown,[]);
});

test('queued permission and question alerts are fenced by exact settlement and session end', async () => {
  const presentations = new NotificationPresentations();
  const delivered = new Set<string>();
  const h = harness({}, {
    ledger: { has: id => delivered.has(id), remember: ids => { for (const id of ids) delivered.add(id); } },
    inApp: (title, body, ref, work) => {
      presentations.enqueue({ title, body, ref }, { ...work, expiresAt: Date.now() + 5000 });
    },
  });
  h.focus(true);
  h.notifier.permissionRequested(SESSION, 1, 'Bash', REF);
  h.notifier.askUserQuestion(SESSION, 2, REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS);
  h.notifier.permissionSettled(SESSION, 1);
  h.notifier.questionSettled(SESSION, 2);
  assert.equal(await presentations.next(1, () => true), null);
  assert.equal(delivered.size, 0);

  h.notifier.permissionRequested(SESSION, 1, 'Write', REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS);
  const claimed = await presentations.next(1, () => true);
  assert.ok(claimed?.presentationId);
  assert.equal(claimed.body, NOTIFICATION_COPY.permissionBody('Write'));
  h.notifier.sessionEnded(SESSION);
  assert.equal(presentations.acknowledge(1, claimed.presentationId), false);
  assert.equal(delivered.size, 0);

  h.notifier.permissionRequested(SESSION, 1, 'Search', REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS);
  const shown = await presentations.next(1, () => true);
  assert.ok(shown?.presentationId);
  assert.equal(presentations.acknowledge(1, shown.presentationId), true);
  assert.deepEqual([...delivered], [`local:${SESSION}:permission:1`]);
});

test('generic OS preview hides tool and Bot names', () => {
  const h=harness({showPreviews:false},inTask({current:{receiver:'Private Bot',sender:'Private Sender'}}));
  h.notifier.permissionRequested(SESSION,1,'Private Tool',REF);
  h.advance(6000);
  assert.deepEqual(h.shown,[{title:NOTIFICATION_COPY.permissionTitle,body:NOTIFICATION_COPY.idleBody,ref:REF}]);
});

// ── preference gates ─────────────────────────────────────────────────────────

test('the master switch silences every kind and disarms timers already counting', () => {
  const h = harness();
  h.notifier.turnEnded(SESSION, REF);
  h.notifier.permissionRequested(SESSION, 1, 'Bash', REF);
  h.prefs({ enabled: false });
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS * 4);
  h.notifier.askUserQuestion(SESSION, 1, REF);
  h.notifier.taskFinished(SESSION, 'task-1', 'x', false, REF);
  assert.deepEqual(h.shown, []);
});

test('inputNeededNotifEnabled gates permission prompts and questions but not idle', () => {
  const h = harness({ inputNeededNotifEnabled: false });
  h.notifier.permissionRequested(SESSION, 1, 'Bash', REF);
  h.notifier.askUserQuestion(SESSION, 2, REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS * 2);
  assert.deepEqual(h.shown, [], 'both input-needed kinds are off');
  h.notifier.turnEnded(SESSION, REF);
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS + 1);
  assert.equal(h.shown.length, 1, 'idle_prompt has its own gate and stays on');
});

test('taskCompleteNotifEnabled gates only finished tasks', () => {
  const h = harness({ taskCompleteNotifEnabled: false });
  h.notifier.taskFinished(SESSION, 'task-1', 'x', false, REF);
  assert.deepEqual(h.shown, []);
  h.notifier.askUserQuestion(SESSION, 1, REF);
  h.advance(PERMISSION_PROMPT_NOTIFY_DELAY_MS);
  assert.equal(h.shown.length, 1);
});

// ── scheduled runs: the two deliberate differences ───────────────────────────

test('a scheduled run notifies even with the window focused, but obeys its toggle', () => {
  const h = harness();
  h.focus(true);
  assert.equal(h.notifier.scheduledRun('t', 'b', REF), true);
  assert.equal(h.shown.length, 1);
  h.prefs({ scheduledRunNotifEnabled: false });
  assert.equal(h.notifier.scheduledRun('t', 'b', REF), false, 'a refused delivery must report false so the caller can keep its dedupe key');
  assert.equal(h.shown.length, 1);
});

// ── session teardown ─────────────────────────────────────────────────────────

test('ending the session disarms its pending timers', () => {
  const h = harness();
  h.notifier.turnEnded(SESSION, REF);
  h.notifier.permissionRequested(SESSION, 1, 'Bash', REF);
  h.notifier.sessionEnded(SESSION);
  h.advance(DEFAULT_IDLE_NOTIF_THRESHOLD_MS * 4);
  assert.deepEqual(h.shown, []);
});

// ── the preferences module itself ────────────────────────────────────────────

test('a malformed preference falls back to its default rather than silencing the gate', () => {
  const parsed = parseNotificationPreferences({ enabled: 'yes', inputNeededNotifEnabled: null, messageIdleNotifThresholdMs: 'soon' });
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.inputNeededNotifEnabled, true);
  assert.equal(parsed.messageIdleNotifThresholdMs, DEFAULT_IDLE_NOTIF_THRESHOLD_MS);
});

test('the idle threshold is clamped, not trusted', () => {
  assert.equal(parseNotificationPreferences({ messageIdleNotifThresholdMs: 1 }).messageIdleNotifThresholdMs, 5_000);
  assert.equal(parseNotificationPreferences({ messageIdleNotifThresholdMs: 1e12 }).messageIdleNotifThresholdMs, 3_600_000);
});

test('isKindEnabled maps every kind to a gate', () => {
  const off = { ...defaultNotificationPreferences(), enabled: false };
  for (const kind of ['idle_prompt', 'permission_prompt', 'agent_needs_input', 'agent_completed', 'scheduled_run'] as const) {
    assert.equal(isKindEnabled(off, kind), false, `${kind} must respect the master switch`);
    assert.equal(isKindEnabled(defaultNotificationPreferences(), kind), true, `${kind} defaults on`);
  }
});

test('account changes cancel the old account’s delayed notifications',()=>{
  const h=harness();
  h.notifier.permissionRequested(SESSION,2,'Write',REF);
  h.notifier.taskFinished(SESSION,'t','task',false,REF);
  h.notifier.accountChanged();h.advance(6001);
  assert.deepEqual(h.shown,[]);
});
