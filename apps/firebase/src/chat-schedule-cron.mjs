import { LingxiDataError } from './data-error.mjs';

const minute = 60_000, day = 24 * 60 * minute;
const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const weekdays = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const invalid = () => { throw new LingxiDataError(400, 'INVALID_SCHEDULE_CRON'); };

function field(pattern, low, high, names, sundayAlias = false) {
  const values = new Set();
  const number = token => {
    if (names?.includes(token)) return names.indexOf(token) + low;
    if (!/^\d+$/.test(token)) invalid();
    return Number(token);
  };
  for (const item of pattern.toUpperCase().split(',')) {
    const match = /^(\*|[A-Z]+|\d+)(?:-([A-Z]+|\d+))?(?:\/(\d+))?$/.exec(item);
    if (!match) invalid();
    const [, from, to, by] = match, step = by === undefined ? 1 : Number(by);
    if (from === '*' && to !== undefined || !Number.isSafeInteger(step) || step <= 0) invalid();
    const first = from === '*' ? low : number(from);
    const last = to !== undefined ? number(to) : from === '*' || by !== undefined ? high : first;
    if (first < low || last > high || first > last) invalid();
    for (let value = first; value <= last; value += step) values.add(sundayAlias && value === 7 ? 0 : value);
  }
  return [...values].sort((a, b) => a - b);
}

// A wall-clock minute has zero, one or two real instants. At a fold choose its
// earliest instant; at a gap advance to the next matching wall-clock minute.
export function chatCron(expression, timeZone) {
  if (typeof expression !== 'string' || expression.length > 160) invalid();
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) invalid();
  const minutes = field(fields[0], 0, 59), hours = field(fields[1], 0, 23);
  const dates = field(fields[2], 1, 31), allowedMonths = field(fields[3], 1, 12, months);
  const days = field(fields[4], 0, 7, weekdays, true);
  const dayOr = !fields[2].startsWith('*') && !fields[4].startsWith('*');
  if (!timeZone) throw new LingxiDataError(400, 'TIME_ZONE_REQUIRED');
  let formatter;
  try {
    if (typeof timeZone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+/.-]{0,99}$/.test(timeZone)) throw RangeError();
    formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', hourCycle: 'h23', minute: 'numeric', second: 'numeric' });
  } catch {
    throw new LingxiDataError(400, 'INVALID_SCHEDULE_TIME_ZONE');
  }
  const slots = hours.flatMap(hour => minutes.map(value => (hour * 60 + value) * minute));
  const reverseSlots = [...slots].reverse();

  function wallTime(instant) {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
    return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  }

  function search(reference, forward) {
    const instant = Math.floor(reference / minute) * minute;
    const local = wallTime(instant), start = Math.floor(local / day) * day;
    // Eight years span the longest gap between leap days at a Gregorian century.
    for (let d = 0; d <= 8 * 366; ++d) {
      const base = start + (forward ? d : -d) * day, date = new Date(base);
      if (!allowedMonths.includes(date.getUTCMonth() + 1)) continue;
      const dom = dates.includes(date.getUTCDate()), dow = days.includes(date.getUTCDay());
      if (!(dayOr ? dom || dow : dom && dow)) continue;
      // Probe both sides of this civil day, including zones on either side of the date line.
      const offsets = [...new Set([-1, 0, 1, 2].map(n => {
        const probe = base + n * day;
        return wallTime(probe) - probe;
      }))].sort((a, b) => b - a);
      for (const slot of forward ? slots : reverseSlots) {
        const wanted = base + slot;
        if (forward ? wanted - offsets.at(-1) <= instant : wanted - offsets[0] > instant) continue;
        for (const offset of offsets) {
          const candidate = wanted - offset;
          if (wallTime(candidate) !== wanted) continue;
          if (forward ? candidate > instant : candidate <= instant) return candidate;
          break; // The earlier occurrence of a repeated minute was already consumed.
        }
      }
    }
    invalid();
  }

  return { next: now => search(now, true), latest: now => search(now, false) };
}

/** A null slot checks an expired admitted task. An undefined slot has no work due. */
export function dueChatScheduleSlot({ dispatchAt, nextRunAt, pendingFor }, now, calendar) {
  if (dispatchAt > now) return undefined;
  return nextRunAt <= now ? calendar().latest(now) : pendingFor ?? null;
}
