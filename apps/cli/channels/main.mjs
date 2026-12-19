import { sessionStore } from './sessions.mjs'
import { createInterface } from 'node:readline'
import { bridge, cancelTurns } from './bridge.mjs'
import { startMcp } from './mcp.mjs'
import { weixin, matrix, zulip, poll } from './polling.mjs'
import { socket } from './sockets.mjs'
import { webhook } from './webhooks.mjs'
import { isAbsolute } from 'node:path'

const mcp = ['telegram', 'discord', 'imessage', 'fakechat']
const hooks = ['line', 'whatsapp', 'messenger', 'instagram', 'viber']
const sockets = ['slack', 'wecom', 'feishu', 'lark', 'dingtalk']
const names = [...mcp, ...sockets, ...hooks, 'weixin', 'matrix', 'zulip']
const name = process.argv[2]
const desktop = process.argv[3] === '--desktop'
const demo = name === 'fakechat' && (desktop || process.argv[3] === '--simulate')
const emit = (data) => {
  if (desktop) console.log('LXIM ' + JSON.stringify(data))
}
let transportStatus = 'starting'
const status = (status) => {
  if (status !== 'deliveryError') transportStatus = status
  emit({ status })
}
let fields, control, close
if (desktop) {
  const input = createInterface({ input: process.stdin })
  input.once('close', async () => {
    cancelTurns()
    try {
      await close?.()
    } finally {
      process.exit(0)
    }
  })
  fields = await new Promise((resolve) => input.once('line', (line) => resolve(JSON.parse(line))))
  input.on('line', (line) => {
    const { action, key, requestId } = JSON.parse(line)
    emit({ ack: requestId, ok: control?.(action, key) === true })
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
  if (desktop) {
    if (!fields[suffix]) throw Error('missing')
    return fields[suffix]
  }
  const key = name.toUpperCase() + '_' + suffix
  if (!process.env[key]?.trim()) {
    console.error('Missing ' + key)
    throw Error()
  }
  return process.env[key].trim()
}
function list(value) {
  const ids = value.split(',').map((s) => s.trim())
  if (ids.some((s) => !s || s === '*')) throw Error()
  return ids
}
async function start() {
  const allow = name === 'fakechat' ? ['web'] : list(get('ALLOW'))
  const store = desktop ? sessionStore(process.env.LINGXI_IM_STATE) : undefined
  if (store) store.onError = () => process.exit(1)
  const receive = bridge(
    allow,
    demo
      ? async (text, session) => ({
          text: (session ? '[模拟 · 续接] ' : '[模拟] ') + text,
          session: session ?? crypto.randomUUID(),
        })
      : undefined,
    desktop ? () => status('deliveryError') : undefined,
    (sessions) => emit({ sessions, status: transportStatus }),
    store,
  )
  control = receive.control
  const port = Number(fields?.PORT || process.env.LINGXI_IM_PORT || 8787)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error()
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
      maxRequestBodySize: 1048576,
      fetch: webhook(name, get, receive),
    })
    status('listening')
    return () => server.stop(true)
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
    name === 'matrix' ? matrix(get('SERVER'), token, get('USER'), list(get('ROOMS'))) : weixin(token)
  return poll(next, receive, root, name + ':' + token, status)
}
try {
  close = await start()
  for (const sig of ['SIGINT', 'SIGTERM'])
    process.once(sig, async () => {
      try {
        await close()
      } finally {
        process.exit(0)
      }
    })
} catch {
  console.error('IM startup failed. Check channel settings, installed dependencies and platform access.')
  process.exit(1)
}
