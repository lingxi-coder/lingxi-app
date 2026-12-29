import { createHmac, timingSafeEqual } from 'node:crypto'
import { botHook } from './bot-hooks.mjs'
import { post } from './polling.mjs'

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function equal(a, b) {
  return (
    !!a &&
    !!b &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  )
}

const full = Symbol('busy')
function retryLater() { throw full }
function rejected(error) {
  return error === full
    ? new Response(null, { status: 503, headers: { 'Retry-After': '5' } })
    : new Response(null, { status: 400 })
}

export function webhook(name, get, enqueue, send = post, options) {
  // Admit synchronously, without waiting for a model turn. Already accepted
  // IDs in a partially admitted batch are deduplicated on redelivery.
  const receive = event => enqueue(event, retryLater)
  if (['qq', 'teams', 'googlechat'].includes(name)) {
    const handle = botHook(name, get, receive, options)
    return async req => {
      try { return await handle(req) } catch (error) { return rejected(error) }
    }
  }
  if (name === 'viber') return viber(get('BOT_TOKEN'), receive, send)
  const ig = name === 'instagram'
  const line = name === 'line',
    wa = name === 'whatsapp'
  const secret = get(line ? 'CHANNEL_SECRET' : 'APP_SECRET')
  const token = get('ACCESS_TOKEN')
  const verify = !line && get('VERIFY_TOKEN')
  const account = get(line ? 'DESTINATION' : wa ? 'PHONE_ID' : ig ? 'ACCOUNT_ID' : 'PAGE_ID')
  const version = !line && get('GRAPH_VERSION')
  if (!line && (!/^v\d+\.\d+$/.test(version) || !/^\d+$/.test(account)))
    throw Error('Meta configuration')
  const endpoint =
    (ig ? 'https://graph.instagram.com/' : 'https://graph.facebook.com/') +
    version +
    '/' +
    account +
    '/messages'
  return async (req) => {
    const url = new URL(req.url),
      query = url.searchParams
    if (url.pathname !== '/events') return new Response(null, { status: 404 })
    if (
      !line &&
      req.method === 'GET' &&
      query.get('hub.mode') === 'subscribe' &&
      equal(query.get('hub.verify_token'), verify)
    )
      return new Response(query.get('hub.challenge'))
    const deny = () => new Response(null, { status: 403 })
    if (req.method !== 'POST') return deny()
    const raw = Buffer.from(await req.arrayBuffer())
    const mac = createHmac('sha256', secret).update(raw)
    if (
      !(line
        ? equal(req.headers.get('x-line-signature'), mac.digest('base64'))
        : equal(req.headers.get('x-hub-signature-256'), 'sha256=' + mac.digest('hex')))
    )
      return deny()
    try {
      const data = JSON.parse(utf8.decode(raw))
      if (line) {
        if (data.destination !== account) return deny()
        for (const e of data.events) {
          if (
            e.type !== 'message' ||
            e.message?.type !== 'text' ||
            e.source?.type !== 'user' ||
            !e.replyToken ||
            e.mode === 'standby'
          )
            continue
          const sender = e.source.userId
          receive({
            sender,
            room: sender,
            id: e.message.id,
            text: e.message.text,
            reply: (text) =>
              send(
                'https://api.line.me/v2/bot/message/reply',
                { replyToken: e.replyToken, messages: [{ type: 'text', text }] },
                token,
              ),
          })
        }
      } else if (wa && data.object === 'whatsapp_business_account') {
        for (const entry of data.entry)
          for (const change of entry.changes) {
            if (change.field !== 'messages' || change.value?.metadata?.phone_number_id !== account)
              continue
            for (const m of change.value.messages ?? [])
              if (m.type === 'text') {
                receive({
                  sender: m.from,
                  room: m.from,
                  id: m.id,
                  text: m.text?.body,
                  reply: (body) =>
                    send(
                      endpoint,
                      { messaging_product: 'whatsapp', to: m.from, type: 'text', text: { body } },
                      token,
                    ),
                })
              }
          }
      } else if (!wa && data.object === (ig ? 'instagram' : 'page')) {
        for (const entry of data.entry)
          for (const e of entry.messaging ?? []) {
            if (entry.id !== account || e.recipient?.id !== account || e.message?.is_echo) continue
            const sender = e.sender?.id
            receive({
              sender,
              room: sender,
              id: e.message?.mid,
              text: e.message?.text,
              reply: (text) =>
                send(
                  endpoint,
                  {
                    recipient: { id: sender },
                    ...(ig ? {} : { messaging_type: 'RESPONSE' }),
                    message: { text },
                  },
                  token,
                ),
            })
          }
      }
      return new Response('OK')
    } catch (error) {
      return rejected(error)
    }
  }
}

function viber(token, receive, send) {
  return async (req) => {
    if (new URL(req.url).pathname !== '/events' || req.method !== 'POST')
      return new Response(null, { status: 404 })
    const raw = Buffer.from(await req.arrayBuffer())
    if (
      !equal(
        req.headers.get('x-viber-content-signature'),
        createHmac('sha256', token).update(raw).digest('hex'),
      )
    )
      return new Response(null, { status: 403 })
    try {
      const data = JSON.parse(utf8.decode(raw), (key, value, ctx) =>
        key === 'message_token' && typeof value === 'number' ? (ctx?.source ?? value) : value,
      )
      if (data.event === 'message' && data.message?.type === 'text' && data.message_token != null) {
        const sender = data.sender?.id
        receive({
          sender,
          room: sender,
          id: String(data.message_token),
          text: data.message.text,
          reply: async (text) => {
            const result = await send(
              'https://chatapi.viber.com/pa/send_message',
              { receiver: sender, sender: { name: 'IM Assistant' }, type: 'text', text },
              undefined,
              { 'X-Viber-Auth-Token': token },
            )
            if (result.status !== 0) throw Error('Viber delivery')
          },
        })
      }
      return new Response('OK')
    } catch (error) {
      return rejected(error)
    }
  }
}
