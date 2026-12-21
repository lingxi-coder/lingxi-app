# Bot 语音开发与验证

App 使用 Cargo.lock 固定的 Runtime `12073e04e` 和 LLM Client `79898f248`。跨主机接力和团队通话均已接入隔离验证，服务尚未部署。团队服务使用同一 Runtime 提交中的独立混音程序。App 构建不自动启动服务。

## 长音频与一对一通话

macOS Desktop、Web、iOS 和 Android 支持本机长音频转写，以及在个人和团队 Bot 私聊中逐句确认交办。个人 Bot 还可以经已授权的桌面主机接入实时模型，跨设备接听同一次通话。详见[操作流程、授权、测试和限制](DIRECT_VOICE.md)。

## 跨主机接力与团队实时语音

个人 Bot 通话可在两个已登录的主机之间交接，模型留在发起主机上。Desktop、Web、iOS 和 Android 可从团队群聊或频道发起多人通话、转移收播设备。[独立语音服务](ROOMS.md#启动独立服务)负责混音，每个 Bot 分别获取全体同意，发言沿用原有主动回复设置。已发布的 Bot 可以通过单独认证的宿主连接参与异机房间，审批保留在发布端。详见[接入要求、验证方式和范围限制](ROOMS.md)。

## 团队 Bot 语音消息

阶段 2 已接入共享 Bot 私聊和频道的短语音。详见[语音消息的交互、权限与验证](TEAM_MESSAGES.md)。下文保留阶段 0 和 1 的实现、测量和限制。

## Desktop 的设置与个人回复

在 Desktop 打开已有 Bot 的设置，选择「语音」。默认沿用全局语音配置，可以覆盖回复形式、朗读来源、模型、音色和语速。试听只使用固定示例。恢复默认值后需要保存。语音和原有设置使用同一份草稿、保存栏和版本检查。「自主回复」仍负责决定何时发言。更改声音不授予设备、麦克风或团队权限。

在支持短录音的个人 Bot 会话中，直接录制的语音消息默认提供语音回复。上传文件与听写默认按文字处理。设置为始终语音时，文字输入也能得到播放入口。自动朗读仍由本机全局设置控制。播报使用本轮完成的文本，当前入口只保留最近一次可播回复，重播会再次合成，使用云服务可能再次产生费用。切换会话、账号、Bot 或设置版本后清除播放器。个人回复播放器不持久保存音频。团队语音附件另按原会话的权限处理。

## 组件和信任边界

| 组件 | 当前职责 | 接入生产还需要什么 |
| --- | --- | --- |
| [Bot 设置](../electron/src/renderer/components/BotVoiceTab.tsx) 和 [存储](../electron/src/main/bots/store.ts) | 维护者可逐项覆盖全局偏好，恢复默认时删除覆盖。 | 团队成员仅接收允许公开的能力信息。禁止转发维护者的服务引用或账号范围。 |
| [个人回复播放器](../electron/src/renderer/audio/botReplyPlayer.ts) 和 [主进程](../electron/src/main/host.ts) | 只接受已完成的回复，按活动会话、账号和版本重新取配置，独立停止播报。超时后等待音频管理器确认资源已释放。 | 扩展为按消息版本和受众授权的语音附件，处理审核改稿、撤回、长文件与跨端回放。 |
| [回复形式](../../packages/teams/bot-voice.ts) | TypeScript、Swift、Kotlin 共用 [17 组样例](../../packages/teams/contracts/bot-voice-vectors.json)，未知能力保留文字，待审和已撤回内容不交付。 | Web 与移动端的实际设备、对话和设置入口，以及跨端音频绑定。 |
| [个人 Bot 实时通话](../electron/src/main/audio/botLiveRelay.ts) | 桌面主机验证当前 Agent、模型、账号和已批准的前台设备。新设备收音前，由原设备确认已停麦和停播。 | 跨主机测试已通过。真实弱网、异地网络和路由切换仍待验证。 |
| [设备占用](src/audioSeats.ts) 和 [收听授权](src/consent.ts) | Firestore 按账号互斥，房间和主机各自核对活动端点，旧端确认收播均关闭后才切换。每个 Bot 需要当前成员全员同意，原声另行限时授权。每段发言只接收一次，撤回、换人、换处理方、静音或旧端释放会使相应请求失效。 | 补充房间服务重启后的人工核验恢复和多实例分配。 |
| [实时发言筛选](src/replyRound.mjs) 和 [宿主判断](../electron/src/main/teams/callReply.ts) | 沿用 Teams 参与范围、点名、关键词、静默、冷却、Decision 阈值、排序和审核规则。只在内存计算。 | 已接入主动回复配额和宿主语音审批，真实服务与宿主部署仍待验收。候选、排名或用户同意收听都不能授予工具执行权限。 |
| [显式派单](../../packages/teams/call-task.ts) | 只接受用户确认的任务描述和目标，沿用 Teams submit 命令与稳定标识，重试不产生第二份任务。 | 逐句交办、审批改稿及任务继续执行已做隔离验证。多人通话不会自动派单、录音或创建会议记录。 |
| Runtime 的 `packages/webrtc/room` | 每人一路 48 kHz 单声道 Opus，20 毫秒一帧。先用宽整数累加，减去本人后再限幅。真人打断时废弃 Bot 当前发言和迟到的合成帧。 | 房间桥使用独立进程和 PCM 管道，客户端经 WSS 传输 PCM。已验证四端模拟互通及暂停和断线恢复。真实公网、持续丢包和容量仍需独立验收。 |

音频桥的测试通过注入模拟身份、识别、原声接收方和任务服务运行。已用真实 Rust 混音进程、TypeScript 房间服务和浏览器验证跨进程通话。临时转写经过独立宿主进程、主动回复评估和原生审批界面，验证未写入原会话。测试替换了模型和实际收音设备。

## 阶段 0 和 1 的隔离验证

- 大范围回归通过 791 项，跳过依赖独立 Bridge 二进制和 Dataset 执行环境的两项。补充修复后再跑聚焦回归，通过 592 项，跳过同一个 Bridge 集成测试。两组有重叠。
- Electron 的真实渲染器由模拟宿主驱动。验证了设置导航、键盘、试听与停止、联合保存。独立浏览器组件验证了窄屏、恢复默认和模型变化。账号范围与过期版本另有单元和 IPC 测试。音频输入、播报和权限响应均由测试替身提供。
- Firebase 纯函数测试通过 34 项。已缓存的 Firestore Emulator 1.22.0 在独立回环端口运行，两个 demo 项目的回复判断和轮次测试全部通过，共 33 项。
- Swift 在 macOS XCTest 下验证纯规则，Kotlin 使用 Android Studio 自带编译器和 JVM JUnit，Web 使用 Node 测试。没有启动实体设备或实际移动应用。
- 控制逻辑验证四端的 12 个有向切换组合，分别覆盖个人与团队场景。模拟丢失回执、过期授权、成员变化、旧设备迟到输入、任务重试与挂断。UDP 不可用使用模拟连接失败。
- Rust 两个并行房间分别经回环 UDP 直连和本机转发，每间 3 个模拟成员和 2 个轮流发言的 Bot。最后一次运行每 20 毫秒帧的处理耗时 p95 分别约 1.82 和 3.03 毫秒，包含编解码和断言。该数值不代表用户感知的端到端延迟。
- 完整 WebRTC 工作区缺少离线可选设备依赖 `cpal`。单独使用 room 包的相同源码、清单和工作区锁定的 Opus 依赖通过 7 个测试、Clippy 和格式检查。未下载新软件、修改权限、签名打包或部署。

## 本地复测

以下命令使用已有依赖。App 侧在仓库根目录执行。

```sh
(cd apps/audio-bridge && node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs --test --test-concurrency=1 test/*.test.ts test/*.test.mjs)
(cd apps/electron && node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs --import ./test/register-css-test-loader.mjs --test test/bot-voice.test.ts test/audio-close-integration.test.ts test/teams-reply-triage.test.ts ../web/test/teams-bot-voice.test.ts)
(cd apps/electron && node --test test/bots-sidebar-interaction.test.mjs)
(cd apps/firebase && node --test test/bot-triage.test.mjs test/reply-rounds.test.mjs test/shared-bots-admission.test.mjs test/shared-bot-commands.test.mjs test/team-execution-contract.test.mjs)
```

Runtime 侧在 `packages/webrtc` 执行。若完整工作区依赖齐备，可以直接运行 `cargo test --offline --locked -p lingxi-webrtc-room`。仅验证混音模块时可使用与本轮相同的独立清单方式。

```sh
scratch="$(mktemp -d)"
cp room/Cargo.toml Cargo.lock "$scratch/"
ln -s "$PWD/room/src" "$scratch/src"
ln -s "$PWD/room/tests" "$scratch/tests"
cargo test --offline --manifest-path "$scratch/Cargo.toml" -- --nocapture
cargo clippy --offline --manifest-path "$scratch/Cargo.toml" --all-targets -- -D warnings
```
