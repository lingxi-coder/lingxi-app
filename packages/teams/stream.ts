import type { TaskState } from './execution.js';
import { authorIdentity, type TeamMessage } from './messages.js';
import { teamsText } from './i18n.js';

/** Messages from one author within this long of each other read as one run. */
export const GROUP_WINDOW_MS = 5 * 60_000;

export interface StreamOptions {
  /** The caller's read watermark for this conversation. */
  lastReadSeq: number;
  /** The caller, whose own messages never anchor the "new messages" divider. */
  uid: string;
  /** BCP 47 tag used for day labels: the words of "Today" and "Yesterday" are the tag's language in the catalog, the dates are `Intl`'s. */
  locale: string;
  now: Date | number;
  /** IANA zone for day boundaries and labels. Defaults to the runtime's zone. */
  timeZone?: string;
}
export type StreamRow =
  | { type: 'date'; key: string; label: string }
  | { type: 'unread'; key: string }
  | { type: 'message'; key: string; message: TeamMessage; grouped: boolean };

const dayFormatters = new Map<string, Intl.DateTimeFormat>();
const timeFormatters = new Map<string, Intl.DateTimeFormat>();
const timeOptions = {
  clock: { hour: 'numeric', minute: '2-digit' },
  weekday: { weekday: 'short' },
  date: { month: 'short', day: 'numeric' },
  year: { year: 'numeric', month: 'short', day: 'numeric' },
  longDay: { weekday: 'long', month: 'long', day: 'numeric' },
  longDayWithYear: { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' },
} satisfies Record<string, Intl.DateTimeFormatOptions>;

function formatInstant(ms: number, locale: string, timeZone: string | undefined, style: keyof typeof timeOptions): string {
  const key = `${locale}:${timeZone ?? ''}:${style}`;
  let formatter = timeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { timeZone, ...timeOptions[style] });
    if (timeFormatters.size >= 64) timeFormatters.clear();
    timeFormatters.set(key, formatter);
  }
  return formatter.format(ms);
}
/** `YYYY-MM-DD` of an instant in a time zone, comparable as a string. */
function dayKey(ms: number, timeZone?: string): string {
  const id = timeZone ?? '';
  let format = dayFormatters.get(id);
  if (!format) { format = new Intl.DateTimeFormat('en-CA', { ...(timeZone ? { timeZone } : {}), year: 'numeric', month: '2-digit', day: '2-digit' }); dayFormatters.set(id, format); }
  const parts = format.formatToParts(ms);
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function previousDay(key: string, days = 1): string {
  const [year, month, day] = key.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day - days)).toISOString().slice(0, 10);
}
function instant(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}
const asMs = (now: Date | number) => typeof now === 'number' ? now : now.getTime();

function currentDays(now: Date | number, timeZone?: string) {
  const today = dayKey(asMs(now), timeZone);
  return { today, yesterday: previousDay(today) };
}

function formatDayLabel(ms: number, day: string, days: ReturnType<typeof currentDays>, locale: string, timeZone?: string): string {
  if (day === days.today) return teamsText(locale)('tw_day_today');
  if (day === days.yesterday) return teamsText(locale)('tw_day_yesterday');
  const style = day.slice(0, 4) === days.today.slice(0, 4) ? 'longDay' : 'longDayWithYear';
  return formatInstant(ms, locale, timeZone || undefined, style);
}

/** "Today", "Yesterday", or a long weekday + date (with the year when it is not this one). */
export function dayLabel(ms: number, now: Date | number, locale: string, timeZone?: string): string {
  return formatDayLabel(ms, dayKey(ms, timeZone), currentDays(now, timeZone), locale, timeZone);
}

/** Hour and minute of a message in the viewer's locale. Empty for a missing or invalid time. */
export function formatClock(value: string | null | undefined, locale: string, timeZone?: string): string {
  const ms = instant(value);
  return ms === undefined ? '' : formatInstant(ms, locale, timeZone, 'clock');
}

/** Compact conversation-list time: clock today, "Yesterday", weekday this week, then the date. */
export function formatListTime(value: string | null | undefined, now: Date | number, locale: string, timeZone?: string): string {
  const ms = instant(value);
  if (ms === undefined) return '';
  const nowMs = asMs(now), day = dayKey(ms, timeZone), today = dayKey(nowMs, timeZone);
  if (day === today) return formatInstant(ms, locale, timeZone, 'clock');
  if (day === previousDay(today)) return teamsText(locale)('tw_day_yesterday');
  // Two to six days back a weekday name is unambiguous; seven days back would repeat today's.
  if (day >= previousDay(today, 6) && day < today) return formatInstant(ms, locale, timeZone, 'weekday');
  const sameYear = day.slice(0, 4) === today.slice(0, 4);
  return formatInstant(ms, locale, timeZone, sameYear ? 'date' : 'year');
}

const postTimeFormatters = new Map<string, Intl.RelativeTimeFormat>();
export function formatPostTime(value: string | null | undefined, now: number, locale: string): string {
  const ms = instant(value);
  if (ms === undefined) return '';
  const minutes = Math.max(0, Math.floor((now - ms) / 60000));
  if (minutes >= 1440 || ms - now > 60000) return formatListTime(value, now, locale);
  let format = postTimeFormatters.get(locale);
  if (!format) {
    format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' });
    postTimeFormatters.set(locale, format);
  }
  if (!minutes) return format.format(0, 'second');
  return minutes < 60 ? format.format(-minutes, 'minute') : format.format(-Math.floor(minutes / 60), 'hour');
}

const sameAuthor = (a: TeamMessage['author'], b: TeamMessage['author']) => authorIdentity(a) === authorIdentity(b);

export function botReadGaps(messages: readonly TeamMessage[], uid: string): number[] {
  return messages.filter(message => message.recalled || (message.author.kind === 'user' && message.author.uid === uid))
    .map(message => message.seq);
}

/** The first unread message written by someone else: where the "new messages" divider goes. */
export function firstUnreadMessage(messages: readonly TeamMessage[], lastReadSeq: number, uid: string): TeamMessage | undefined {
  return messages.find(message => message.seq > lastReadSeq && !message.recalled && !(message.author.kind === 'user' && message.author.uid === uid));
}

/**
 * Rows of the message stream: day dividers, one "new messages" divider, and messages flagged
 * `grouped` when they continue the previous message's run (same author, at most five minutes
 * apart, same day, no divider between, previous not recalled). Messages without a time never
 * start a day and never group, so the author header is shown.
 */
export function buildStreamRows(messages: readonly TeamMessage[], options: StreamOptions): StreamRow[] {
  const anchor = firstUnreadMessage(messages, options.lastReadSeq, options.uid);
  const { now, locale, timeZone } = options;
  const rows: StreamRow[] = [];
  let previous: TeamMessage | undefined, previousTime: number | undefined, lastDay: string | undefined;
  let days: ReturnType<typeof currentDays> | undefined;
  for (const message of messages) {
    const time = instant(message.createdAt), day = time === undefined ? undefined : dayKey(time, timeZone);
    const startsDay = day !== undefined && day !== lastDay;
    if (startsDay) {
      days ??= currentDays(now, timeZone);
      rows.push({ type: 'date', key: `date:${day}`, label: formatDayLabel(time!, day, days, locale, timeZone) });
    }
    const unread = message === anchor;
    if (unread) rows.push({ type: 'unread', key: 'unread' });
    const grouped = !!previous && !startsDay && !unread && !previous.recalled && sameAuthor(previous.author, message.author)
      && time !== undefined && previousTime !== undefined && Math.abs(time - previousTime) <= GROUP_WINDOW_MS;
    rows.push({ type: 'message', key: `message:${message.id}`, message, grouped });
    previous = message; previousTime = time;
    if (day !== undefined) lastDay = day;
  }
  return rows;
}

/** States that can still change; such a task must stay reachable even when its place in the log is out of view. */
const ACTIVE_TASKS: ReadonlySet<TaskState> = new Set<TaskState>(['queued', 'running', 'authorization_required', 'awaiting_approval']);

/**
 * Where Bot tasks that have no reply message sit in the log. A task is created in the same
 * transaction and at the same server time as the message that requested it, so it goes right after
 * the last message that is not newer than it (messages without a time are skipped). That keeps an
 * expired or interrupted task, which never gets a reply, next to its request instead of below newer
 * messages. A task older than every shown message belongs above the shown window: it is left out
 * (and appears when earlier messages are shown) unless it is still active, in which case it is
 * returned in `tail` so it stays reachable at the end of the log. With no earlier messages hidden,
 * an older task goes first. Tasks keep the order given within one place.
 */
export function placeTasks<T extends { createdAt: number; state: TaskState }>(visible: readonly TeamMessage[], tasks: readonly T[], olderHidden: boolean): { after: Map<string, T[]>; head: T[]; tail: T[] } {
  const after = new Map<string, T[]>(), head: T[] = [], tail: T[] = [];
  if (!tasks.length) return { after, head, tail };
  const positions: { id: string; latestTime: number }[] = [];
  let latestTime = -Infinity;
  for (const message of visible) {
    const time = instant(message.createdAt);
    if (time === undefined) continue;
    // The running maximum preserves the first-newer-message cutoff even when timestamps are out of order.
    latestTime = Math.max(latestTime, time);
    positions.push({ id: message.id, latestTime });
  }
  for (const task of tasks) {
    let low = 0, high = positions.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (positions[mid].latestTime > task.createdAt) high = mid;
      else low = mid + 1;
    }
    const anchor = positions[low - 1];
    if (anchor) { const list = after.get(anchor.id); if (list) list.push(task); else after.set(anchor.id, [task]); }
    else if (!olderHidden) head.push(task);
    else if (ACTIVE_TASKS.has(task.state)) tail.push(task);
  }
  return { after, head, tail };
}

/** Messages rendered at once: the newest `WINDOW_SIZE`, more on request. */
export const WINDOW_SIZE = 50;
/** The most the window grows by itself (to include unread messages). A reader can always ask for more. */
export const WINDOW_MAX = 200;
/** Context shown above the first unread message when the window is widened to include it. */
export const UNREAD_CONTEXT = 3;

/**
 * Where the rendered window of a conversation starts. The window follows the newest message, so
 * arrivals never push older ones out of view or move the reader. By itself it is the newest `size`
 * messages, widened back to the first unread message (with a little context) but never past `max`;
 * `startId`, the oldest message the reader asked to see, extends it back without that limit.
 */
export function visibleStart(messages: readonly TeamMessage[], options: { startId?: string; lastReadSeq: number; uid: string; size?: number; max?: number }): number {
  const size = options.size ?? WINDOW_SIZE, max = options.max ?? WINDOW_MAX;
  let start = Math.max(0, messages.length - size);
  const unread = firstUnreadMessage(messages, options.lastReadSeq, options.uid);
  if (unread) start = Math.min(start, Math.max(0, messages.indexOf(unread) - UNREAD_CONTEXT));
  start = Math.max(start, messages.length - max, 0);
  const asked = options.startId ? messages.findIndex(message => message.id === options.startId) : -1;
  return asked >= 0 ? Math.min(start, asked) : start;
}
