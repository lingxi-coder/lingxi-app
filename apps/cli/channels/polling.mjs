import crypto from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export async function request(url, options) {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(55000),
    ...options,
  })
  if (!response.ok) throw Error('HTTP failure')
  return JSON.parse(await response.text(), (key, value, ctx) =>
    key === 'message_id' && typeof value === 'number' && ctx?.source ? ctx.source : value,
  )
}

export function post(url, body, token, headers = {}) {
  return request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  })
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

export function matrix(server, token, user, rooms, send = request) {
  const api = serverOrigin(server) + '/_matrix/client/v3'
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
  async function plaintext(room) {
    const state = await send(api + '/rooms/' + encodeURIComponent(room) + '/state', { headers })
    return Array.isArray(state) && !state.some((e) => e.type === 'm.room.encryption')
  }
  return async (cursor, receive) => {
    const data = await send(
      api + '/sync?timeout=30000' + (cursor ? '&since=' + encodeURIComponent(cursor) : ''),
      { headers },
    )
    if (!data.next_batch) throw Error('matrix sync')
    if (cursor)
      for (const room of rooms) {
        const events = data.rooms?.join?.[room]?.timeline?.events ?? []
        if (!events.length || !(await plaintext(room))) continue
        for (const event of events) {
          if (
            event.sender === user ||
            event.type !== 'm.room.message' ||
            event.content?.msgtype !== 'm.text' ||
            event.content['m.relates_to']?.rel_type === 'm.replace'
          )
            continue
          await receive({
            sender: event.sender,
            room,
            id: event.event_id,
            text: event.content.body,
            reply: async (body) => {
              if (!(await plaintext(room))) throw Error('Encrypted room')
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
    if (path) cursor = readFileSync(path, 'utf8')
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  while (true) {
    try {
      const value = await next(cursor, receive)
      if (path && value && value !== cursor) {
        const tmp = path + '.' + process.pid
        writeFileSync(tmp, value, { mode: 0o600 })
        renameSync(tmp, path)
        cursor = value
      }
      status('connected')
      delay = 1000
      await Bun.sleep(250)
    } catch {
      status('retrying')
      console.error('Channel poll failed, retrying')
      await Bun.sleep(delay)
      delay = Math.min(60000, delay * 2)
    }
  }
}

export function zulip(server, email, key, send = request) {
  const base = serverOrigin(server) + '/api/v1/'
  const headers = { Authorization: 'Basic ' + Buffer.from(email + ':' + key).toString('base64') }
  let queue, last
  return async (_, receive) => {
    if (!queue) {
      const init = await send(base + 'register', {
        method: 'POST',
        headers,
        body: new URLSearchParams({ event_types: '["message"]', apply_markdown: 'false' }),
      })
      if (!init.queue_id) throw Error('Zulip queue')
      queue = init.queue_id
      last = init.last_event_id
    }
    let batch
    try {
      batch = await send(
        base +
          'events?' +
          new URLSearchParams({ queue_id: queue, last_event_id: last, dont_block: 'true' }),
        { headers },
      )
    } catch (e) {
      queue = undefined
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
    await Bun.sleep(2000)
    return ''
  }
}
