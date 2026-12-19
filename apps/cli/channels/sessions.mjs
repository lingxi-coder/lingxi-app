import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const validSession = (id) =>
  typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)

// One desktop worker owns a single account/channel/connection directory.
// Never silently forget a pause when the on-disk snapshot cannot be validated.
export function sessionStore(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'sessions.json')
  return {
    load() {
      let raw
      try {
        raw = readFileSync(file, 'utf8')
      } catch (e) {
        if (e.code === 'ENOENT') return []
        throw e
      }
      const { schema, rows } = JSON.parse(raw)
      if (schema !== 1 || !Array.isArray(rows) || rows.length > 512) throw Error('Invalid IM snapshot')
      const keys = new Set()
      return rows.map(({ sender, room, session, count, updated, paused }) => {
        const key = JSON.stringify([room, sender])
        if (
          ![room, sender].every((v) => typeof v === 'string' && v.length > 0 && v.length <= 2048) ||
          (session !== undefined && !validSession(session)) ||
          typeof paused !== 'boolean' ||
          !Number.isSafeInteger(count) ||
          count < 0 ||
          !Number.isSafeInteger(updated) ||
          keys.has(key)
        )
          throw Error('Invalid IM binding')
        keys.add(key)
        return { key, sender, room, session, count, updated, paused, version: 0 }
      })
    },
    save(sessions) {
      const rows = Array.from(
        sessions.values(),
        ({ sender, room, session, count, updated, paused }) => ({
          sender,
          room,
          session,
          count,
          updated,
          paused,
        }),
      )
      const tmp = file + '.' + randomUUID()
      try {
        writeFileSync(tmp, JSON.stringify({ schema: 1, rows }), { flag: 'wx', mode: 0o600, flush: true })
        renameSync(tmp, file)
      } catch (e) {
        try {
          unlinkSync(tmp)
        } catch {}
        throw e
      }
    },
  }
}
