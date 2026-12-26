import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { MAX_DIAGNOSTICS, sanitizeDiagnostic } from './diagnostic-format.js';
import type { DiagnosticEntry } from './host-utils.js';

const DIAGNOSTIC_FILE_BYTES = 2_000_000;

/** Last complete lines of a diagnostics file. Files over 2 MiB are ignored, matching the loader cap. */
function diagnosticTail(filePath: string): { lines: string[]; needsNewline: boolean } {
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size > DIAGNOSTIC_FILE_BYTES) return { lines: [], needsNewline: false };
    const chunkSize = 64 * 1024;
    let position = size;
    let newlines = 0;
    const pieces: Buffer[] = [];
    while (position > 0 && newlines <= MAX_DIAGNOSTICS) {
      const length = Math.min(chunkSize, position);
      position -= length;
      const buffer = Buffer.alloc(length);
      if (readSync(fd, buffer, 0, length, position) !== length) throw new Error('Diagnostic file changed');
      pieces.push(buffer);
      for (let index = 0; index < buffer.length; index += 1) if (buffer[index] === 10) newlines += 1;
    }
    const text = Buffer.concat(pieces.reverse()).toString('utf8');
    return { lines: text.split('\n').filter(Boolean).slice(-MAX_DIAGNOSTICS), needsNewline: size > 0 && !text.endsWith('\n') };
  } finally {
    closeSync(fd);
  }
}

const entries: DiagnosticEntry[] = [];
let needsNewline = false;
try {
  const history = diagnosticTail(workerData.filePath);
  needsNewline = history.needsNewline;
  for (const line of history.lines) {
    try {
      const entry = JSON.parse(line) as Partial<DiagnosticEntry>;
      if (typeof entry.timestamp === 'string' && entry.timestamp.length <= 64
        && (entry.level === 'info' || entry.level === 'warn' || entry.level === 'error')
        && (entry.source === 'host' || entry.source === 'bridge') && typeof entry.message === 'string') {
        entries.push({ timestamp: entry.timestamp, level: entry.level, source: entry.source, message: sanitizeDiagnostic(entry.message) });
      }
    } catch { /* A malformed row cannot hide later, valid history. */ }
  }
} catch { /* Missing or unreadable files start with fresh history. */ }
parentPort?.postMessage({ entries, lines: entries.map(entry => JSON.stringify(entry) + '\n'), needsNewline });
