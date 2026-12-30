import { sessionStore } from './sessions.mjs'
import { createInterface } from 'node:readline'
import { bridge, cancelTurns, channelEvents } from './bridge.mjs'
import { startMcp } from './mcp.mjs'
import { weixin, matrix, zulip, poll } from './polling.mjs'
import { socket } from './sockets.mjs'
import { webhook } from './webhooks.mjs'
import { isAbsolute } from 'node:path'

const mcp = ['telegram', 'discord', 'imessage', 'fakechat']
const hooks = ['qq', 'teams', 'googlechat', 'line', 'whatsapp', 'messenger', 'instagram', 'viber']
const sockets = ['slack', 'wecom', 'feishu', 'lark', 'dingtalk']
const names = [...mcp, ...sockets, ...hooks, 'weixin', 'matrix', 'zulip']
const name = process.argv[2]
const desktop = process.argv[3] === '--desktop'
const demo = name === 'fakechat' && (desktop || process.argv[3] === '--simulate')
const emit = (data) => {
  if (desktop) console.log('LXIM ' + JSON.stringify(data))
}
const events = channelEvents(emit)
const status = events.transport
let fields, receive, close, closing = false
function stopReceiving() {
  // Closing the queue first prevents a cancelled model turn from starting the next one.
  receive?.close()
  cancelTurns()
}
async function shutdown() {
  if (closing) return
  closing = true
  stopReceiving()
  try {
    await close?.()
  } finally {
    process.exit(0)
  }
}
// A long-poll adapter may never return from start(). Also cover abrupt SDK exits.
process.once('exit', stopReceiving)
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown)
if (desktop) {
  const input = createInterface({ input: process.stdin })
  input.once('close', shutdown)
  await new Promise((resolve) => {
    input.on('line', (line) => {
      // Parser errors can include credentials. Never echo the input.
      let command
      try { command = JSON.parse(line) } catch { process.exit(2) }
      if (!command || typeof command !== 'object' || Array.isArray(command)) process.exit(2)
      if (!fields) {
        fields = command
        resolve()
        return
      }
      const { action, key, generation, requestId } = command
      emit({ ack: requestId, ok: typeof generation === 'string' && receive?.control(action, key, generation) === true })
    })
  })
}
if (process.argv.length > (desktop || demo ? 4 : 3)) {
  console.error('Unexpected arguments. Use environment variables for connection settings.')
  process.exit(2)
}
if (!names.includes(name)) {
  console.log(
    'lingxi-cli im <channel>\n' +
      names.join(' ') +
      '\nSee apps/cli/channels/README.md for allowlists and prerequisites.',
  )
  process.exit(!name || name === '--help' ? 0 : 2)
}
function get(suffix) {
  const key = name.toUpperCase() + '_' + suffix
  const raw = desktop ? fields[suffix] : process.env[key]
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 8192 || /[\0\r\n]/.test(raw)) {
    console.error('Missing or invalid ' + key)
    throw Error()
  }
  return raw.trim()
}
function list(value, numeric = false) {
  const ids = value.split(',').map((s) => s.trim())
  if (ids.some((s) => !s || s.length > 2048 || s === '*' || (numeric && !/^\d+$/.test(s)))) throw Error()
  return [...new Set(ids)]
}
async function start() {
  const numeric = ['telegram', 'discord', 'zulip'].includes(name)
  const allow = name === 'fakechat' ? ['web'] : list(get('ALLOW'), numeric)
  const store = desktop ? sessionStore(process.env.LINGXI_IM_STATE) : undefined
  if (store) store.onError = () => process.exit(1)
  const rooms = name === 'matrix' ? list(get('ROOMS')) : undefined
  receive = bridge(
    allow,
    demo
      ? async (text, session) => ({
          text: (session ? '[模拟 · 续接] ' : '[模拟] ') + text,
          session: session ?? crypto.randomUUID(),
        })
      : undefined,
    desktop ? events.deliveryError : undefined,
    desktop ? events.sessions : undefined,
    store,
    rooms,
    desktop ? events.update : undefined,
  )
  const rawPort = fields?.PORT ?? process.env.LINGXI_IM_PORT ?? '8787'
  const port = Number(rawPort)
  if (!/^\d+$/.test(rawPort) || port < 1024 || port > 65535) throw Error()
  if (mcp.includes(name)) {
    if (name === 'imessage' && process.platform !== 'darwin') throw Error()
    const token = ['telegram', 'discord'].includes(name) ? get('BOT_TOKEN') : undefined
    const stop = await startMcp(name, allow, receive, token, String(port), status)
    if (name === 'fakechat' || name === 'imessage') status('running')
    if (name === 'fakechat')
      console.log('http://127.0.0.1:' + port + (demo ? ' (simulation)' : ' (live model)'))
    return stop
  }
  if (hooks.includes(name)) {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port,
      ...(name === 'googlechat' && { idleTimeout: 35 }),
      maxRequestBodySize: 1048576,
      fetch: webhook(name, get, receive),
    })
    status('listening')
    return () => server.stop(true)
  }
  if (name === 'dingtalk') {
    // This worker owns one channel. The stream SDK prints socket errors with
    // the ephemeral ticket directly to console.warn and has no logger option.
    console.warn = () => console.error('DingTalk connection warning')
  }
  if (sockets.includes(name)) return socket(name, get, receive, status)
  if (name === 'zulip')
    return poll(
      zulip(get('SERVER'), get('EMAIL'), get('API_KEY')),
      receive,
      undefined,
      undefined,
      status,
    )
  const root = process.env.LINGXI_IM_STATE
  if (!root || !isAbsolute(root)) {
    console.error('Set the IM state path to a private absolute directory')
    throw Error()
  }
  const token = get(name === 'matrix' ? 'ACCESS_TOKEN' : 'BOT_TOKEN')
  const next =
    name === 'matrix' ? matrix(get('SERVER'), token, get('USER'), rooms) : weixin(token)
  return poll(next, receive, root, name + ':' + token, status)
}
try {
  close = await start()
} catch {
  console.error('IM startup failed. Check channel settings, installed dependencies and platform access.')
  process.exit(1)
}
