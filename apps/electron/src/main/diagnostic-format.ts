export const MAX_DIAGNOSTICS = 200;
export const MAX_DIAGNOSTIC_LENGTH = 2_000;

function redactDiagnostic(message: string, secrets: readonly string[]): string {
  for (const secret of secrets) {
    if (secret.length >= 4) message = message.replaceAll(secret, '[REDACTED]');
  }
  return message
    .replace(/((?:authorization|api[-_ ]?key|token|secret|password)["']?\s*[=:]\s*)(?:(?:bearer|basic)\s+)?("(?:\\.|[^"\\])*"|'[^']*'|[^\s,;]+)/gi,
      (_match, label: string, value: string) => label + (value.startsWith('"') ? '"[REDACTED]"' : '[REDACTED]'))
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
}

export function sanitizeDiagnostic(input: unknown, secrets: readonly string[] = []): string {
  const raw = input instanceof Error ? input.message : String(input);
  // Structured entries also arrive through the plain-text API and the on-disk tail.
  if (raw.startsWith('{"event":')) {
    try {
      const { event, ...details } = JSON.parse(raw);
      if (typeof event === 'string') return diagnosticEvent(event, details, secrets);
    } catch { /* An incomplete line still needs plain-text redaction. */ }
  }
  const message = redactDiagnostic(raw, secrets).trim();
  return message.length <= MAX_DIAGNOSTIC_LENGTH
    ? message
    : message.slice(0, MAX_DIAGNOSTIC_LENGTH - 1) + '…';
}

function stableDiagnosticValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redactDiagnostic(value, secrets);
  if (Array.isArray(value)) return value.map((item) => stableDiagnosticValue(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [redactDiagnostic(key, secrets),
          /(?:authorization|api[-_ ]?key|token|secret|password)$/i.test(key) ? '[REDACTED]' : stableDiagnosticValue(item, secrets)]),
    );
  }
  return value;
}

export function diagnosticEvent(event: string, details: Record<string, unknown>, secrets: readonly string[] = []): string {
  const fields = stableDiagnosticValue(details, secrets) as Record<string, unknown>;
  const payload: Record<string, unknown> = { event: redactDiagnostic(event, secrets), ...fields };
  let encoded = JSON.stringify(payload);
  if (encoded.length <= MAX_DIAGNOSTIC_LENGTH) return encoded;

  // Shrink the largest fields first. Escapes count against the limit and a JSON
  // delimiter must never be cut off, even for long paths or nested metadata.
  payload.truncated = true;
  encoded = JSON.stringify(payload);
  const sizes = Object.entries(payload)
    .filter(([key]) => key !== 'event' && key !== 'truncated')
    .map(([key, value]) => ({ key, size: JSON.stringify(value)?.length ?? 0 }))
    .sort((a, b) => b.size - a.size);
  for (const { key, size } of sizes) {
    const value = payload[key];
    const budget = MAX_DIAGNOSTIC_LENGTH - encoded.length + size;
    if (typeof value === 'string' && budget >= 3) {
      let low = 0, high = Math.min(value.length, budget);
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (JSON.stringify(value.slice(0, mid) + '…').length <= budget) low = mid;
        else high = mid - 1;
      }
      payload[key] = value.slice(0, low).replace(/[\uD800-\uDBFF]$/, '') + '…';
    } else {
      delete payload[key];
    }
    encoded = JSON.stringify(payload);
    if (encoded.length <= MAX_DIAGNOSTIC_LENGTH) return encoded;
  }
  return '{"event":"truncated","truncated":true}';
}
