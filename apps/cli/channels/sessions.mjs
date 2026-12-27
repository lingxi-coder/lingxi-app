import {
  closeSync, constants, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const validSession = (id) =>
  typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)

const MAX_CHANGES = 256
const MAX_JOURNAL_BYTES = 1024 * 1024
// A raw record separator cannot occur inside JSON, even in legacy multiline
// snapshots. Keep the journal with its base so rotation/removal is one rename/unlink.
const SEPARATOR = '\x1e'

function binding({ sender, room, session, count, updated, paused }) {
  if (
    ![room, sender].every((v) => typeof v === 'string' && v.length > 0 && v.length <= 2048) ||
    (session !== undefined && !validSession(session)) ||
    typeof paused !== 'boolean' ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    !Number.isSafeInteger(updated)
  ) throw Error('Invalid IM binding')
  return { sender, room, session, count, updated, paused }
}

function replay(sessions, rows) {
  if (!Array.isArray(rows) || rows.length > 512) throw Error('Invalid IM snapshot')
  const keys = new Set()
  for (const value of rows) {
    const row = binding(value)
    const key = JSON.stringify([row.room, row.sender])
    if (keys.has(key)) throw Error('Invalid IM binding')
    keys.add(key)
    sessions.set(key, { key, ...row, version: 0 })
  }
  if (sessions.size > 512) throw Error('Invalid IM snapshot')
}

// One desktop worker owns a single account/channel/connection directory.
// Never silently forget a pause when the on-disk snapshot cannot be validated.
export function sessionStore(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'sessions.json')
  let size = 0, changes = 0, journalBytes = 0
  return {
    load() {
      size = changes = journalBytes = 0
      let raw
      try {
        // Replacement characters in a damaged ID would silently bypass a pause.
        raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
      } catch (e) {
        if (e.code === 'ENOENT') return []
        throw e
      }
      const [snapshot, ...journal] = raw.split(SEPARATOR)
      const { schema, rows } = JSON.parse(snapshot)
      if (schema !== 1 || journal.length > MAX_CHANGES) throw Error('Invalid IM snapshot')
      const sessions = new Map()
      replay(sessions, rows)
      for (const record of journal) {
        const { remove, put } = JSON.parse(record)
        if (!Array.isArray(remove) || remove.length > 512) throw Error('Invalid IM journal')
        for (const key of remove) {
          if (typeof key !== 'string') throw Error('Invalid IM journal')
          sessions.delete(key)
        }
        replay(sessions, put)
      }
      size = Buffer.byteLength(raw)
      changes = journal.length
      journalBytes = size - Buffer.byteLength(snapshot)
      return [...sessions.values()]
    },
    save(sessions, dirty, removed) {
      if (dirty && size && changes < MAX_CHANGES && removed.size <= 512) {
        const record = SEPARATOR + JSON.stringify({
          remove: [...removed],
          put: Array.from(dirty, key => binding(sessions.get(key))),
        })
        const bytes = Buffer.byteLength(record)
        if (journalBytes + bytes <= MAX_JOURNAL_BYTES) {
          const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0))
          try {
            const info = fstatSync(fd)
            if (!info.isFile() || info.size !== size || info.nlink !== 1) throw Error('IM snapshot changed')
            try {
              writeFileSync(fd, record)
              fsyncSync(fd)
            } catch (error) {
              // A failed append must leave the preceding committed control intact.
              ftruncateSync(fd, size)
              fsyncSync(fd)
              throw error
            }
          } finally {
            closeSync(fd)
          }
          changes++
          journalBytes += bytes
          size += bytes
          return
        }
      }
      const snapshot = JSON.stringify({ schema: 1, rows: Array.from(sessions.values(), binding) })
      const tmp = file + '.' + randomUUID()
      try {
        writeFileSync(tmp, snapshot, { flag: 'wx', mode: 0o600, flush: true })
        renameSync(tmp, file)
        size = Buffer.byteLength(snapshot)
        changes = journalBytes = 0
      } catch (e) {
        try {
          unlinkSync(tmp)
        } catch {}
        throw e
      }
    },
  }
}
