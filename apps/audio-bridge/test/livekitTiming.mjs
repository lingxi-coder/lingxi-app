// Worker hrtime values are comparable on one host. A blocked publisher
// cannot reset the deadline by submitting a scheduled tone late.
const deadlineMs = 850;
export function classifyProbe(scheduled, captured, arrived) {
  if (![scheduled, captured, arrived].every(Number.isFinite)) return { status: 'missing' };
  const elapsed = arrived - captured;
  const fromSchedule = arrived - scheduled;
  if (elapsed < 0) return { status: 'stale', elapsed, fromSchedule };
  const status = elapsed > deadlineMs ? 'late' : fromSchedule > deadlineMs ? 'backlogged' : 'ok';
  return { status, elapsed, fromSchedule };
}

// The delivery timestamp belongs to the entire SDK callback. Backdating
// slices inside it would hide the cost of transporting PCM to JavaScript.
export function detectTone(data, { sin, cos }) {
  const step = sin.length;
  if (!step || step !== cos.length || !data.length || data.length % step) {
    throw new Error('unaligned PCM');
  }
  for (let offset = 0; offset < data.length; offset += step) {
    let a = 0, b = 0, power = 0;
    for (let i = 0; i < step; i++) {
      const sample = data[offset + i];
      a += sample * sin[i];
      b += sample * cos[i];
      power += sample * sample;
    }
    if (power <= step * 1000000) continue;
    const strength = (2 * (a * a + b * b)) / step / power;
    if (strength > 0.55) return Math.min(1, strength);
  }
  return 0;
}

export function completeStream({ samples, gap }, durationMs) {
  return Number.isSafeInteger(samples) && samples >= durationMs * 48 &&
    Number.isFinite(gap) && gap >= 0 && gap <= deadlineMs;
}
