// Keep original whitespace, graphemes and platform UTF-16 limits. Very long
// individual graphemes fall back to code point boundaries.
export function chunk(text, limit, mode) {
  if (text.length <= limit) return [text]
  const result = []
  let start = 0
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  let boundary = 0, preferred = 0
  for (const { index, segment } of segmenter.segment(text)) {
    const end = index + segment.length
    while (end - start > limit) {
      let cut = preferred > start + limit / 2 ? preferred : boundary
      if (cut <= start) {
        cut = start + limit
        if (text.charCodeAt(cut) >= 0xdc00 && text.charCodeAt(cut) <= 0xdfff) cut--
        if (cut <= start) throw Error('Chunk limit too small for character')
      }
      result.push(text.slice(start, cut))
      start = cut
    }
    boundary = end
    if (mode === 'newline' && /\s/.test(segment)) preferred = end
  }
  if (start < text.length) result.push(text.slice(start))
  return result
}

export function* deliveryParts(parts, signal) {
  for (const [index, part] of parts.entries()) {
    signal.throwIfAborted()
    yield [index, part]
  }
}

export function watchDiscord(client, status, terminal) {
  client.on('shardReconnecting', () => status('retrying'))
  client.on('shardDisconnect', terminal)
  client.on('shardResume', () => status('connected'))
  client.on('shardReady', () => status('connected'))
}

export function broadcastTo(clients, message) {
  let delivered = false
  const data = JSON.stringify(message)
  for (const ws of clients) {
    if (ws.readyState === 1 && ws.send(data) !== 0) delivered = true
  }
  if (!delivered) throw Error('No connected Fakechat receiver')
}
