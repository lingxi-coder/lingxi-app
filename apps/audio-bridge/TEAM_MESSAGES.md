# 阶段 2 · 团队 Bot 短语音消息

共享 Bot 私聊和团队频道沿用同一条任务与消息。录制、试听和发送使用已有输入框。录音默认触发语音回复，听写和作为文件上传的 WAV 默认触发文字回复。是否回应、是否需要审核，继续由原来的自主回复和审批规则决定。普通群聊、托管服务、定时任务、委托、受限内容和富内容暂不合成。

## 一条回复的生命周期

1. 在桌面端的「Bot 设置 → 语音」选择跟随输入、只用文字或优先语音。团队合成使用维护者 Mac 上的系统语音或已安装的离线模型。个人 Bot 选用的云端账号不会用于团队语音。服务、账号和音色配置保留在宿主。
2. Desktop、Web、iOS 和 Android 复用附件上传。仅直接录制时附带 `voiceMessage`。它只影响回复偏好，不能证明来源或授予权限。普通上传仍检查文件格式，失败重试保留来源。
3. 模型仍执行原任务。服务端在发布时确认来源、受众、部署和结果。待审时没有合成任务，批准改稿后只交付最终正文。先显示文字和「正在生成语音」，语音就绪后附在原消息下，不产生第二条未读消息。
4. 用户点击后收听。第一次播放读取有权限的分片并校验摘要。暂停后续播重新核验元数据，授权失败会丢弃可播放资源。撤回附件保留文字。已下载到用户设备的独立副本无法远程收回。
5. 合成失败保留文字。任务请求者或维护者可在一小时内最多重试两次。重试绑定原消息修改版本，两个客户端同时重试也只增加一条合成任务。不会重新运行模型、工具或审批。

## 服务端与宿主

- [发布、认领、完成和重试](../firebase/src/bot-voice-replies.mjs)复用部署文档、Firestore 信号和 `listHostTasks`。队列只含任务标识、摘要和期限，每个部署最多 32 条。失效任务在读取时过滤，在后续写入时清理。没有新增轮询。
- [宿主](../electron/src/main/teams/replyVoice.ts)串行合成，校验 Bot、配置摘要和部署。任务有效期 10 分钟，每次认领最长 90 秒，最多认领 3 次。请求超时独立于订阅。解绑、修改 Bot、休眠和退出账号会取消本地工作，过期回执不能发布。
- [附件服务](../firebase/src/team-attachments.mjs)对每页读取和续播校验重新检查成员、原任务、当前发布范围和消息版本。撤回语音需要原上传成员身份及当前维护权限。语音使用 16 kHz 单声道 PCM16 WAV，上限 60 秒，超长结果不截断。
- [共享界面](../../packages/teams/TeamConversationView.tsx)、[iOS](../ios/native/Sources/Teams/TeamMediaViews.swift)和 [Android](../android/native/app/src/main/java/com/lingxi/code/teams/TeamFiles.kt)展示原消息与语音状态。只在用户点击后播放。页面隐藏或退出会释放团队回复的播放资源。

## 隔离验证

| 验证 | 结果与边界 |
| --- | --- |
| 跨组件模拟 | 客户端生成 WAV，走附件上传、Bot 私聊、审批改稿、宿主队列、模拟合成、下载和撤回。生成的 60 秒 WAV 为 1,920,044 字节。Swift 和 Kotlin 从同一条模拟回复读出相同正文、附件长度与摘要。模型与原生合成均使用替身。 |
| Firebase | 34 项纯逻辑测试通过。独立回环端口的 Firestore Emulator 通过 83 项，覆盖频道的完整 60 秒 HTTP 请求、审批、并发重试、租约过期、原录音撤回、成员离开和拒绝重播。 |
| Desktop 与音频桥 | 874 项通过，跳过依赖独立 Bridge 和 Dataset 执行环境的 2 项。补充设置文案后再跑的 228 项聚焦回归全部通过，范围有重叠。模拟宿主的 Electron 整窗测试通过。主进程和渲染器类型检查通过。 |
| Web | 111 项测试通过。无头 Chrome 在 390 像素宽度下用合成音频验证中文提示、超时重试、暂停续播、拒绝重播和资源释放。Web 全量类型检查仍有一处基线错误，位于 `apps/web/test/bot-desktop-viewer.test.ts` 第 65 行。仅排除此测试后通过。 |
| 移动端 | 两端分别通过 [153 个命令样例](../../packages/teams/contracts/execution-vectors.json)。Android 离线编译 Play Debug Kotlin，借用本机已有的生成绑定，跳过 Google Services 和打包用的原生库校验。Swift 在 macOS 执行纯模型，iOS 模拟器 SDK 对播放、重试组件和相应方法做局部类型检查，外部服务由替身提供。未做移动应用整包或真机测试。 |
| 资源 | 五种语言生成检查通过。移动端资源同时补齐原翻译源已有的两条录音时长文案。 |

## 本地回归入口

在 App 根目录运行，使用本机已有依赖。模拟器测试只可指向独立的本地测试实例，测试会清理自身 demo 项目中的记录。

```sh
(cd apps/electron && node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs --import ./test/register-css-test-loader.mjs --test test/team-reply-voice.test.ts test/bot-voice.test.ts test/teams-host.test.ts)
(cd apps/web && node --import tsx --test test/teams-attachments.test.ts test/teams-bot-voice.test.ts test/teams-messages.test.ts test/teams-bots.test.ts test/teams-held-replies.test.ts test/teams-held-replies-ui.test.ts)
(cd apps/firebase && node --test test/shared-bot-commands.test.mjs test/bot-triage.test.mjs test/shared-bots-admission.test.mjs test/reply-rounds.test.mjs test/team-execution-contract.test.mjs)
python3 resources/translations/generate.py --check
```

在独立的 Firestore 模拟器已启动、`FIRESTORE_EMULATOR_HOST` 指向其回环端口时运行以下用例。

```sh
(cd apps/firebase && node --test --test-concurrency=1 test/held-replies.emulator.test.mjs test/attachments.emulator.test.mjs test/reply-rounds.emulator.test.mjs test/bot-triage.emulator.test.mjs)
```

## 发布顺序与后续

先升级 Teams 服务端的上传校验、宿主命令和附件读取，再更新宿主与客户端。旧服务端严格校验字段，会拒绝带录音来源的新请求。此次未部署，未改正式依赖。

直接发送原始附件仍依赖模型的原音输入能力。需要将语音交给文字模型时，可在 Mac 上使用[授权转写与语音交办](DIRECT_VOICE.md)。个人 Bot 跨端语音附件和真实设备切换仍需开发。没有自动录音或会议记录流程。
