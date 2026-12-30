# LingXi CLI 内置 IM

入口为 `lingxi-cli im <渠道>`。一次只启动一个渠道、一个机器人。运行时不从市场下载插件。源代码、依赖与修改记录见 [NOTICE](NOTICE.md)。

## 桌面端

在设置 → 个人 → 连接（Connect）中点击「添加连接」，搜索并选择尚未添加的渠道，填写配置后保存。每个渠道可保存一份配置。点击列表中的连接打开详情弹窗，在这里修改配置、启动、停止、管理会话或移除连接。

先用 Fakechat 验证本机收发。选择未占用的端口，保存后点击 Fakechat，再点击「启动」。显示运行中后点击「打开本地聊天」即可在系统默认浏览器进入聊天页。桌面主进程会检查 127.0.0.1 上的页面和本次启动的实例标识，打开前再次检查。监听中断时入口会隐藏，连续检查失败后停止失效实例，可更换端口重新启动。桌面 Fakechat 固定为模拟回声。其他渠道的真实连接只在点击启动后建立。回复由本机 LingXi CLI 的模型和账号处理，请先在 CLI 中配置好提供商。不同 webhook 或 Fakechat 实例需要不同端口。

设置按桌面账号隔离。密钥通过 Electron safeStorage 加密，界面仅显示是否已保存，留空沿用原值。修改自托管服务器地址必须重新输入该服务的密钥。没有可用的系统加密服务时拒绝保存密钥。停止后才能改配置。移除配置不会删除历史会话或同步游标。切换账号或退出应用会停止渠道，放弃尚未执行的请求，不自动重启。配置文件损坏时，其他渠道仍可使用。先停止受影响的连接，再确认移除并重新添加。文件权限不足时，恢复权限后会自动重试。

“运行中”只表示适配器启动，“监听中”表示本机回调端口已打开，“已连接”取自平台事件或成功轮询。连接列表显示各渠道的状态。会话列表显示发信人、来源、回复次数和最近时间。暂停期间新消息丢弃，恢复后沿用上下文，重置会解除本次会话绑定。已发出的请求或回复不能撤回。桌面端按账号、渠道和连接分开保存会话绑定、暂停状态、回复次数及更新时间。停止后再次启动或退出桌面应用后再启动渠道，仍能恢复。远端消息的去重集合只驻留在当前进程。更换机器人身份、重新输入密钥或移除配置会解除旧会话绑定，只修改端口或 Meta Graph API 版本不会中断会话续接。重启时重新检查发信人白名单和 Matrix 房间列表。投递失败的提示会保留到下次成功回复，传输层重连期间显示重连状态。历史对话仍由 LingXi 管理。

会话快照位于桌面用户数据目录 im-channels 下的私有目录，文件权限为 0600，内容包括用户与房间 ID 和会话 UUID，不保存正文或渠道凭据。快照损坏时拒绝启动，以免忽略已有的暂停设置。移除并重新添加渠道可清空损坏的绑定。暂停、恢复和重置成功返回前会等待写入确认。暂时移出发信人或房间白名单会隐藏对应记录，重新加入后保留暂停状态。已经发出的回复在暂停后仍按实际投递结果更新。

桌面配置按 Firebase 项目、诊断环境、用户或访客身份区分。默认生产环境首次读取时会迁移该用户的旧配置。旧版 UID 为 local 的目录也可能属于访客，原目录保留，系统不会自动认领其中的密钥。受影响的用户可在相应身份下重新添加连接。

在 apps/electron 运行 `node scripts/smoke-im.mjs` 可重跑隔离的 Electron 窗口测试。它在临时目录按锁文件组装 SDK、使用模拟 CLI 和专用测试 preload，限制窗口只允许操作 Fakechat，结束时清理。该测试不构建或签名整个应用。

在 macOS 使用已就绪的开发签名资产时，可在 apps/electron 为项目打包命令设置 LINGXI_IM_OFFLINE_SMOKE=1，执行 `npm run package:mac:flare -- --no-register --output-root <独立绝对目录>`。此模式保留签名和静态验证，仅将默认会写入测试凭据的运行时测试换成签名应用的 Fakechat 测试。测试使用临时用户目录，加载实际 preload 和设置页面，不启动账号或模型服务。它验证两次启动之间的续接、暂停拦截和重置，不代替真实平台认证或完整产品回归。

## Android 和 iOS

在设置 → 连接中点击「添加连接」选择渠道。点击已保存的连接，在底部弹窗中编辑或移除。配置按账号隔离，保存在设备本机的安全存储中。读取失败时可以重试，也可在确认后移除配置并重新添加。打开底部弹窗期间收到的设置链接会等待弹窗关闭。手机当前仅管理配置，不会启动渠道、收发消息或向桌面端同步。要运行渠道，请在桌面端单独配置并启动。

## 先在本地模拟

从仓库根进入本目录。已有 Bun 1.4.3 和依赖时直接运行以下命令。普通测试不依赖第三方包。回环测试与 fakechat 需要 MCP SDK 和 zod。若缺依赖，在获准安装后可在本目录执行 `bun install --frozen-lockfile --ignore-scripts`。运行入口禁用自动安装和 .env 自动加载。

```sh
cd apps/cli/channels
bun --no-install --no-env-file test
LOCAL_MCP_TEST=1 bun --no-install --no-env-file test
bun --no-install --no-env-file main.mjs fakechat --simulate
```

浏览器打开 http://127.0.0.1:8787，输入任意文字，应收到带「模拟」前缀的回声。Ctrl+C 退出。仅限可信本机，回环服务没有用户鉴权，多个浏览器共享消息。不要将 fakechat 暴露到公网。省略 --simulate 会调用实际模型。mock-cli.sh 只用于 POSIX 测试。

调试版 CLI 可以直接定位源码目录。发布版需将本目录连同所需依赖、vendor、声明文件复制为可执行文件旁的 channels/，主程序需要 PATH 中有 Bun。桌面打包脚本在资源目录中组装 Bun、CLI、渠道代码和锁定依赖。也可直接使用 `bun --no-install --no-env-file main.mjs telegram` 等入口，默认从 PATH 查找 lingxi-cli，可通过 LINGXI_IM_CLI 指定可信绝对路径。运行前在专用空工作目录启动，避免混用项目上下文。请使用已配置的 LingXi 提供商和模型。未提供账号登录或密钥写入功能。

## 渠道清单

每个真实入口必须通过进程环境提供 **大写渠道名_ALLOW**，内容为逗号分隔的确切发信人 ID，缺失、空值或通配符会阻止启动。例如 Telegram 的变量名为 TELEGRAM_ALLOW，不能用昵称。表中其余名称同样加大写渠道前缀，例如 SLACK_APP_TOKEN。仅给进程传递该渠道所需的变量。勿把令牌放在命令行或仓库。

| 入口及协议 | 变量后缀 | 白名单 ID 和适用边界 |
|---|---|---|
| [qq](https://github.com/tencent-connect/botgo) | APP_ID、APP_SECRET | QQ 官方机器人单聊事件 C2C_MESSAGE_CREATE，填 author.user_openid，不能用 QQ 号。仅被动文本回复 |
| [teams](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication?view=azure-bot-service-4.0) | TENANT_ID、APP_ID、APP_SECRET | Microsoft Teams 公有云单租户机器人，填 from.aadObjectId，个人会话文本 |
| [googlechat](https://developers.google.com/workspace/chat/verify-requests-from-chat) | AUDIENCE | 普通 Google Chat 应用，填 users/数字，真人私聊，HTTP 同步回复 |
| [weixin](https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/docs/protocol.md) | BOT_TOKEN | iLink 已绑定机器人，from_user_id 私聊，回传 context_token。仅默认主机，无扫码、续期或群聊。不能访问任意个人微信会话 |
| [telegram](https://core.telegram.org/bots/api) | BOT_TOKEN | 数字 user ID，Bot 长轮询私聊。需独占更新流，不要和已有 webhook 或轮询器混用 |
| [discord](https://discord.com/developers/docs/events/gateway) | BOT_TOKEN | 数字用户 ID，Gateway 私信，需启用插件所需的 Message Content Intent |
| imessage | 无 | macOS Messages 的手机号或邮箱 handle，需已有登录、完全磁盘访问及自动化权限。读取 chat.db，AppleScript 回复，默认禁用短信 |
| [slack](https://docs.slack.dev/apis/events-api/using-socket-mode/) | APP_TOKEN、BOT_TOKEN | 用户 ID。启用 Socket Mode、connections:write、chat:write，按需订阅 message.im（im:history）和 app_mention（app_mentions:read）。提及会在原频道线程公开回复 |
| [wecom](https://github.com/WecomTeam/aibot-node-sdk) | BOT_ID、SECRET | 企微智能机器人长连接，userid，单聊文本 |
| [feishu / lark](https://github.com/larksuite/node-sdk) | APP_ID、APP_SECRET | APP_ID 为 cli_ 加 16 个十六进制字符。国内与国际域分别启动，自建应用开通长连接、接收 im.message.receive_v1 与发消息权限，open_id 私聊。令牌获取与单次回复共享 30 秒时限 |
| [dingtalk](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs) | CLIENT_ID、CLIENT_SECRET | Stream 机器人 senderId，单聊文本，仅接受 oapi.dingtalk.com 的 sendBySession 临时回复地址 |
| [matrix](https://spec.matrix.org/latest/client-server-api/) | SERVER、USER、ACCESS_TOKEN、ROOMS | HTTPS 主站、机器人完整用户 ID、访问令牌、逗号分隔房间 ID。发信人用完整 MXID。首次同步跳过历史，只处理未加密房间文本，回复对房间可见 |
| [zulip](https://zulip.com/api/register-queue) | SERVER、EMAIL、API_KEY | HTTPS 主站、机器人邮箱及 API Key，数字用户 ID，双人私信。长轮询，临时断线时沿用原队列和游标，队列失效后重建可能漏消息 |
| [line](https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/) | CHANNEL_SECRET、ACCESS_TOKEN、DESTINATION | 官方账号 userId 为 DESTINATION，白名单填发信人 userId，单聊，replyToken 有时限 |
| [whatsapp](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview/) | APP_SECRET、VERIFY_TOKEN、ACCESS_TOKEN、GRAPH_VERSION、PHONE_ID | Cloud API 商业号码 ID，白名单填 messages.from，仅服务窗口内文本 |
| [messenger](https://developers.facebook.com/docs/messenger-platform/) | 同上，改用 PAGE_ID 替代 PHONE_ID | Facebook Page，发信人 PSID |
| [instagram](https://developers.facebook.com/docs/instagram-platform/) | 同上，改用 ACCOUNT_ID 替代 PHONE_ID | Instagram Login 专业账号，发信人 IGSID，需消息权限 |
| [viber](https://developers.viber.com/docs/api/rest-bot-api/) | BOT_TOKEN | 可用机器人账号，sender.id，单聊文本 |

微信和 Matrix 需另给 LINGXI_IM_STATE 指向仅当前用户可访问的绝对目录，保存按账号区分的同步游标。不要并行启动同一账号。LINE、WhatsApp、Messenger、Instagram、Viber、QQ、Teams 和 Google Chat 监听 127.0.0.1:8787/events，每进程通过 LINGXI_IM_PORT 指定不同端口。需自行提供平台可达的 HTTPS 转发，保留原始请求体及验签头。Meta 的 GRAPH_VERSION 格式为 v数字.数字，使用应用支持的版本，订阅 messages 并完成 GET 挑战。验证 POST 签名和目标账号后异步处理。以上操作没有在本次验证中执行。

### QQ、Teams 与 Google Chat

这三项在桌面「连接」和 CLI 可用，移动端暂未添加。选择不同的本地端口，保存后启动，把各自的外部 HTTPS 回调转到对应的本机 /events。代理需保留原始正文、签名头和 Authorization，禁止记录令牌。监听状态不代表公网可达或平台授权成功。实际使用须已有相应平台应用、授权和可信转发环境。

- QQ Bot 需开放平台回调及单聊权限。平台回调与验证挑战都校验 Ed25519 签名，机器时间偏差需小于五分钟。使用 AppID 和 AppSecret 换取应用令牌，按原消息 ID 回复。超出平台被动回复时限、额度或内容限制会失败。没有群、频道或个人号登录。
- Microsoft Teams 需已启用 Teams 渠道的单租户 Azure Bot，使用 Entra 租户和应用的 GUID 及客户端密钥值。仅接受签名密钥带 msteams 声明且 serviceUrl 匹配的 smba.trafficmanager.net 单段区域地址。仅支持个人范围、收件人为 28:应用ID 的消息。不支持多租户、政府云、群组、Graph 或单向通知连接器。
- Google Chat 需使用非 Workspace 插件的 HTTP 互动事件，身份验证受众选择 HTTP endpoint URL。AUDIENCE 完整填写配置的公网 HTTPS 地址，路径和结尾斜杠必须一致，不带查询参数。验证 Google 签发的 ID 令牌和 chat@system.gserviceaccount.com。同步回复在平台 30 秒期限内预留 5 秒，包含验签、排队和模型时间。超时返回空响应，迟到的结果不会补发，模型会话仍可能更新。不支持项目编号受众、异步 API、空间群聊或卡片。

离线测试使用模拟事件、签名验证替身和模拟出站 HTTP。LOCAL_MCP_TEST=1 还会启动临时桌面工作进程，检查监听、拒绝未授权请求及停止后的端口释放。未验证平台实际签发的合法令牌、QQ 正向验签、公网转发、平台审核和投递。

## 设计和交付边界

[Claude Code Channels](https://code.claude.com/docs/en/channels) 以 MCP 的 claude/channel 能力、notifications/claude/channel 通知和 reply 工具连接当前会话。LingXi 复用三个官方 IM 服务端和 fakechat，启动时写入临时静态白名单，不读取 Claude 配置。其余渠道用 SDK 或 HTTP。桥只接受文本，忽略远端审批和工具选择，不把附件路径或令牌交给模型。只有附件的消息不会触发模型回复。Connect 中的 Fakechat 仅发送文字说明，附件只在浏览器本地预览，页面保留最近 512 条消息。上游服务端仍可能暂存媒体。回复目标由入站事件绑定。

微信、Matrix 和 Zulip 的单次同步响应上限为解压后 32 MiB。超限时保留当前游标并退避重试。Matrix 增量同步发生截断时，每个房间最多回查 10 页，每页 100 条。未能补齐时保留原游标，等待重试。轮询收到 HTTP 401 或 403 会停止，请检查凭据与访问权限。队列已满时，HTTP 回调返回 503，Slack 和钉钉暂不确认该事件。能否再次收到消息取决于平台的重试机制。

CLI 通过 stdin 接收消息，-p --output-format json 取最终文本，--resume 续接同一入口、会话和发信人。--bare、--strict-mcp-config、--tools "" 和 dontAsk 限制工具与自定义扩展。渠道变量不传给模型子进程。消息仍进入 LingXi 会话记录和 CLI 配置的模型服务。无需打开 TUI，不注入正在使用的桌面聊天。桌面设置提供图形管理，不提供后台自启、远程工具审批、主动群发、完整多媒体。单独启动的 CLI 不保存桌面绑定。

每进程串行执行，模型超时 100 秒，输入最多 16000 个 UTF-16 码元，最多排队 32 条。最近 4096 个事件去重，保留 512 个会话映射。过载、进程退出、平台限长、临时令牌过期、模型或回发失败可能丢消息。没有持久发件箱或自动重发保障。微信首次启动可能收到服务端待取消息。仅对可信发信人开放，Slack 和 Matrix 的共享空间需留意回复可见范围。SDK 日志按敏感信息处理。

## 未覆盖

- 微信公众平台、企业微信应用回调、个人号自动化与现有两种微信机器人协议不同。WhatsApp 个人设备协议也未采用。
- Signal 未查到适合此场景的官方双向机器人接口。[服务条款](https://signal.org/legal/)对自动消息有限制。[signal-cli](https://github.com/AsamK/signal-cli) 是非官方 GPL-3.0 客户端，需要额外软件和注册或设备绑定。官方 libsignal 是协议库，不能替代服务授权。没有复制、安装或提供占位入口。
- Mattermost、Rocket.Chat、钉钉群机器人、KakaoTalk、XMPP、IRC、短信和其他地区平台未实现。没有对未纳入的所有第三方插件逐一作许可结论。无双向消息事件的单向 webhook 不计为连接。
