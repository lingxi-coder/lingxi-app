// The SDK's onStart runs before getUpdates. Count conflicts until a poll
// actually succeeds, including empty long-poll responses.
export async function pollTelegram(bot, onStart, status, stopped, sleep, authFailed = () => process.exit(1)) {
  let attempts = 0, conflicts = 0
  const webhook = new Error('Existing Telegram webhook')
  let connected
  function report(ok) {
    if (ok) attempts = conflicts = 0
    if (connected !== ok) status(ok ? 'connected' : 'retrying')
    connected = ok
  }
  bot.api.config.use(async (next, method, payload, signal) => {
    // bot.start() unconditionally deletes the webhook. Never mutate the bot's
    // webhook, even if it was installed between the preflight and startup.
    if (method === 'deleteWebhook') return { ok: true, result: true }
    if (method !== 'getUpdates') return next(method, payload, signal)
    try {
      const result = await next(method, payload, signal)
      // grammY handles 403 inside its polling loop and never rejects start().
      if (!stopped() && !result.ok && [401, 403].includes(result.error_code)) authFailed()
      if (!stopped()) report(result.ok)
      return result
    } catch (error) {
      if (!stopped()) report(false)
      throw error
    }
  })
  while (!stopped()) {
    try {
      const info = await bot.api.getWebhookInfo()
      if (info.url) throw webhook
      if (!stopped()) await bot.start({ onStart })
      return
    } catch (error) {
      if (stopped()) return
      if (error === webhook || [401, 403].includes(error?.error_code)) throw error
      report(false)
      attempts++
      conflicts = error?.error_code === 409 ? conflicts + 1 : 0
      if (conflicts >= 8) throw error
      await sleep(Math.min(1000 * attempts, 15000))
    }
  }
}
