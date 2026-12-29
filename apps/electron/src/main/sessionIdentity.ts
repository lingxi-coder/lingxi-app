import { createHash } from 'node:crypto';
import type { SessionRef } from './bridgeTypes.js';

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

export function assertSessionRef(ref: SessionRef): void {
  if (!isSessionId(ref.sessionId)) throw new Error('invalid session id');
  if (typeof ref.projectPath !== 'string' || ref.projectPath.length === 0 || ref.projectPath.length > 32_768 || ref.projectPath.includes('\0')) {
    throw new Error('invalid project path');
  }
}

// ComputerTool::owner formats SessionId via Rust Display (sess:<uuid>),
// while the Electron bridge receives the bare UUID via serde.
export function browserOwner(sessionId: string): string {
  if (!isSessionId(sessionId)) throw new Error('invalid browser session id');
  return createHash('sha256').update('sess:' + sessionId.toLowerCase() + ':main').digest('hex');
}
