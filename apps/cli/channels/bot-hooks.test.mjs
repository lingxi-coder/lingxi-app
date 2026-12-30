import { test, expect } from 'bun:test'
import { webhook } from './webhooks.mjs'
import { bridge } from './bridge.mjs'

const app = '00000000-0000-0000-0000-000000000001'
const tenant = '00000000-0000-0000-0000-000000000002'
const user = '00000000-0000-0000-0000-000000000003'
const url = 'https://example.invalid/events'
const service = 'https://smba.trafficmanager.net/amer/'
const chat = {
  type: 'MESSAGE', space: { name: 'spaces/test', spaceType: 'DIRECT_MESSAGE' },
  user: { name: 'users/123' },
  message: { name: 'spaces/test/messages/1', sender: { name: 'users/123', type: 'HUMAN' },
    space: { name: 'spaces/test' }, text: 'hello' },
}
const activity = {
  type: 'message', channelId: 'msteams', serviceUrl: service, id: '123',
  from: { id: '29:mock', aadObjectId: user }, recipient: { id: '28:' + app },
  channelData: { tenant: { id: tenant } }, conversation: { id: 'a:1', conversationType: 'personal' },
  text: 'hello',
}
const qq = { op: 0, t: 'C2C_MESSAGE_CREATE', d: { id: '1', content: 'hello', author: { user_openid: 'Alice' } } }
function fixture(name, opts = {}) {
  const calls = [], turns = [], errors = [], checks = []
  const config = { APP_ID: name === 'qq' ? '123' : app, APP_SECRET: 'test-only', TENANT_ID: tenant, AUDIENCE: url }
  const claims = name === 'teams' ? { aud: app, serviceurl: service }
    : { aud: url, email: 'chat@system.gserviceaccount.com', email_verified: true }
  const endorsements = ['msteams']
  const auth = {
    keys: { jwks: () => ({ keys: [{ kid: 'fixture', endorsements }] }) },
    verifyToken: async (_, __, options) => {
      checks.push(options)
      return { payload: claims, protectedHeader: { kid: 'fixture' } }
    },
  }
  const receive = bridge(['Alice', user, 'users/123'], opts.ask ?? (async text => {
    turns.push(text)
    return { text: 'echo ' + text, session: 'test' }
  }), e => errors.push(e.message))
  let pending
  const handle = webhook(name, k => config[k], opts.enqueue ?? ((...args) => pending = receive(...args)), undefined, {
    auth, signature: { check: data => data.toString().endsWith(JSON.stringify(qq)), challenge: data => data.toString() },
    http: async (url, options) => {
      calls.push({ url, options })
      return calls.length === 1 ? { access_token: 'mock', expires_in: '3600' } : { id: 'sent' }
    }, ...opts,
  })
  const post = (event, headers = {}) => handle(new Request(url, { method: 'POST', headers: {
    authorization: 'Bearer mock', 'x-signature-timestamp': String(Math.floor(Date.now() / 1000)),
    'x-signature-ed25519': '00'.repeat(64), ...headers,
  }, body: JSON.stringify(event) }))
  return { post, calls, turns, errors, checks, claims, endorsements, drain: () => pending }
}

test('QQ signed C2C dispatch, deduplication and passive reply', async () => {
  const f = fixture('qq')
  expect((await f.post(qq, { 'x-signature-timestamp': '1000000000' })).status).toBe(403)
  expect((await f.post({ ...qq, t: 'tampered' })).status).toBe(403)
  expect(await (await f.post(qq)).json()).toEqual({ op: 12, d: 0 })
  await f.drain()
  await f.post(qq)
  expect(f.turns).toEqual(['hello'])
  expect(f.calls.map(x => x.url)).toEqual(['https://bots.qq.com/app/getAppAccessToken', 'https://api.sgroup.qq.com/v2/users/Alice/messages'])
  expect(JSON.parse(f.calls[1].options.body)).toEqual({ msg_id: '1', msg_seq: 1, msg_type: 0, content: 'echo hello' })
  expect(f.calls[1].options.headers.Authorization).toBe('QQBot mock')
})
test('QQ validates challenge before signing and ignores groups and nonmembers', async () => {
  const f = fixture('qq', { signature: { check: () => true, challenge: data => data.toString() } })
  expect(await (await f.post({ op: 13, d: { plain_token: 'plain', event_ts: '123' } })).json())
    .toEqual({ plain_token: 'plain', signature: '123plain' })
  await f.post({ ...qq, t: 'GROUP_AT_MESSAGE_CREATE' })
  await f.post({ ...qq, d: { ...qq.d, author: { user_openid: 'Bob' } } })
  expect(f.turns).toEqual([])
})
test('Teams validates tenant, service, audience, endorsement and personal scope before reply', async () => {
  const f = fixture('teams')
  for (const bad of [{ serviceUrl: 'https://example.invalid/' }, { channelData: {} }, { recipient: { id: '28:wrong' } }])
    expect((await f.post({ ...activity, ...bad })).status).toBe(403)
  f.claims.serviceurl = 'https://example.invalid/'
  expect((await f.post({ ...activity, serviceUrl: f.claims.serviceurl })).status).toBe(403)
  f.claims.serviceurl = service
  f.endorsements.pop()
  expect((await f.post(activity)).status).toBe(403)
  f.endorsements.push('msteams')
  await f.post({ ...activity, conversation: { conversationType: 'channel' } })
  expect(f.turns).toEqual([])
  expect((await f.post(activity)).status).toBe(200)
  await f.drain()
  expect(f.checks[0]).toMatchObject({ issuer: 'https://api.botframework.com', audience: app, algorithms: ['RS256'] })
  expect(f.calls[0].url).toBe('https://login.microsoftonline.com/' + tenant + '/oauth2/v2.0/token')
  expect(f.calls[1].url).toBe(service + 'v3/conversations/a%3A1/activities/123')
  expect(JSON.parse(f.calls[1].options.body).text).toBe('echo hello')
})
test('Chat checks principal, audience, DM, dedup and synchronous response', async () => {
  const f = fixture('googlechat')
  f.claims.email_verified = false
  expect((await f.post(chat)).status).toBe(403)
  f.claims.email_verified = true
  f.claims.aud = 'https://wrong.invalid/'
  expect((await f.post(chat)).status).toBe(403)
  f.claims.aud = url
  await f.post({ ...chat, space: { ...chat.space, spaceType: 'SPACE' } })
  await f.post({ ...chat, user: { name: 'users/321' } })
  expect(f.turns).toEqual([])
  expect(await (await f.post(chat)).json()).toEqual({ text: 'echo hello' })
  expect(await (await f.post(chat)).text()).toBe('')
  expect(f.checks[0].audience).toBe(url)
  expect(f.turns).toEqual(['hello'])
})
test('Chat deadline suppresses late reply and reports delivery error', async () => {
  let finish
  const f = fixture('googlechat', { budget: 5, ask: () => new Promise(resolve => { finish = resolve }) })
  expect(await (await f.post(chat)).text()).toBe('')
  finish({ text: 'late' })
  await f.drain()
  expect(f.errors).toEqual(['Chat deadline'])
})
test.skipIf(process.env.LOCAL_MCP_TEST !== '1')('real JWT parser rejects malformed input before discovery, busy callbacks retry', async () => {
  for (const [name, event] of [['teams', activity], ['googlechat', chat]]) {
    const f = fixture(name, { auth: undefined })
    expect((await f.post(event)).status).toBe(403)
    expect(f.turns).toEqual([])
    const busy = fixture(name, { enqueue: (_, retry) => retry() })
    expect((await busy.post(event)).status).toBe(503)
  }
})

test.skipIf(process.env.LOCAL_MCP_TEST !== '1')('desktop workers listen, reject unsigned requests and release their ports', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  for (const name of ['qq', 'teams', 'googlechat']) {
    const dir = mkdtempSync(join(tmpdir(), 'lingxi-hooks-'))
    const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
    const port = reserve.port
    await reserve.stop(true)
    const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', 'main.mjs', name, '--desktop'], {
      cwd: import.meta.dir, env: { LINGXI_IM_STATE: dir, LINGXI_IM_CLI: '/nonexistent' },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    })
    const local = 'http://127.0.0.1:' + port + '/events'
    try {
      child.stdin.write(JSON.stringify({
        ALLOW: name === 'qq' ? 'Alice' : name === 'teams' ? user : 'users/123',
        PORT: String(port), APP_ID: name === 'qq' ? '123' : app, TENANT_ID: tenant,
        APP_SECRET: 'test-only', AUDIENCE: url,
      }) + '\n')
      child.stdin.flush()
      let output = ''
      for await (const chunk of child.stdout) {
        output += Buffer.from(chunk).toString()
        if (output.includes('"status":"listening"')) break
      }
      expect(output).toContain('"status":"listening"')
      expect(output).not.toContain('test-only')
      const res = await fetch(local, { method: 'POST', body: '{}', headers: {
        'x-signature-timestamp': String(Math.floor(Date.now() / 1000)), 'x-signature-ed25519': '00'.repeat(64),
      } })
      expect(res.status).toBe(403)
      child.stdin.end()
      expect(await child.exited).toBe(0)
      const check = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response() })
      await check.stop(true)
    } finally {
      if (child.exitCode == null && child.signalCode == null) child.kill()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}, 15000)
