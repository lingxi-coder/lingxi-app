import { post } from './polling.mjs'

// These clients can log raw inbound frames before sender authorization, and
// failed HTTP requests may contain credentials. Only emit our own diagnostics.
const silentLogger = {
  debug() {}, info() {}, warn() {}, error() {}, trace() {}, fatal() {},
  setLevel() {}, setName() {}, getLevel() { return 'error' },
}

// Acknowledge accepted and intentionally ignored events immediately. Leave a
// saturated worker's event unacknowledged so the transport can retry.
function admit(receive, event, acknowledge) {
  let busy = false
  const result = receive(event, () => { busy = true })
  if (!busy) acknowledge()
  return result
}

export function slack({ body, ack, type }, receive, token, send = post) {
  const acknowledge = () => { void ack().catch(() => console.error('Slack ACK failed')) }
  const e = body?.event
  if (
    type !== 'events_api' ||
    !e ||
    e.bot_id ||
    e.subtype ||
    !(e.type === 'app_mention' || (e.type === 'message' && e.channel_type === 'im'))
  )
    return acknowledge()
  return admit(receive, {
    sender: e.user,
    room: e.type === 'app_mention' ? JSON.stringify([e.channel, e.thread_ts || e.ts]) : e.channel,
    id: body.event_id,
    text: e.text,
    reply: async (text) => {
      const r = await send(
        'https://slack.com/api/chat.postMessage',
        {
          channel: e.channel,
          thread_ts: e.thread_ts || e.ts,
          text,
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
        },
        token,
      )
      if (!r.ok) throw Error('Slack delivery')
    },
  }, acknowledge)
}

export function wecom(frame, receive, client) {
  const m = frame.body
  if (m?.chattype !== 'single') return
  const sender = m.from?.userid
  return receive({
    sender,
    room: sender,
    id: m.msgid,
    text: m.text?.content,
    reply: (text) => client.replyStream(frame, crypto.randomUUID(), text, true),
  })
}

export function lark(data, receive, client) {
  const m = data.message
  if (data.sender?.sender_type !== 'user' || m?.message_type !== 'text' || m.chat_type !== 'p2p') return
  let text
  try {
    text = JSON.parse(m.content).text
  } catch {
    return
  }
  return receive({
    sender: data.sender.sender_id?.open_id,
    room: m.chat_id,
    id: m.message_id,
    text,
    reply: async (text) => {
      const r = await client.im.v1.message.reply({
        path: { message_id: m.message_id },
        data: { msg_type: 'text', content: JSON.stringify({ text }) },
      })
      if (r.code) throw Error('Lark delivery')
    },
  })
}

export function ding(frame, receive, client, send = post) {
  const acknowledge = () => client.socketCallBackResponse(frame.headers.messageId, {})
  let m
  try {
    m = JSON.parse(frame.data)
  } catch {
    return acknowledge()
  }
  if (
    m?.msgtype !== 'text' ||
    m.conversationType !== '1' ||
    !/^https:\/\/oapi\.dingtalk\.com\/robot\/sendBySession\?/.test(m.sessionWebhook)
  )
    return acknowledge()
  return admit(receive, {
    sender: m.senderId,
    room: m.conversationId,
    id: m.msgId,
    text: m.text?.content,
    reply: async (content) => {
      const r = await send(m.sessionWebhook, { msgtype: 'text', text: { content } })
      if (r.errcode) throw Error('DingTalk delivery')
    },
  }, acknowledge)
}

export function startWecom(WSClient, get, receive, status, terminal = () => process.exit(1)) {
  const client = new WSClient({ botId: get('BOT_ID'), secret: get('SECRET'), logger: silentLogger })
  client.on('authenticated', () => status('connected'))
  client.on('disconnected', () => status('retrying'))
  client.on('event.disconnected_event', () => terminal())
  client.on('error', (error) => {
    if (['WS_AUTH_FAILURE_EXHAUSTED', 'WS_RECONNECT_EXHAUSTED'].includes(error?.code)) terminal()
    else console.error('WeCom connection error')
  })
  client.on('message.text', (frame) => { wecom(frame, receive, client) })
  status('running')
  client.connect()
  return () => client.disconnect()
}

export async function socket(name, get, receive, status = () => {}) {
  if (name === 'slack') {
    const { SocketModeClient } = await import('@slack/socket-mode')
    const client = new SocketModeClient({ appToken: get('APP_TOKEN'), logger: silentLogger })
    const token = get('BOT_TOKEN')
    client.on('connected', () => status('connected'))
    client.on('reconnecting', () => status('retrying'))
    client.on('disconnected', () => status('retrying'))
    client.on('slack_event', (e) => {
      slack(e, receive, token)
    })
    await client.start()
    return () => client.disconnect()
  }
  if (name === 'wecom') {
    const { WSClient } = await import('@wecom/aibot-node-sdk')
    return startWecom(WSClient, get, receive, status)
  }
  if (name === 'dingtalk') {
    const { DWClient, TOPIC_ROBOT } = await import('dingtalk-stream')
    const client = new DWClient({ clientId: get('CLIENT_ID'), clientSecret: get('CLIENT_SECRET') })
    client.registerCallbackListener(TOPIC_ROBOT, (e) => {
      ding(e, receive, client)
    })
    await client.connect()
    const report = () => status(client.connected ? 'connected' : 'retrying')
    report()
    const monitor = setInterval(report, 3000)
    return () => {
      clearInterval(monitor)
      client.disconnect()
    }
  }
  const sdk = await import('@larksuiteoapi/node-sdk')
  const options = {
    logger: silentLogger,
    appId: get('APP_ID'),
    appSecret: get('APP_SECRET'),
    domain: name === 'lark' ? sdk.Domain.Lark : sdk.Domain.Feishu,
  }
  const client = new sdk.Client(options)
  const ws = new sdk.WSClient({
    ...options,
    onReady: () => status('connected'),
    onReconnected: () => status('connected'),
    onReconnecting: () => status('retrying'),
    onError: () => process.exit(1),
  })
  await ws.start({
    eventDispatcher: new sdk.EventDispatcher({ logger: silentLogger }).register({
      'im.message.receive_v1': async (e) => {
        lark(e, receive, client)
      },
    }),
  })
  return () => ws.close()
}
