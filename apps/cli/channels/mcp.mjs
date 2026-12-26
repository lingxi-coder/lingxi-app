import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function channel(name, receive, call) {
  return ({ params: { content, meta } }) => {
    if (!meta || typeof meta !== 'object') return
    const { chat_id: room, message_id: id } = meta
    const sender = ['imessage', 'fakechat'].includes(name) ? meta.user : meta.user_id
    return receive({
      sender,
      room,
      id,
      text: content,
      reply: async (text) => {
        const args = name === 'fakechat' ? { text } : { text, chat_id: room }
        if (name !== 'imessage') args.reply_to = id
        const result = await call({ name: 'reply', arguments: args })
        if (result.isError) throw Error('MCP reply')
      },
    })
  }
}

export async function startMcp(name, allow, receive, token, port = '8787', status = () => {}) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const { z } = await import('zod')
  const dir = mkdtempSync(join(tmpdir(), 'lingxi-channel-'))
  const prefix = name.toUpperCase()
  const client = new Client({ name: 'lingxi', version: '1.0.0' })
  const clean = () => rmSync(dir, { recursive: true, force: true })
  process.once('exit', clean)
  writeFileSync(
    join(dir, 'access.json'),
    JSON.stringify({ dmPolicy: 'allowlist', allowFrom: allow, groups: {}, pending: {} }),
  )
  const env = {
    [prefix + '_STATE_DIR']: dir, [prefix + '_ACCESS_MODE']: 'static', FAKECHAT_PORT: port,
    LINGXI_IM_TEXT_ONLY: '1',
  }
  if (name === 'fakechat' && process.env.LINGXI_IM_INSTANCE)
    env.LINGXI_IM_INSTANCE = process.env.LINGXI_IM_INSTANCE
  if (token) env[prefix + '_BOT_TOKEN'] = token
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--no-install', '--no-env-file', join(import.meta.dir, 'vendor', name, 'server.ts')],
    env,
    stderr: 'ignore',
  })
  client.setNotificationHandler(
    z.object({
      method: z.literal('notifications/lingxi/im_status'),
      params: z.object({ state: z.enum(['connected', 'retrying', 'running']) }),
    }),
    ({ params }) => status(params.state),
  )
  const deliver = channel(name, receive, (request) => client.callTool(request))
  client.setNotificationHandler(
    z.object({
      method: z.literal('notifications/claude/channel'),
      params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()) }),
    }),
    (notice) => {
      deliver(notice)
    },
  )
  await client.connect(transport)
  if (!client.getServerCapabilities()?.experimental?.['claude/channel']) {
    await client.close()
    throw Error('channel capability')
  }
  client.onclose = () => {
    console.error('Channel closed')
    process.exit(1)
  }
  return async () => {
    client.onclose = undefined
    await client.close()
    clean()
  }
}
