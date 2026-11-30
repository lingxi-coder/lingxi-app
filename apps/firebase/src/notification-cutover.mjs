export function notificationStartTime(value) {
  if (value === undefined || value === '') return Infinity;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/u.exec(value);
  const millis = match ? Date.parse(value) : NaN;
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== `${match[1]}.${(match[2] ?? '').padEnd(3, '0')}Z`)
    throw new Error('NOTIFICATIONS_START_AT must be a valid UTC timestamp ending in Z');
  return millis;
}
