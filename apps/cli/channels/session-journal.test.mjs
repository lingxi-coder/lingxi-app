import { test, expect } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bridge } from './bridge.mjs'
import { sessionStore } from './sessions.mjs'

const id = '00000000-0000-4000-8000-000000000123'
const input = (room, reply = async () => {}) => ({ room, sender: 'web', id: crypto.randomUUID(), text: 'private', reply })
const ask = async () => ({ session: id, text: 'private' })

test('invalid UTF-8 cannot silently change a paused binding on reload', () => {
  const root = mkdtempSync(join(tmpdir(), 'im-damaged-'))
  try {
    const row = { sender: 'web', room: 'room', count: 0, updated: 0, paused: true }
    const raw = Buffer.from(JSON.stringify({ schema: 1, rows: [row] }))
    raw[raw.indexOf('web')] = 0xff
    writeFileSync(join(root, 'sessions.json'), raw)
    expect(() => sessionStore(root).load()).toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

for (const count of [1, 64, 512]) test('resumed and new bindings append bounded changes for ' + count + ' rooms', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-journal-'))
  try {
    const path = join(root, 'sessions.json')
    const rows = Array.from({ length: count }, (_, index) => ({
      sender: 'web', room: 'room-' + index, session: id, count: 1, updated: 1700000000000, paused: false,
    }))
    writeFileSync(path, JSON.stringify({ schema: 1, rows }), { mode: 0o600 })
    const receive = bridge(['web'], ask, e => { throw e }, undefined, sessionStore(root))
    const size = () => statSync(path).size
    const before = size()
    await receive(input('room-0'))
    const resumed = size()
    expect(resumed - before).toBeGreaterThan(0)
    expect(resumed - before).toBeLessThan(200)
    const key = JSON.stringify(['room-0', 'web'])
    expect(receive.control('pause', key)).toBe(true)
    const paused = size()
    let checkpoint
    await receive(input('room-new', async () => {
      checkpoint = size()
      expect(sessionStore(root).load().at(-1)).toMatchObject({ session: id, count: 0 })
    }))
    expect(checkpoint - paused).toBeLessThan(250)
    expect(size() - checkpoint).toBeLessThan(200)
    console.log(JSON.stringify({ count, resumed: resumed - before, bind: checkpoint - paused, delivered: size() - checkpoint }))
    const loaded = sessionStore(root).load()
    expect(loaded).toHaveLength(Math.min(512, count + 1))
    expect(loaded[0]).toMatchObject({ room: 'room-0', paused: true, count: 2 })
    if (count === 512) expect(loaded[1].room).toBe('room-2')
    expect(loaded.at(-1)).toMatchObject({ room: 'room-new', count: 1 })
    expect(receive.control('reset', key)).toBe(true)
    expect(sessionStore(root).load().some(row => row.key === key)).toBe(false)
    expect(readFileSync(path, 'utf8')).not.toContain('private')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('periodic compaction preserves pauses, corrupt journal and failed checkpoints stop delivery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'im-compact-'))
  try {
    const path = join(root, 'sessions.json')
    let failures = 0
    const store = sessionStore(root)
    store.onError = () => { failures++ }
    const receive = bridge(['web'], ask, () => {}, undefined, store)
    await receive(input('room'))
    const key = JSON.stringify(['room', 'web'])
    for (let n = 0; n < 260; n++) receive.control(n % 2 ? 'pause' : 'resume', key)
    expect(statSync(path).size).toBeLessThan(2048)
    expect(sessionStore(root).load()[0]).toMatchObject({ key, paused: true, count: 1, session: id })
    appendFileSync(path, '\x1e{"remove":')
    expect(() => sessionStore(root).load()).toThrow()
    let delivered = false
    await receive(input('another', async () => { delivered = true }))
    expect(delivered).toBe(false)
    expect(failures).toBe(1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
