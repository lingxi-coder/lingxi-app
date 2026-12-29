# Sources and redistribution

## Direct copies and adaptations

Anthropic's [claude-plugins-official, revision 03ee161](https://github.com/anthropics/claude-plugins-official/tree/03ee161f621d745fa84a4b88e935cebdbf446fd3/external_plugins) supplies each corresponding server.ts below. The upstream per-directory LICENSE and package manifests were checked separately. Each server retains its upstream comments and has a LingXi modification notice. Permission request handlers and remote approvals were removed from the three IM servers. Telegram and Discord report transport status via MCP. Telegram also skips menu registration and media subscriptions, leaves existing webhooks intact and retries polling conflicts with backoff. LingXi’s polling helper is shipped alongside the server. No accompanying NOTICE was found for these directories. Distribute the license files with the code.

| Upstream directory | License retained | LingXi changes |
|---|---|---|
| [telegram](https://github.com/anthropics/claude-plugins-official/tree/03ee161f621d745fa84a4b88e935cebdbf446fd3/external_plugins/telegram) | [Apache-2.0](vendor/telegram/LICENSE) | Ephemeral state, environment-only bot token, no stale process termination |
| [discord](https://github.com/anthropics/claude-plugins-official/tree/03ee161f621d745fa84a4b88e935cebdbf446fd3/external_plugins/discord) | [Apache-2.0](vendor/discord/LICENSE) | Ephemeral state, environment-only bot token, suppress reply mentions, ignore attachment-only messages |
| [imessage](https://github.com/anthropics/claude-plugins-official/tree/03ee161f621d745fa84a4b88e935cebdbf446fd3/external_plugins/imessage) | [Apache-2.0](vendor/imessage/LICENSE) | Ephemeral state, IM Assistant signature and echo handling, reject unknown chat styles and attachment-only messages |
| [fakechat](https://github.com/anthropics/claude-plugins-official/tree/03ee161f621d745fa84a4b88e935cebdbf446fd3/external_plugins/fakechat) | [Apache-2.0](vendor/fakechat/LICENSE) | Ephemeral state, origin validation, safe text rendering, instance identification, bind before MCP handshake, stdin shutdown, validate captions and retain unsent drafts |

Tencent [openclaw-weixin](https://github.com/Tencent/openclaw-weixin/tree/ffc7ae1686e84da944579af37f4fbef522183688), Copyright (C) 2026 Tencent. [MIT terms](vendor/WEIXIN-LICENSE). polling.mjs copies randomWechatUin and adapts the authenticated request headers and outbound message builder from src/api/api.ts and src/messaging/send.ts. LingXi supplies its own version, transport, cursor store and allowlist. No OpenClaw runtime, QR login or credential store was imported.

The LingXi text bridge also uses indexed static sender checks, skips unused attachment metadata, and bounds Fakechat browser history. The iMessage adaptation includes paged SQLite queries in vendor/imessage/queries.ts and ordered asynchronous AppleScript sends. LingXi's vendor/delivery.mjs shares Unicode-aware chunking and cancellation checks across the adapters, reports Discord reconnects separately from terminal disconnects, and checks for active Fakechat receivers.

## SDK dependencies and independent adapters

These are dependencies, not vendored implementations. When distributing node_modules retain dependency copyright and license files, including transitive packages. The lockfile pins resolved versions. Upstream service terms and account approvals apply separately.

| Package | Evidence |
|---|---|
| [@slack/socket-mode](https://github.com/slackapi/node-slack-sdk) 3.2.0 | MIT, npm LICENSE, Slack Technologies, LLC |
| [@larksuiteoapi/node-sdk](https://github.com/larksuite/node-sdk) 1.78.0 | MIT, npm LICENSE, Lark Technologies Pte. Ltd. |
| [dingtalk-stream](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs) 2.1.6-beta.1 | MIT, npm LICENSE, 钉钉开放平台团队. Beta API |
| [@wecom/aibot-node-sdk](https://github.com/WecomTeam/aibot-node-sdk) 1.0.7 | npm metadata and README declare MIT. The npm archive and repository root did not yield a standalone LICENSE. No source copied. Verify notices before redistributing this SDK. |

The webhook and Matrix/Zulip adapters are independently written against platform protocols. No SDK code was copied from LINE, Viber, Meta, Matrix or Zulip. For comparison, [LINE's SDK](https://github.com/line/line-bot-sdk-nodejs), [Viber's SDK](https://github.com/Viber/viber-bot-node) and [matrix-js-sdk](https://github.com/matrix-org/matrix-js-sdk) declare Apache-2.0. Here raw body verification, callbacks and limited plaintext sync use the host HTTP primitives directly. No license was inferred from an SDK for the service itself.

## Desktop callback adapters

- QQ Bot. [Tencent Connect botgo, fe31c0d](https://github.com/tencent-connect/botgo/tree/fe31c0dfe469001e0f783d2f07e7de7bd08b403f), [Apache-2.0](vendor/BOTGO-LICENSE). The license matches the pinned source archive. No separate NOTICE found. LingXi ported the secret expansion, signed byte ordering, validation challenge and dispatch acknowledgement from interaction/signature/interaction.go and interaction/webhook/webhook.go to bot-hooks.mjs. Changes include the Node crypto API, timestamp window, restricted C2C routing and bridge delivery. No botpy source used.
- Teams. [Microsoft Agents for JavaScript](https://github.com/microsoft/Agents-for-js) declares MIT. The LingXi adapter independently implements [Connector authentication](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication?view=azure-bot-service-4.0) and [activity replies](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-send-and-receive-messages?view=azure-bot-service-4.0). The full Agents host is unnecessary here.
- Google Chat. [Workspace Chat samples](https://github.com/googleworkspace/google-chat-samples) declare Apache-2.0. Independent implementation of [HTTP endpoint verification](https://developers.google.com/workspace/chat/verify-requests-from-chat) and [synchronous interactions](https://developers.google.com/workspace/chat/receive-respond-interactions). No Microsoft or Google SDK or sample code bundled.
- Both OIDC consumers directly use the existing locked [jose](https://github.com/panva/jose) 6.3.1, MIT, Copyright (c) 2018 Filip Skokan. Keep node_modules/jose/LICENSE.md in the staged dependencies.
- Signal reviewed only. [signal-cli](https://github.com/AsamK/signal-cli) is unofficial GPL-3.0 software. [libsignal](https://github.com/signalapp/libsignal) is AGPL-3.0 protocol code. Neither is bundled or invoked. See [Signal terms](https://signal.org/legal/) for service restrictions on automated messaging.
