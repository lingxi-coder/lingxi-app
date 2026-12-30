// Tencent botgo (Apache-2.0), interaction/signature/interaction.go and
// interaction/webhook/webhook.go. Ported to Node crypto and LingXi admission,
// with freshness checks and private messages only. See NOTICE.md.
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { request } from './polling.mjs'

const guid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const denied = () => new Response(null, { status: 403 })
const empty = () => new Response(null, { status: 200 })

function qqSignature(secret) {
  if (!secret) throw Error('QQ secret')
  let seed = Buffer.from(secret)
  while (seed.length < 32) seed = Buffer.concat([seed, seed])
  // RFC 8410 PKCS#8 Ed25519 seed, derived solely from the platform secret.
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed.subarray(0, 32)]),
    type: 'pkcs8', format: 'der',
  })
  const publicKey = createPublicKey(key)
  return {
    check: (data, signature) => verify(null, data, publicKey, signature),
    challenge: data => sign(null, data, key).toString('hex'),
  }
}

function json(body, authorization) {
  return {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(authorization && { Authorization: authorization }) },
  }
}

// One worker, one bot. Never retain tokens on disk or log response bodies.
function tokenSource(http, url, options) {
  let expires = 0, token
  return async () => {
    const now = Date.now()
    if (now < expires) return token
    const result = await http(url, options)
    if (typeof result.access_token !== 'string' || !result.access_token) throw Error('Bot authentication')
    expires = now + (Number(result.expires_in) - 60) * 1000
    return token = result.access_token
  }
}

function qq(get, receive, http, signature) {
  const appId = get('APP_ID'), clientSecret = get('APP_SECRET')
  if (!/^\d+$/.test(appId)) throw Error('QQ AppID')
  const key = signature ?? qqSignature(clientSecret)
  const token = tokenSource(http, 'https://bots.qq.com/app/getAppAccessToken', json({ appId, clientSecret }))
  return async req => {
    const ts = req.headers.get('x-signature-timestamp'), sig = req.headers.get('x-signature-ed25519')
    if (!/^\d{10}$/.test(ts) || Math.abs(Date.now() - Number(ts) * 1000) > 300000 ||
        !/^[a-f0-9]{128}$/i.test(sig)) return denied()
    const raw = Buffer.from(await req.arrayBuffer())
    if (!key.check(Buffer.concat([Buffer.from(ts), raw]), Buffer.from(sig, 'hex'))) return denied()
    const { op, t, d } = JSON.parse(raw.toString())
    if (op === 13) {
      if (typeof d?.plain_token !== 'string' || typeof d.event_ts !== 'string') return denied()
      return Response.json({ plain_token: d.plain_token, signature: key.challenge(Buffer.from(d.event_ts + d.plain_token)) })
    }
    if (op === 1) return Response.json({ op: 11, d })
    if (op === 0 && t === 'C2C_MESSAGE_CREATE') {
      const sender = d.author?.user_openid
      if (typeof sender !== 'string' || !/^[\w-]+$/.test(sender)) return denied()
      receive({ sender, room: sender, id: d.id, text: d.content, reply: async content => {
        const options = json({ msg_type: 0, msg_id: d.id, msg_seq: 1, content }, 'QQBot ' + await token())
        options.headers['X-Union-Appid'] = appId
        const result = await http('https://api.sgroup.qq.com/v2/users/' + sender + '/messages', options)
        if (!result.id) throw Error('QQ delivery')
      } })
    }
    return Response.json({ op: 12, d: 0 })
  }
}

function bearer(url, issuer, audience, teams, { verifyToken, keys } = {}) {
  // Keep the existing local and non-JWT channels independent of this SDK.
  if (!verifyToken) {
    const jose = require('jose')
    keys = jose.createRemoteJWKSet(new URL(url))
    verifyToken = jose.jwtVerify
  }
  return async req => {
    const match = /^Bearer ([^\s]+)$/i.exec(req.headers.get('authorization') ?? '')
    if (!match) return
    try {
      const { payload, protectedHeader } = await verifyToken(match[1], keys, {
        algorithms: ['RS256'], issuer, audience, requiredClaims: teams ? ['exp', 'nbf'] : ['exp', 'iat'],
      })
      if (payload.aud !== audience) return
      if (teams) {
        const matches = keys.jwks()?.keys.filter(k => k.kid === protectedHeader.kid)
        if (!protectedHeader.kid || matches?.length !== 1 || !matches[0].endorsements?.includes('msteams')) return
      }
      return payload
    } catch { return }
  }
}

function teams(get, receive, http, auth) {
  const tenant = get('TENANT_ID'), app = get('APP_ID')
  if (!guid.test(tenant) || !guid.test(app)) throw Error('Teams registration')
  const authenticate = bearer('https://login.botframework.com/v1/.well-known/keys',
    'https://api.botframework.com', app, true, auth)
  const token = tokenSource(http, 'https://login.microsoftonline.com/' + tenant + '/oauth2/v2.0/token', {
    method: 'POST', body: new URLSearchParams({
      client_id: app, client_secret: get('APP_SECRET'), grant_type: 'client_credentials',
      scope: 'https://api.botframework.com/.default',
    }),
  })
  return async req => {
    const claims = await authenticate(req)
    if (!claims) return denied()
    const event = await req.json()
    const { serviceUrl, conversation, id, from, recipient } = event
    if (event.channelId !== 'msteams' || event.channelData?.tenant?.id !== tenant ||
        (conversation?.tenantId && conversation.tenantId !== tenant) ||
        (claims.serviceurl ?? claims.serviceUrl) !== serviceUrl ||
        !/^https:\/\/smba\.trafficmanager\.net\/[a-z0-9-]+\/$/i.test(serviceUrl)) return denied()
    if (event.type !== 'message' || conversation?.conversationType !== 'personal' ||
        from?.role === 'bot' || !guid.test(from?.aadObjectId)) return empty()
    if (recipient?.id !== '28:' + app || !from.id ||
        ![conversation.id, id].every(x => typeof x === 'string' && x && !/^\.{1,2}$/.test(x))) return denied()
    const endpoint = serviceUrl + 'v3/conversations/' + encodeURIComponent(conversation.id) +
      '/activities/' + encodeURIComponent(id)
    receive({ sender: from.aadObjectId, room: conversation.id, id, text: event.text, reply: async text => {
      const result = await http(endpoint, json({
        type: 'message', textFormat: 'plain', text, replyToId: id, conversation: { id: conversation.id },
        from: { id: recipient.id }, recipient: { id: from.id },
      }, 'Bearer ' + await token()))
      if (!result.id) throw Error('Teams delivery')
    } })
    return empty()
  }
}

function googleChat(get, receive, auth, budget = 25000) {
  const audience = get('AUDIENCE')
  if (!/^https:\/\/[\w.-]+(?:\/[^?#\s]*)?$/.test(audience) || !URL.canParse(audience)) throw Error('Chat endpoint')
  const authenticate = bearer('https://www.googleapis.com/oauth2/v3/certs',
    ['accounts.google.com', 'https://accounts.google.com'], audience, false, auth)
  return async req => {
    const deadline = Date.now() + budget
    const claims = await authenticate(req)
    if (claims?.email !== 'chat@system.gserviceaccount.com' || claims.email_verified !== true) return denied()
    const { type, space, message, user } = await req.json()
    const sender = message?.sender?.name, room = space?.name
    if (type !== 'MESSAGE' || message?.sender?.type !== 'HUMAN' || user?.name !== sender ||
        !/^users\/\d+$/.test(sender) || !/^spaces\/[\w-]+$/.test(room) ||
        (space.spaceType ? space.spaceType !== 'DIRECT_MESSAGE' : space.type !== 'DM') ||
        (message.space && message.space.name !== room) || !message.name?.startsWith(room + '/messages/')) return empty()
    const thread = message.thread?.name
    if (space.sessionState === 'THREAD' && !thread?.startsWith(room + '/threads/')) return empty()
    const binding = space.sessionState === 'THREAD' ? thread : room
    // Classic Chat HTTP interactions have a 30 s response window. A late
    // model result must not be counted as a successfully delivered message.
    let response, timer, expired = false
    const turn = receive({ sender, room: binding, id: message.name, text: message.text, reply: text => {
      if (expired || Date.now() >= deadline || req.signal.aborted) throw Error('Chat deadline')
      response = Response.json({ text })
    } })
    if (!turn) return empty()
    try {
      await Promise.race([turn, new Promise(done => { timer = setTimeout(done, Math.max(0, deadline - Date.now())) })])
      return response ?? empty()
    } finally {
      expired = true
      clearTimeout(timer)
    }
  }
}

export function botHook(name, get, receive, { http = request, signature, auth, budget } = {}) {
  const handle = name === 'qq' ? qq(get, receive, http, signature)
    : name === 'teams' ? teams(get, receive, http, auth)
    : googleChat(get, receive, auth, budget)
  return req => req.method === 'POST' && new URL(req.url).pathname === '/events'
    ? handle(req) : new Response(null, { status: 404 })
}
