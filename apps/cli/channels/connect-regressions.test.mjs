import { test, expect } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bridge, channelEvents } from './bridge.mjs'
import { sessionStore } from './sessions.mjs'
import { matrix } from './polling.mjs'
import { dingClient, lark, larkClient, socket } from './sockets.mjs'
import { broadcastTo, chunk, deliveryParts, watchDiscord } from './vendor/delivery.mjs'

const answer = async (text, session) => ({ text, session: session ?? crypto.randomUUID() })
const inbound = (sender, id = '1', reply = async () => {}) => ({ sender, room: 'r', id, text: 'hello', reply })
const noDisk = { load: () => [], save() {} }

test('a hidden paused sender survives other traffic and remains uncontrollable until allowed again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'connect-pause-'))
  try {
    const store = sessionStore(root)
    let rows
    const start = allow => bridge(allow, answer, undefined, value => { rows = value }, store)
    const initial = start(['a', 'b'])
    await initial(inbound('a'))
    const { key } = rows[0]
    expect(initial.control('pause', key)).toBe(true)
    const binding = store.load()[0].session
    initial.close()
    const restricted = start(['b'])
    expect(rows).toEqual([])
    expect(restricted.control('resume', key)).toBe(false)
    await restricted(inbound('b'))
    expect(rows.map(row => row.sender)).toEqual(['b'])
    restricted.close()
    const restored = start(['a', 'b'])
    expect(restored(inbound('a', '2'))).toBe(false)
    expect(store.load().find(r => r.key === key)).toMatchObject({ paused: true, session: binding })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('first-turn failure is visible, but a stale control cannot reset the replacement row', async () => {
  let rows, release
  const gate = new Promise(resolve => { release = resolve })
  const receive = bridge(['a'], async () => { await gate; throw Error('offline') },
    () => {}, value => { rows = value }, noDisk)
  const task = receive(inbound('a'))
  await Promise.resolve()
  const original = rows[0]
  expect(original.count).toBe(0)
  release()
  await task
  expect(rows[0].sender).toBe('a')
  expect(receive.control('reset', original.key, original.generation)).toBe(true)
  await receive(inbound('a', '2'))
  expect(rows[0].generation).not.toBe(original.generation)
  expect(receive.control('reset', original.key, original.generation)).toBe(false)
  expect(rows).toHaveLength(1)
})

for (const failure of [false, true]) test('record an in-flight delivery after pause, failure=' + failure, async () => {
  let rows, state, release
  const events = channelEvents(msg => { state = msg.status; if (msg.sessions) rows = msg.sessions })
  const receive = bridge(['a'], answer, events.deliveryError, events.sessions, noDisk)
  events.transport('connected')
  const task = receive(inbound('a', '1', () => new Promise((resolve, reject) => {
    release = () => failure ? reject(Error('offline')) : resolve()
  })))
  await Bun.sleep(0)
  expect(receive.control('pause', rows[0].key)).toBe(true)
  release()
  await task
  expect(rows[0]).toMatchObject({ paused: true, count: failure ? 0 : 1 })
  expect(state).toBe(failure ? 'deliveryError' : 'connected')
})

const event = id => ({ type: 'm.room.message', sender: 'a', event_id: id, content: { msgtype: 'm.text', body: id } })
const batch = timeline => ({ next_batch: 'next', rooms: { join: { r: { timeline } } } })
const matrixPoll = send => matrix('https://matrix.invalid', 'fixture', 'bot', ['r'], send)
for (const control of ['pause', 'reset', 'stop']) test('Matrix suppresses unsent replies after ' + control, async () => {
  let rows, checks = 0, sends = 0
  const receive = bridge(['a'], answer, undefined, data => { rows = data }, noDisk)
  const next = matrixPoll(async url => {
    if (url.includes('/sync?')) return batch({ events: [event('1')] })
    if (url.endsWith('/state')) {
      if (++checks === 2) {
        if (control === 'stop') receive.close()
        else expect(receive.control(control, rows[0].key)).toBe(true)
      }
      return []
    }
    sends++
  })
  await next('prior', receive)
  expect(checks).toBe(2)
  expect(sends).toBe(0)
})

test('Matrix closes an incremental timeline gap in order without repeating the tail', async () => {
  const received = [], pages = []
  const next = matrixPoll(async url => {
    if (url.includes('/sync?')) return batch({ limited: true, prev_batch: 'last', events: [event('4')] })
    if (url.endsWith('/state')) return []
    const params = new URL(url).searchParams
    expect(params.get('to')).toBe('prior')
    expect(params.get('dir')).toBe('b')
    pages.push(params.get('from'))
    return pages.length === 1 ? { end: 'middle', chunk: [event('4'), event('3')] }
      : { end: 'prior', chunk: [event('2'), event('1')] }
  })
  expect(await next('', () => { throw Error('history') })).toBe('next')
  expect(pages).toHaveLength(0)
  expect(await next('prior', message => received.push(message.id))).toBe('next')
  expect(pages).toEqual(['last', 'middle'])
  expect(received).toEqual(['1', '2', '3', '4'])
})

test('Matrix does not commit a broken or cyclic timeline', async () => {
  const next = matrixPoll(async url => url.includes('/sync?')
    ? batch({ limited: true, prev_batch: 'same', events: [event('tail')] })
    : { chunk: [], end: 'same' })
  await expect(next('old', () => { throw Error('unexpected') })).rejects.toThrow('sync gap')
})

test('Matrix stops the batch when a pre-delivery check detects encryption', async () => {
  const prompts = [], failures = []
  let checks = 0
  const next = matrixPoll(async url => {
    if (url.includes('/sync?')) return batch({ events: [event('first'), event('second')] })
    if (url.endsWith('/state')) return ++checks === 1 ? [] : [{ type: 'm.room.encryption' }]
    throw Error('unexpected delivery')
  })
  const receive = bridge(['a'], async text => {
    prompts.push(text)
    return answer(text)
  }, error => failures.push(error.message))
  expect(await next('prior', receive)).toBe('next')
  expect(prompts).toEqual(['first'])
  expect(failures).toEqual(['Encrypted room'])
})

test('Matrix keeps the cursor if a timeline or room state is malformed', async () => {
  for (const timeline of [{ events: 'broken' }, { events: [event('one')] }]) {
    const next = matrixPoll(async url => url.includes('/sync?') ? batch(timeline) : {})
    await expect(next('prior', () => { throw Error('unexpected dispatch') })).rejects.toThrow('sync gap')
  }
})

test('Matrix caps backfill and surfaces the gap even with a previous delivery error', async () => {
  let pages = 0, state
  const events = channelEvents(msg => { state = msg.status })
  events.deliveryError()
  const next = matrixPoll(async url => url.includes('/sync?')
    ? batch({ limited: true, prev_batch: 'first', events: [event('tail')] })
    : { chunk: [event('item')], end: String(++pages) })
  await expect(next('old', () => { throw Error('unexpected') })).rejects.toThrow('sync gap')
  expect(pages).toBe(10)
  events.transport('syncGap')
  expect(state).toBe('syncGap')
  events.transport('connected')
  expect(state).toBe('deliveryError')
})

test('Lark rejects invalid credentials before a silent SDK start', async () => {
  for (const name of ['feishu', 'lark'])
    await expect(socket(name, () => 'invalid', () => {})).rejects.toThrow('APP_ID')
})

for (const blocked of ['token', 'reply']) test('Lark aborts stalled ' + blocked + ' then admits another turn', async () => {
  let hung, attempts = 0, delivered = 0, errors = 0
  const client = larkClient({
    defaultHttpInstance: { request: async ({ url, signal }) => {
      if (url === blocked && attempts++ === 0) {
        hung = signal
        return new Promise(() => {})
      }
      if (url === 'reply') delivered++
      return { code: 0 }
    } },
    Client: class {
      constructor({ httpInstance }) {
        this.im = { v1: { message: { reply: async () => {
          await httpInstance.post('token', {})
          return httpInstance.request({ url: 'reply' })
        } } } }
      }
    },
  }, {})
  const receive = bridge(['a', 'b'], answer, () => { errors++ })
  const send = user => lark({ sender: { sender_type: 'user', sender_id: { open_id: user } },
    message: { message_type: 'text', chat_type: 'p2p', chat_id: user, message_id: user,
      content: '{"text":"hi"}' } }, receive, client, 30)
  await Promise.all([send('a'), send('b')])
  expect(hung.aborted).toBe(true)
  expect(errors).toBe(1)
  expect(delivered).toBe(1)
})

test('DingTalk registers just the robot callback', () => {
  class DWClient {
    constructor({ subscriptions = ['*'] }) { this.topics = subscriptions }
    registerCallbackListener(topic) { this.topics.push(topic) }
  }
  expect(dingClient({ DWClient, TOPIC_ROBOT: 'robot' }, () => 'mock', () => {}).topics).toEqual(['robot'])
})

test.skipIf(process.env.LOCAL_MCP_TEST !== '1')('locked SDKs use the bounded request path and only the robot subscription', async () => {
  const sdk = await import('@larksuiteoapi/node-sdk')
  const dd = await import('dingtalk-stream')
  const client = dingClient(dd, () => 'fixture', () => {})
  expect(client.config.subscriptions).toEqual([{ type: 'CALLBACK', topic: dd.TOPIC_ROBOT }])
  const requests = []
  const api = larkClient({ ...sdk, defaultHttpInstance: { request: async ({ url, signal }) => {
    requests.push({ url, signal })
    return url.includes('tenant_access_token') ? { code: 0, tenant_access_token: 'mock', expire: 7200 } : { code: 0 }
  } } }, { appId: 'cli_0123456789abcdef', appSecret: 'test-only', logger: {
    debug() {}, info() {}, warn() {}, error() {}, trace() {},
  } })
  const receive = bridge(['a'], answer, error => { throw error })
  await lark({ sender: { sender_type: 'user', sender_id: { open_id: 'a' } },
    message: { message_type: 'text', chat_type: 'p2p', chat_id: 'r', message_id: 'fixture',
      content: '{"text":"hi"}' } }, receive, api)
  expect(requests).toHaveLength(2)
  expect(requests[0].url).toContain('tenant_access_token')
  expect(requests[1].url).toContain('/messages/fixture/reply')
  expect(requests[0].signal).toBeInstanceOf(AbortSignal)
  expect(requests[0].signal).toBe(requests[1].signal)
})

test('Discord distinguishes reconnect, recovery and nonrecoverable close', () => {
  const client = new EventEmitter(), states = []
  watchDiscord(client, status => states.push(status), () => states.push('failed'))
  for (const name of ['shardReady', 'shardReconnecting', 'shardResume', 'shardDisconnect']) client.emit(name)
  expect(states).toEqual(['connected', 'retrying', 'connected', 'failed'])
})

test('MCP cancellation prevents the next part after an awaited send', async () => {
  const controller = new AbortController(), sent = []
  const send = async () => {
    for (const [, text] of deliveryParts(['first', 'late'], controller.signal)) {
      sent.push(text)
      await Promise.resolve()
      controller.abort()
    }
  }
  await expect(send()).rejects.toThrow()
  expect(sent).toEqual(['first'])
})

test('message boundaries preserve emoji, combining characters and newlines', () => {
  for (const limit of [2000, 4096, 10000]) {
    for (const mode of ['length', 'newline']) {
      const text = '中'.repeat(limit - 1) + '😀👩‍💻e\u0301\n\n' + 'a'.repeat(limit)
      const parts = chunk(text, limit, mode)
      expect(parts.every(part => part.length <= limit)).toBe(true)
      expect(parts.map(part => Buffer.from(part).toString()).join('')).toBe(text)
    }
  }
})

test('Fakechat rejects delivery without a live receiver', () => {
  expect(() => broadcastTo([], {})).toThrow('receiver')
  expect(() => broadcastTo([{ readyState: 1, send: () => 0 }], {})).toThrow('receiver')
  expect(() => broadcastTo([{ readyState: 1, send: () => 8 }], {})).not.toThrow()
})
