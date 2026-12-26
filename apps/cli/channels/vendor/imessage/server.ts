#!/usr/bin/env bun
// Modified by LingXi: isolated state and static access, see ../../NOTICE.md.
/// <reference types="bun-types" />
/**
 * iMessage channel for Claude Code — direct chat.db + AppleScript.
 *
 * Reads ~/Library/Messages/chat.db (SQLite) for history and new-message
 * polling. Sends via `osascript` → Messages.app. No external server.
 *
 * Requires:
 *   - Full Disk Access for the process running bun (System Settings → Privacy
 *     & Security → Full Disk Access). Without it, chat.db is unreadable.
 *   - Automation permission for Messages (auto-prompts on first send).
 *
 * Self-contained MCP server with access control: pairing, allowlists, group
 * support. State in ~/.claude/channels/imessage/access.json, managed by the
 * /imessage:access skill.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { Database } from 'bun:sqlite'
import { chatAccess, pageSize, pollSQL } from './queries'
import { execFile, type ChildProcess } from 'child_process'
import { randomBytes } from 'crypto'
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, statSync, renameSync, realpathSync } from 'fs'
import { homedir } from 'os'
import { join, basename, sep } from 'path'

const STATIC = process.env.IMESSAGE_ACCESS_MODE === 'static'
const APPEND_SIGNATURE = process.env.IMESSAGE_APPEND_SIGNATURE !== 'false'
// SMS sender IDs are spoofable; iMessage is Apple-ID-authenticated. Default
// drops SMS/RCS so a forged sender can't reach the gate. Opt in only if you
// understand the risk.
const ALLOW_SMS = process.env.IMESSAGE_ALLOW_SMS === 'true'
const SIGNATURE = '\nSent by IM Assistant'
const CHAT_DB =
  process.env.IMESSAGE_DB_PATH ?? join(homedir(), 'Library', 'Messages', 'chat.db')

const STATE_DIR = process.env.IMESSAGE_STATE_DIR!
const ACCESS_FILE = join(STATE_DIR, 'access.json')
const APPROVED_DIR = join(STATE_DIR, 'approved')

// Last-resort safety net — without these the process dies silently on any
// unhandled promise rejection. With them it logs and keeps serving tools.
process.on('unhandledRejection', err => {
  process.stderr.write(`imessage channel: unhandled rejection: ${err}\n`)
})
process.on('uncaughtException', err => {
  process.stderr.write(`imessage channel: uncaught exception: ${err}\n`)
})


let db: Database
try {
  db = new Database(CHAT_DB, { readonly: true })
  db.query('SELECT ROWID FROM message LIMIT 1').get()
} catch (err) {
  process.stderr.write(
    `imessage channel: cannot read ${CHAT_DB}\n` +
    `  ${err instanceof Error ? err.message : String(err)}\n` +
    `  Grant Full Disk Access to your terminal (or the bun binary) in\n` +
    `  System Settings → Privacy & Security → Full Disk Access.\n`,
  )
  process.exit(1)
}

// Core Data epoch: 2001-01-01 UTC. message.date is nanoseconds since then.
const APPLE_EPOCH_MS = 978307200000
const appleDate = (ns: number): Date => new Date(ns / 1e6 + APPLE_EPOCH_MS)

// Newer macOS stores text in attributedBody (typedstream NSAttributedString)
// when the plain `text` column is null. Extract the NSString payload.
function parseAttributedBody(blob: Uint8Array | null): string | null {
  if (!blob) return null
  const buf = Buffer.from(blob)
  let i = buf.indexOf('NSString')
  if (i < 0) return null
  i += 'NSString'.length
  // Skip class metadata until the '+' (0x2B) marking the inline string payload.
  while (i < buf.length && buf[i] !== 0x2B) i++
  if (i >= buf.length) return null
  i++
  // Streamtyped length prefix: small lengths are literal bytes; 0x81/0x82/0x83
  // escape to 1/2/3-byte little-endian lengths respectively.
  let len: number
  const b = buf[i++]
  if (b === 0x81) { len = buf[i]; i += 1 }
  else if (b === 0x82) { len = buf.readUInt16LE(i); i += 2 }
  else if (b === 0x83) { len = buf.readUIntLE(i, 3); i += 3 }
  else { len = b }
  if (i + len > buf.length) return null
  return buf.toString('utf8', i, i + len)
}

type Row = {
  rowid: number
  guid: string
  text: string | null
  attributedBody: Uint8Array | null
  date: number
  is_from_me: number
  cache_has_attachments: number
  service: string | null
  handle_id: string | null
  chat_guid: string
  chat_style: number | null
}

const qWatermark = db.query<{ max: number | null }, []>('SELECT MAX(ROWID) AS max FROM message')

const qPoll = db.query<Row, [number]>(pollSQL)

const qHistory = db.query<Row, [string, number]>(`
  SELECT m.ROWID AS rowid, m.guid, m.text, m.attributedBody, m.date, m.is_from_me,
         m.cache_has_attachments, m.service, h.id AS handle_id, c.guid AS chat_guid, c.style AS chat_style
  FROM message m
  JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
  JOIN chat c ON c.ROWID = cmj.chat_id
  LEFT JOIN handle h ON h.ROWID = m.handle_id
  WHERE c.guid = ?
  ORDER BY m.date DESC
  LIMIT ?
`)

const chats = chatAccess(db)

// Participants of a chat (other than yourself). For DMs this is one handle;
// for groups it's everyone in chat_handle_join.
const qChatParticipants = db.query<{ id: string }, [string]>(`
  SELECT DISTINCT h.id FROM handle h
  JOIN chat_handle_join chj ON chj.handle_id = h.ROWID
  JOIN chat c ON c.ROWID = chj.chat_id
  WHERE c.guid = ?
`)

// Group-chat display name and style. display_name is NULL for DMs and
// unnamed groups; populated when the user has named the group in Messages.
const qChatInfo = db.query<{ display_name: string | null; style: number }, [string]>(`
  SELECT display_name, style FROM chat WHERE guid = ?
`)

type AttRow = { filename: string | null; mime_type: string | null; transfer_name: string | null }
const qAttachments = db.query<AttRow, [number]>(`
  SELECT a.filename, a.mime_type, a.transfer_name
  FROM attachment a
  JOIN message_attachment_join maj ON maj.attachment_id = a.ROWID
  WHERE maj.message_id = ?
  ORDER BY a.ROWID
`)

// Your own addresses, from message.account ("E:you@icloud.com" / "p:+1555...")
// on rows you sent. Don't supplement with chat.last_addressed_handle — on
// machines with SMS history that column is polluted with short codes and
// other people's numbers, not just your own identities.
const SELF = new Set<string>()
{
  type R = { addr: string }
  const norm = (s: string) => (/^[A-Za-z]:/.test(s) ? s.slice(2) : s).toLowerCase()
  for (const { addr } of db.query<R, []>(
    `SELECT DISTINCT account AS addr FROM message WHERE is_from_me = 1 AND account IS NOT NULL AND account != '' LIMIT 50`,
  ).all()) SELF.add(norm(addr))
}

// --- access control ----------------------------------------------------------

type PendingEntry = {
  senderId: string
  chatId: string
  createdAt: number
  expiresAt: number
  replies: number
}

type GroupPolicy = {
  requireMention: boolean
  allowFrom: string[]
}

type Access = {
  dmPolicy: 'pairing' | 'allowlist' | 'disabled'
  allowFrom: string[]
  groups: Record<string, GroupPolicy>
  pending: Record<string, PendingEntry>
  mentionPatterns?: string[]
  textChunkLimit?: number
  chunkMode?: 'length' | 'newline'
}

// Default is allowlist, not pairing. Unlike Discord/Telegram where a bot has
// its own account and only people seeking it DM it, this server reads your
// personal chat.db — every friend's text hits the gate. Pairing-by-default
// means unsolicited "Pairing code: ..." autoreplies to anyone who texts you.
// Self-chat bypasses the gate (see handleInbound), so the owner's own texts
// work out of the box without any allowlist entry.
function defaultAccess(): Access {
  return { dmPolicy: 'allowlist', allowFrom: [], groups: {}, pending: {} }
}

const MAX_CHUNK_LIMIT = 10000
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024

// reply's files param takes any path. access.json ships as an attachment.
// Claude can already Read+paste file contents, so this isn't a new exfil
// channel for arbitrary paths — but the server's own state is the one thing
// Claude has no reason to ever send. No inbox carve-out: iMessage attachments
// live under ~/Library/Messages/Attachments/, outside STATE_DIR.
function assertSendable(f: string): void {
  let real, stateReal: string
  try {
    real = realpathSync(f)
    stateReal = realpathSync(STATE_DIR)
  } catch { return } // statSync will fail properly; or STATE_DIR absent → nothing to leak
  if (real.startsWith(stateReal + sep)) {
    throw new Error(`refusing to send channel state: ${f}`)
  }
}

function readAccessFile(): Access {
  try {
    const raw = readFileSync(ACCESS_FILE, 'utf8')
    const parsed = JSON.parse(raw) as Partial<Access>
    return {
      dmPolicy: parsed.dmPolicy ?? 'allowlist',
      allowFrom: parsed.allowFrom ?? [],
      groups: parsed.groups ?? {},
      pending: parsed.pending ?? {},
      mentionPatterns: parsed.mentionPatterns,
      textChunkLimit: parsed.textChunkLimit,
      chunkMode: parsed.chunkMode,
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultAccess()
    try { renameSync(ACCESS_FILE, `${ACCESS_FILE}.corrupt-${Date.now()}`) } catch {}
    process.stderr.write(`imessage: access.json is corrupt, moved aside. Starting fresh.\n`)
    return defaultAccess()
  }
}

// In static mode, access is snapshotted at boot and never re-read or written.
// Pairing requires runtime mutation, so it's downgraded to allowlist.
const BOOT_ACCESS: Access | null = STATIC
  ? (() => {
      const a = readAccessFile()
      if (a.dmPolicy === 'pairing') {
        process.stderr.write(
          'imessage channel: static mode — dmPolicy "pairing" downgraded to "allowlist"\n',
        )
        a.dmPolicy = 'allowlist'
      }
      a.pending = {}
      return a
    })()
  : null

function loadAccess(): Access {
  return BOOT_ACCESS ?? readAccessFile()
}

function saveAccess(a: Access): void {
  if (STATIC) return
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
  const tmp = ACCESS_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(a, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, ACCESS_FILE)
}

// chat.db has every text macOS received, gated or not. chat_messages scopes
// reads to chats you've opened: self-chat, allowlisted DMs, configured groups.
function allowedHandles(access: Access) {
  return new Set([...access.allowFrom.map(h => h.toLowerCase()), ...SELF])
}
const staticHandles = BOOT_ACCESS && allowedHandles(BOOT_ACCESS)
const staticSenders = BOOT_ACCESS && new Set(BOOT_ACCESS.allowFrom)

function pruneExpired(a: Access): boolean {
  const now = Date.now()
  let changed = false
  for (const [code, p] of Object.entries(a.pending)) {
    if (p.expiresAt < now) {
      delete a.pending[code]
      changed = true
    }
  }
  return changed
}

type GateInput = {
  senderId: string
  chatGuid: string
  isGroup: boolean
  text: string
}

type GateResult =
  | { action: 'deliver' }
  | { action: 'drop' }
  | { action: 'pair'; code: string; isResend: boolean }

function gate(input: GateInput): GateResult {
  const access = loadAccess()
  const pruned = pruneExpired(access)
  if (pruned) saveAccess(access)

  if (access.dmPolicy === 'disabled') return { action: 'drop' }

  if (!input.isGroup) {
    if (staticSenders?.has(input.senderId) ?? access.allowFrom.includes(input.senderId)) return { action: 'deliver' }
    if (access.dmPolicy === 'allowlist') return { action: 'drop' }

    for (const [code, p] of Object.entries(access.pending)) {
      if (p.senderId === input.senderId) {
        // Reply twice max (initial + one reminder), then go silent.
        if ((p.replies ?? 1) >= 2) return { action: 'drop' }
        p.replies = (p.replies ?? 1) + 1
        saveAccess(access)
        return { action: 'pair', code, isResend: true }
      }
    }
    if (Object.keys(access.pending).length >= 3) return { action: 'drop' }

    const code = randomBytes(3).toString('hex')
    const now = Date.now()
    access.pending[code] = {
      senderId: input.senderId,
      chatId: input.chatGuid,
      createdAt: now,
      expiresAt: now + 60 * 60 * 1000,
      replies: 1,
    }
    saveAccess(access)
    return { action: 'pair', code, isResend: false }
  }

  const policy = access.groups[input.chatGuid]
  if (!policy) return { action: 'drop' }
  const groupAllowFrom = policy.allowFrom ?? []
  const requireMention = policy.requireMention ?? true
  if (groupAllowFrom.length > 0 && !groupAllowFrom.includes(input.senderId)) {
    return { action: 'drop' }
  }
  if (requireMention && !isMentioned(input.text, access.mentionPatterns)) {
    return { action: 'drop' }
  }
  return { action: 'deliver' }
}

// iMessage has no structured mentions. Regex only.
function isMentioned(text: string, patterns?: string[]): boolean {
  for (const pat of patterns ?? []) {
    try {
      if (new RegExp(pat, 'i').test(text)) return true
    } catch {}
  }
  return false
}

// The /imessage:access skill drops approved/<senderId> (contents = chatGuid)
// when pairing succeeds. Poll for it, send confirmation, clean up.
function checkApprovals(): void {
  let files: string[]
  try {
    files = readdirSync(APPROVED_DIR)
  } catch {
    return
  }
  for (const senderId of files) {
    const file = join(APPROVED_DIR, senderId)
    let chatGuid: string
    try {
      chatGuid = readFileSync(file, 'utf8').trim()
    } catch {
      rmSync(file, { force: true })
      continue
    }
    if (!chatGuid) {
      rmSync(file, { force: true })
      continue
    }
    void sendText(chatGuid, "Paired! Say hi to Claude.").then(err => {
      if (err) process.stderr.write('imessage channel: approval confirm failed\n')
    })
    rmSync(file, { force: true })
  }
}

if (!STATIC) setInterval(checkApprovals, 5000).unref()

// --- sending -----------------------------------------------------------------

// Text and chat GUID go through argv — AppleScript `on run` receives them as a
// list, so no escaping of user content into source is ever needed.
const SEND_SCRIPT = `on run argv
  tell application "Messages" to send (item 1 of argv) to chat id (item 2 of argv)
end run`

const SEND_FILE_SCRIPT = `on run argv
  tell application "Messages" to send (POSIX file (item 1 of argv)) to chat id (item 2 of argv)
end run`

// Echo filter for self-chat. osascript gives no GUID back, so we match on
// (chat, normalised-text) within a short window. '\x00att' keys attachment sends.
// Normalise aggressively: macOS Messages can mangle whitespace, smart-quote,
// or round-trip through attributedBody — so we trim, collapse runs of
// whitespace, and cap length so minor trailing diffs don't break the match.
const ECHO_WINDOW_MS = 15000
const echo = new Map<string, number>()

function echoKey(raw: string): string {
  return raw
    .replace(/\s*Sent by IM Assistant\s*$/, '')
    .replace(/[\u200d\ufe00-\ufe0f]/g, '')    // ZWJ + variation selectors — chat.db is inconsistent about these
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 120)
}

function consumeEcho(chatGuid: string, key: string): boolean {
  const k = `${chatGuid}\x00${echoKey(key)}`
  const t = echo.get(k)
  if (t == null || Date.now() - t > ECHO_WINDOW_MS) return false
  echo.delete(k)
  return true
}

const scripts = new Set<ChildProcess>()
function sendScript(chatGuid: string, value: string, script: string, echoValue: string) {
  return new Promise<string | null>(resolve => {
    const now = Date.now()
    for (const [k, t] of echo) if (now - t > ECHO_WINDOW_MS) echo.delete(k)
    const key = chatGuid + '\x00' + echoKey(echoValue)
    const child = execFile('osascript', ['-', value, chatGuid], {
      timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 65536,
    }, error => {
      scripts.delete(child)
      // Polling may have already consumed the echo before osascript exited.
      if (echo.get(key) === Infinity) {
        if (error) echo.delete(key)
        else echo.set(key, Date.now())
      }
      resolve(error ? 'osascript failed or timed out' : null)
    })
    scripts.add(child)
    echo.set(key, Infinity)
    child.stdin?.on('error', () => {})
    child.stdin?.end(script)
  })
}

function sendText(chatGuid: string, text: string) {
  return sendScript(chatGuid, text, SEND_SCRIPT, text)
}

function sendAttachment(chatGuid: string, filePath: string) {
  return sendScript(chatGuid, filePath, SEND_FILE_SCRIPT, '\x00att')
}

function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {
  if (text.length <= limit) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = limit
    if (mode === 'newline') {
      const para = rest.lastIndexOf('\n\n', limit)
      const line = rest.lastIndexOf('\n', limit)
      const space = rest.lastIndexOf(' ', limit)
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit
    }
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) out.push(rest)
  return out
}

function messageText(r: Row): string {
  return r.text ?? parseAttributedBody(r.attributedBody) ?? ''
}

// Build a human-readable header for one conversation. Labels DM vs group and
// lists participants so the assistant can tell threads apart at a glance.
function conversationHeader(guid: string): string {
  const info = qChatInfo.get(guid)
  const participants = qChatParticipants.all(guid).map(p => p.id)
  const who = participants.length > 0 ? participants.join(', ') : guid
  if (info?.style === 43) {
    const name = info.display_name ? `"${info.display_name}" ` : ''
    return `=== Group ${name}(${who}) ===`
  }
  return `=== DM with ${who} ===`
}

// Render one chat's messages as a conversation block: header, then one line
// per message with a local-time stamp. A date line is inserted whenever the
// calendar day rolls over so long histories stay readable without repeating
// the full date on every row.
function renderConversation(guid: string, rows: Row[]): string {
  const lines: string[] = [conversationHeader(guid)]
  let lastDay = ''
  for (const r of rows) {
    const d = appleDate(r.date)
    const day = d.toDateString()
    if (day !== lastDay) {
      lines.push(`-- ${day} --`)
      lastDay = day
    }
    const hhmm = d.toTimeString().slice(0, 5)
    const who = r.is_from_me ? 'me' : (r.handle_id ?? 'unknown')
    const atts = r.cache_has_attachments ? ' [attachment]' : ''
    // Tool results are newline-joined; a multi-line message would forge
    // adjacent rows. chat_messages is allowlist-scoped, but a configured group
    // can still have untrusted members.
    const text = messageText(r).replace(/[\r\n]+/g, ' ⏎ ')
    lines.push(`[${hhmm}] ${who}: ${text}${atts}`)
  }
  return lines.join('\n')
}

// --- mcp ---------------------------------------------------------------------

const mcp = new Server(
  { name: 'imessage', version: '1.0.0' },
  { capabilities: { tools: {}, experimental: { 'claude/channel': {} } } },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description:
        'Reply on iMessage. Pass chat_id from the inbound message. Optionally pass files (absolute paths) to attach images or other files.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string' },
          text: { type: 'string' },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Absolute file paths to attach. Sent as separate messages after the text.',
          },
        },
        required: ['chat_id', 'text'],
      },
    },
    {
      name: 'chat_messages',
      description:
        'Fetch recent iMessage history as readable conversation threads. Each thread is labelled DM or Group with its participant list, followed by timestamped messages. Omit chat_guid to see all allowlisted chats at once; pass a specific chat_guid to drill into one thread. Reads chat.db directly — full native history, scoped to allowlisted chats only.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_guid: {
            type: 'string',
            description: 'A specific chat_id to read. Omit to read from every allowlisted chat.',
          },
          limit: {
            type: 'number',
            description: 'Max messages per chat (default 100, max 500).',
          },
        },
      },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  try {
    switch (req.params.name) {
      case 'reply': {
        const chat_id = args.chat_id as string
        const text = args.text as string
        const files = (args.files as string[] | undefined) ?? []

        const access = loadAccess()
        if (typeof chat_id !== 'string' || !chats.allows(chat_id, access.groups, staticHandles ?? allowedHandles(access))) {
          throw new Error(`chat ${chat_id} is not allowlisted — add via /imessage:access`)
        }

        for (const f of files) {
          assertSendable(f)
          const st = statSync(f)
          if (st.size > MAX_ATTACHMENT_BYTES) {
            throw new Error(`file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 100MB)`)
          }
        }

        const limit = Math.max(1, Math.min(access.textChunkLimit ?? MAX_CHUNK_LIMIT, MAX_CHUNK_LIMIT))
        const mode = access.chunkMode ?? 'length'
        const chunks = chunk(text, limit, mode)
        if (APPEND_SIGNATURE && chunks.length > 0) chunks[chunks.length - 1] += SIGNATURE
        let sent = 0

        for (let i = 0; i < chunks.length; i++) {
          const err = await sendText(chat_id, chunks[i])
          if (err) throw new Error(`chunk ${i + 1}/${chunks.length} failed (${sent} sent ok): ${err}`)
          sent++
        }
        for (const f of files) {
          const err = await sendAttachment(chat_id, f)
          if (err) throw new Error(`attachment ${basename(f)} failed (${sent} sent ok): ${err}`)
          sent++
        }

        return { content: [{ type: 'text', text: sent === 1 ? 'sent' : `sent ${sent} parts` }] }
      }
      case 'chat_messages': {
        const guid = args.chat_guid as string | undefined
        const limit = Number.isSafeInteger(args.limit) ? Math.max(1, Math.min(args.limit as number, 500)) : 100
        const access = loadAccess()
        const handles = staticHandles ?? allowedHandles(access)
        if (guid != null && (typeof guid !== 'string' || !chats.allows(guid, access.groups, handles))) {
          throw new Error(`chat ${guid} is not allowlisted — add via /imessage:access`)
        }
        const targets = guid == null ? chats.all(access.groups, handles) : [guid]
        if (targets.length === 0) {
          return { content: [{ type: 'text', text: '(no allowlisted chats — configure via /imessage:access)' }] }
        }
        const blocks: string[] = []
        for (const g of targets) {
          const rows = qHistory.all(g, limit).reverse()
          if (rows.length === 0 && guid == null) continue
          blocks.push(rows.length === 0
            ? `${conversationHeader(g)}\n(no messages)`
            : renderConversation(g, rows))
        }
        const out = blocks.length === 0 ? '(no messages)' : blocks.join('\n\n')
        return { content: [{ type: 'text', text: out }] }
      }
      default:
        return {
          content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }],
          isError: true,
        }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      content: [{ type: 'text', text: `${req.params.name} failed: ${msg}` }],
      isError: true,
    }
  }
})

await mcp.connect(new StdioServerTransport())

// When Claude Code closes the MCP connection, stdin gets EOF. Without this
// the poll interval keeps the process alive forever as a zombie holding the
// chat.db handle open.
let shuttingDown = false
function shutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  for (const child of scripts) child.kill('SIGKILL')
  process.stderr.write('imessage channel: shutting down\n')
  try { db.close() } catch {}
  process.exit(0)
}
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

// --- inbound poll ------------------------------------------------------------

// Start at current MAX(ROWID) — only deliver what arrives after boot.
let watermark = qWatermark.get()?.max ?? 0
process.stderr.write(`imessage channel: watching chat.db (watermark=${watermark})\n`)

let retryDelay = 0
function poll(): void {
  let rows: Row[]
  try {
    rows = qPoll.all(watermark)
  } catch {
    if (!retryDelay) {
      process.stderr.write('imessage channel: poll query failed, retrying\n')
      void mcp.notification({ method: 'notifications/lingxi/im_status', params: { state: 'retrying' } })
    }
    retryDelay = Math.min(30000, 2 * retryDelay || 1000)
    setTimeout(poll, retryDelay).unref()
    return
  }
  if (retryDelay) {
    retryDelay = 0
    void mcp.notification({ method: 'notifications/lingxi/im_status', params: { state: 'running' } })
  }
  for (const r of rows) {
    watermark = r.rowid
    try {
      handleInbound(r)
    } catch {
      // A malformed row must not interrupt later messages or the next page.
      process.stderr.write('imessage channel: invalid message skipped\n')
    }
  }
  setTimeout(poll, rows.length >= pageSize ? 0 : 1000).unref()
}

setTimeout(poll, 1000).unref()

function expandTilde(p: string): string {
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
}

function handleInbound(r: Row): void {
  if (!r.chat_guid) return
  if (!ALLOW_SMS && r.service !== 'iMessage') return

  // style 45 = DM, 43 = group. Drop unknowns rather than risk routing a
  // group message through the DM gate and leaking a pairing code.
  if (r.chat_style !== 45 && r.chat_style !== 43) {
    process.stderr.write('imessage channel: unknown chat.style — dropping\n')
    return
  }
  const isGroup = r.chat_style === 43
  if (r.is_from_me || !r.handle_id) return
  const sender = r.handle_id
  const isSelfChat = !isGroup && SELF.has(sender.toLowerCase())
  // Static mode has no pairing or mutable policy. Skip body decoding for
  // ineligible traffic, preserving the normal gate and self-chat echo filter.
  if (BOOT_ACCESS && !isSelfChat && (isGroup
    ? !Object.hasOwn(BOOT_ACCESS.groups, r.chat_guid)
    : !staticSenders?.has(sender))) return

  const text = messageText(r)
  const hasAttachments = r.cache_has_attachments === 1
  // trim() catches tapbacks/receipts synced from other devices — those land
  // as whitespace-only rows.
  if (!text.trim() && !hasAttachments) return

  // Self-chat: in a DM to yourself, both your typed input and our osascript
  // echoes arrive as is_from_me=0 with handle_id = your own address. Filter
  // echoes by recently-sent text; bypass the gate for what's left.
  if (isSelfChat && consumeEcho(r.chat_guid, text || '\x00att')) return
  if (!text.trim()) return

  // Self-chat bypasses access control — you're the owner.
  if (!isSelfChat) {
    const result = gate({
      senderId: sender,
      chatGuid: r.chat_guid,
      isGroup,
      text,
    })

    if (result.action === 'drop') return

    if (result.action === 'pair') {
      const lead = result.isResend ? 'Still pending' : 'Pairing required'
      void sendText(
        r.chat_guid,
        `${lead} — run in Claude Code:\n\n/imessage:access pair ${result.code}`,
      ).then(err => {
        if (err) process.stderr.write('imessage channel: pairing code send failed\n')
      })
      return
    }
  }

  // attachment.filename is an absolute path (sometimes tilde-prefixed) —
  // already on disk, no download. Collect every image, in attachment ROWID order.
  const imagePaths: string[] = []
  if (hasAttachments && !process.env.LINGXI_IM_TEXT_ONLY) {
    for (const att of qAttachments.all(r.rowid)) {
      if (!att.filename) continue
      if (att.mime_type && !att.mime_type.startsWith('image/')) continue
      imagePaths.push(expandTilde(att.filename))
    }
  }

  // Image paths go in meta only — an in-content "[image attached — read: PATH]"
  // annotation is forgeable by any allowlisted sender typing that string.
  // One key per image: image_path, image_path_2, image_path_3, ... (Claude
  // Code accepts only string meta values, so no array).
  const imageMeta: Record<string, string> = {}
  imagePaths.forEach((p, i) => {
    imageMeta[i === 0 ? 'image_path' : `image_path_${i + 1}`] = p
  })
  const content = text

  void mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content,
      meta: {
        chat_id: r.chat_guid,
        message_id: r.guid,
        user: sender,
        ts: appleDate(r.date).toISOString(),
        ...imageMeta,
      },
    },
  })
}
