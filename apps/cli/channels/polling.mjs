import crypto from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

// The body can be compressed or chunked. Enforce the limit on decoded bytes,
// and never parse a partial batch or advance a cursor on overflow.
async function readJSON(response, limit, exactIds = false) {
  if (!response.body) throw Error('Missing channel response')
  let size = 0, text = ''
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for await (const part of response.body) {
    size += part.byteLength
    if (size > limit) throw Error('Channel response too large')
    text += decoder.decode(part, { stream: true })
  }
  text += decoder.decode()
  if (!exactIds) return JSON.parse(text)
  return JSON.parse(text, (key, value, ctx) =>
    key === 'message_id' && typeof value === 'number' && ctx?.source ? ctx.source : value,
  )
}

export async function request(url, options, exactIds = false) {
  const response = await fetch(url, {
    redirect: 'error',
    ...options,
    signal: options?.signal ?? AbortSignal.timeout(55000),
  })
  if (response.ok) return readJSON(response, 32 * 1024 * 1024, exactIds)
  const error = Object.assign(Error('HTTP failure'), { status: response.status })
  const after = response.headers.get('retry-after')
  if (after) {
    const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now()
    if (ms > 0) error.retryAfter = Math.min(ms, 3600000)
  }
  if (response.status === 400) {
    const data = await readJSON(response, 65536).catch(() => null)
    if (data?.code === 'BAD_EVENT_QUEUE_ID') error.code = data.code
  } else await response.body?.cancel().catch(() => {})
  throw error
}

export function post(url, body, token, headers = {}, exactIds = false) {
  return request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  }, exactIds)
}

// Adapted from Tencent/openclaw-weixin src/api/api.ts and src/messaging/send.ts.
// MIT, Copyright (C) 2026 Tencent. See vendor/WEIXIN-LICENSE.
function randomWechatUin() {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf-8').toString('base64')
}

export function weixin(token, send = post) {
  async function api(method, body) {
    const data = await send(
      'https://ilinkai.weixin.qq.com/ilink/bot/' + method,
      { ...body, base_info: { channel_version: '1.0.0', bot_agent: 'IM Assistant' } },
      token,
      {
        AuthorizationType: 'ilink_bot_token',
        'X-WECHAT-UIN': randomWechatUin(),
        'iLink-App-Id': 'bot',
        'iLink-App-ClientVersion': '65536',
      },
      method === 'getupdates',
    )
    if (data.ret || data.errcode) throw Error('iLink rejected request')
    return data
  }
  return async (cursor, receive) => {
    const data = await api('getupdates', { get_updates_buf: cursor })
    for (const m of data.msgs ?? []) {
      if (m.message_type !== 1 || m.group_id || !m.context_token || m.message_id == null) continue
      const sender = m.from_user_id
      await receive({
        sender,
        room: sender,
        id: String(m.message_id),
        text: m.item_list?.find((i) => i.type === 1)?.text_item?.text,
        reply: (text) =>
          api('sendmessage', {
            msg: {
              from_user_id: '',
              to_user_id: sender,
              client_id: crypto.randomUUID(),
              message_type: 2,
              message_state: 2,
              context_token: m.context_token,
              item_list: [{ type: 1, text_item: { text } }],
            },
          }),
      })
    }
    return data.get_updates_buf || cursor
  }
}

function serverOrigin(server) {
  const match = /^https:\/\/([A-Za-z0-9.-]+|\[[A-Fa-f0-9:.]+\])(?::[1-9][0-9]{0,4})?\/?$/.exec(server)
  if (!match) throw Error('HTTPS origin required')
  const url = new URL(server)
  if (!match[1].startsWith('[') && url.hostname !== match[1].toLowerCase()) throw Error('Noncanonical host')
  return url.origin
}

class MatrixGapError extends Error {
  constructor() { super('Matrix sync gap') }
}

export function matrix(server, token, user, rooms, send = request) {
  const api = serverOrigin(server) + '/_matrix/client/v3'
  const allowedRooms = [...new Set(rooms)]
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
  const filter = encodeURIComponent(JSON.stringify({
    room: { rooms: allowedRooms, timeline: { types: ['m.room.message'] }, state: { types: [] }, ephemeral: { types: [] } },
    presence: { types: [] },
  }))
  // Keep long room lists out of oversized URLs. The local allowlist and
  // encryption checks are authoritative regardless of server-side filtering.
  const sync = api + '/sync?timeout=30000' + (filter.length <= 4096 ? '&filter=' + filter : '')
  async function plaintext(room) {
    const state = await send(api + '/rooms/' + encodeURIComponent(room) + '/state', { headers })
    if (!Array.isArray(state)) throw new MatrixGapError()
    return !state.some((e) => e.type === 'm.room.encryption')
  }
  // Incremental sync may omit a prefix. Walk backwards to the last committed
  // sync token before dispatching anything from this room. Never silently
  // advance past a malformed response, a pagination cycle or the batch cap.
  async function timelineEvents(room, timeline, cursor) {
    if (timeline === undefined) return []
    if (!Array.isArray(timeline?.events)) throw new MatrixGapError()
    const tail = timeline.events
    if (!timeline.limited) return tail
    const before = []
    let from = timeline.prev_batch
    const pages = new Set()
    while (from !== cursor) {
      if (typeof from !== 'string' || !from || pages.has(from) || pages.size >= 10) throw new MatrixGapError()
      pages.add(from)
      const query = new URLSearchParams({ dir: 'b', from, to: cursor, limit: '100',
        filter: JSON.stringify({ types: ['m.room.message'] }) })
      const page = await send(api + '/rooms/' + encodeURIComponent(room) + '/messages?' + query, { headers })
      if (!Array.isArray(page.chunk) || page.chunk.length > 100) throw new MatrixGapError()
      for (const event of page.chunk) {
        // Don't retain arbitrary attachments, unsigned data or relations
        // from every page while walking backwards.
        const { type, sender, event_id, content } = event
        if (type === 'm.room.message' && content?.msgtype === 'm.text' &&
            typeof content.body === 'string' && content.body.length <= 16000 &&
            typeof sender === 'string' && sender.length <= 2048 &&
            typeof event_id === 'string' && event_id.length <= 2048 &&
            content['m.relates_to']?.rel_type !== 'm.replace') {
          before.push({ type, sender, event_id, content: { msgtype: 'm.text', body: content.body } })
        }
      }
      if (page.end == null) break
      from = page.end
    }
    const seen = new Set()
    return before.reverse().concat(tail).filter(event => {
      if (!event.event_id || seen.has(event.event_id)) return false
      seen.add(event.event_id)
      return true
    })
  }
  return async (cursor, receive) => {
    const data = await send(
      sync + (cursor ? '&since=' + encodeURIComponent(cursor) : ''),
      { headers },
    )
    if (!data.next_batch) throw Error('matrix sync')
    if (cursor)
      for (const room of allowedRooms) {
        const events = await timelineEvents(room, data.rooms?.join?.[room]?.timeline, cursor)
        let unencrypted
        for (const event of events) {
          if (
            event.sender === user ||
            event.type !== 'm.room.message' ||
            event.content?.msgtype !== 'm.text' ||
            typeof event.content.body !== 'string' || !event.content.body.trim() ||
            event.content['m.relates_to']?.rel_type === 'm.replace'
          )
            continue
          unencrypted ??= await plaintext(room)
          if (!unencrypted) break
          await receive({
            sender: event.sender,
            room,
            id: event.event_id,
            text: event.content.body,
            prepareReply: async () => {
              // The bridge catches delivery errors. Invalidate the earlier
              // check so the next event never trusts a stale plaintext state.
              unencrypted = undefined
              unencrypted = await plaintext(room)
              if (!unencrypted) throw Error('Encrypted room')
            },
            reply: (body) => {
              return send(
                api +
                  '/rooms/' +
                  encodeURIComponent(room) +
                  '/send/m.room.message/' +
                  crypto.randomUUID(),
                { method: 'PUT', headers, body: JSON.stringify({ msgtype: 'm.text', body }) },
              )
            },
          })
        }
      }
    return data.next_batch
  }
}

export async function poll(next, receive, root, account, status = () => {}) {
  if (root) mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = root && join(root, crypto.createHash('sha256').update(account).digest('hex') + '.cursor')
  let cursor = '',
    delay = 1000
  try {
    if (path) cursor = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const admit = event => receive(event, () => { throw Error('IM queue full') })
  while (true) {
    try {
      const value = await next(cursor, admit, status)
      if (path && value && value !== cursor) {
        const tmp = path + '.' + process.pid
        writeFileSync(tmp, value, { mode: 0o600 })
        renameSync(tmp, path)
        cursor = value
      }
      status('connected')
      delay = 1000
      await Bun.sleep(250)
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) throw error
      const gap = error instanceof MatrixGapError
      status(gap ? 'syncGap' : 'retrying')
      console.error(gap ? 'Matrix history incomplete, keeping cursor and retrying' : 'Channel poll failed, retrying')
      await Bun.sleep(Math.max(delay, error?.retryAfter ?? 0))
      delay = Math.min(60000, delay * 2)
    }
  }
}

export function zulip(server, email, key, send = request) {
  const base = serverOrigin(server) + '/api/v1/'
  const headers = { Authorization: 'Basic ' + Buffer.from(email + ':' + key).toString('base64') }
  let queue, last, timeout
  return async (_, receive, status) => {
    if (!queue) {
      const init = await send(base + 'register', {
        method: 'POST',
        headers,
        body: new URLSearchParams({
          event_types: '["message"]', fetch_event_types: '["realm"]', apply_markdown: 'false',
        }),
      })
      if (!init.queue_id) throw Error('Zulip queue')
      queue = init.queue_id
      last = init.last_event_id
      const seconds = init.event_queue_longpoll_timeout_seconds
      timeout = Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds, 3600) * 1000 : 90000
      // Registration proves the connection before the first idle long poll returns.
      status?.('connected')
    }
    let batch
    try {
      batch = await send(
        base +
          'events?' +
          new URLSearchParams({ queue_id: queue, last_event_id: last }),
        { headers, signal: AbortSignal.timeout(timeout) },
      )
    } catch (e) {
      if (e?.code === 'BAD_EVENT_QUEUE_ID') queue = undefined
      throw e
    }
    for (const event of batch.events) {
      const m = event.message
      if (
        event.type === 'message' &&
        m?.type === 'private' &&
        m.display_recipient?.length === 2 &&
        m.sender_email !== email &&
        Number.isSafeInteger(m.sender_id) &&
        Number.isSafeInteger(m.id)
      ) {
        const sender = String(m.sender_id)
        await receive({
          sender,
          room: sender,
          id: String(m.id),
          text: m.content,
          reply: (content) =>
            send(base + 'messages', {
              method: 'POST',
              headers,
              body: new URLSearchParams({ type: 'direct', to: JSON.stringify([m.sender_id]), content }),
            }),
        })
      }
      last = event.id
    }
    return ''
  }
}
