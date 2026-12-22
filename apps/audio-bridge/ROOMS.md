# 跨主机接力与团队语音

## 使用方式

- 个人 Bot 原声通话过程中，在同一账号的第二台主机或其已授权的远程端打开通话面板。核对原设备、Bot 和模型后请求接听。原设备确认转接，关闭收音和播放，随后新设备获得麦克风使用机会。申请方可以在移交前取消，原通话继续。原主机保持在线，模型、工具权限与普通任务留在原会话。
- 服务可用且成员有发言权限时，Desktop、Web 的团队群聊或频道顶栏显示「团队语音」。iOS 和 Android 的入口在输入栏的电话按钮。选择加入后，其他成员可以听见本人的发言。没有可靠回声消除时，客户端初始静音，主动开麦期间暂停扬声器。隐藏页面会停止通话。
- 房间列出实际参会者、静音状态、可用 Bot 和每个 Bot 的授权人数。使用当前会话中已发布的共享 Bot。邀请者须有使用权，服务也会检查全体听众都在可用范围内。邀请者、当前 Bot 维护者和具有管理 Bot 职责的频道管理员可以移出 Bot。
- 全体同意之前只向其他真人发送混音。每个 Bot 单独取得全体同意后，可以接收从授权后开始的新发言生成的临时转写。每段发言只转写一次。原声另需全体同意，最长 60 秒。任一人均可撤回自己的同意，剩余成员无法代为批准。成员、处理方或相关策略改变时，过期授权和在途结果失效。
- 任一参会者都可以打断 Bot。讲话时也会中断正在播放的 Bot 回复。静音只关闭自己的输入。挂断只离开本次通话。通话不会自动生成会议纪要、录音附件、聊天消息或任务，也不会取消原会话任务。

## 多人通话接力

同账号在同一团队、同一会话及同一成员代次内可以接听正在进行的通话。新设备选择「加入语音」后明确请求转移。原设备显示请求来源平台，可以拒绝或确认释放。平台名仅作提示，权限来自服务器验证过的登录身份和入会票据。申请在 20 秒后失效，撤回或过期都不会把音频送往申请端。

原设备同意后停止输入和播放。服务端核对该连接的两项关闭回执，保留原账号席位和房间，原子替换媒体设备、租约代次和序号。旧设备已静音时，新设备继承静音。成员身份未变，已有临时转写授权继续有效。原声必须重新全员授权。原设备拒绝、用户取消、目标离线或授权失效都不会让第二台设备提前收播。旧设备已经开始释放时若交接失败，优先安全挂断，不能保证恢复原设备播放。

- [iOS 控制器和面板](../ios/native/Sources/Teams/TeamRoomCall.swift) 使用 URLSession、IOSRealtimeAudioDevice 和现有音频会话协调器。仅在服务端激活后启动系统音频授权流程。
- [Android 控制器和面板](../android/native/app/src/main/java/com/lingxi/code/teams/TeamRoomCall.kt) 使用 OkHttp、AndroidAudioServiceProvider 和可取消的设备租约。链路失效、路由变化或界面销毁会关闭本机收播。两端的请求均通过当前 TeamMessagingModel 重新检查账号和会话。
- 房间上行按每秒 50 帧设计。独立限制持续超速，播放队列只保留最近 12 帧。临时识别按已获授权的输入顺序分段，播放拥堵时丢弃迟到的播放帧不会同时删除发言。控制事件不会被当作音频帧累计。

## 哪一层负责授权

| 责任 | 实现 |
| --- | --- |
| 同账号互斥 | [Teams 服务](../firebase/src/voice-seat.mjs)用事务占用同一个账号的语音席位。个人原声和团队通话共用该席位。只有原主机或房间进程持有释放凭据。账号只读自己的信令文档，服务端不在文档中保存音频、密钥或提示词。 |
| 跨主机协商 | [AccountCalls](../electron/src/main/audio/accountCalls.ts) 和 [VoiceExchange](../electron/src/main/audio/voiceExchange.ts)复用 Remote Control 的 PeerHost、数据通道和 Firestore 订阅。缓存快照不能授权。对端只可传递语音协议，无法调用普通命令网关。交接等待 20 秒，关闭证明必须来自上一个收播端。 |
| 团队准入 | [voice-rooms.mjs](../firebase/src/voice-rooms.mjs)签发 30 秒单次票据。兑换时再次校验账号、团队及频道成员代次、参与范围和发言权。在线订阅会话、成员、团队、共享 Bot 与宿主策略，订阅失效时关闭房间。 |
| 共享 UI | [TeamCallButton](../../packages/teams/TeamCallButton.tsx) 使用 [TeamCall](../../packages/teams/team-call.ts)。[桌面主进程](../electron/src/main/teams/roomMedia.ts)保管真实加入票据，仅允许原窗口、账号和通道发送规定格式的帧。窗口保持 `connect-src 'none'`。Web 仅连接可信 Teams 服务返回的 WSS 地址。收到激活确认后才打开麦克风。 |
| 混音与停止 | [房间桥](src/teamBridge.ts)按团队和会话创建一个 [TeamRoom](src/teamRoom.ts)，通过本机管道调用 Runtime 的 `lingxi-room-pcm`。上行 16 kHz，服务端转换为 48 kHz 单声道 PCM16，每帧 20 毫秒。每人听见扣除自身输入后的混音。人数上限 32，未完成容量压测。 |
| 主动回复 | [宿主判断](../electron/src/main/teams/callReply.ts)从 Bot 实例读取现有 `autoReply`，与文字路径共用设置。沿用目标范围、点名、关键词、静默、冷却、Decision、排序和审批。独立的 `permit` 在发声前核验配额、策略和必要审批。语音同意不提供工具许可。 |

安全心跳每 4 秒一次，服务端占用在 15 秒无心跳后停止转发。20 毫秒时钟只负责音频播放。授权变更来自订阅。已激活设备未确认收音和播放都已关闭时，不开放新席位。入会未激活时断线，服务只对该次预留重试释放，连续失败时在同一账号下次通过认证后或服务退出时重试。退出时仍失败会报告未确认，进程崩溃后不会自动恢复此能力。约 6.5 秒未收到完整回执，界面显示停止未确认。客户端可以重试。断线后可用只对原连接签发的临时凭据补交关闭回执，团队房间在原进程中保留该能力 120 秒。补交操作无法加入房间或恢复收听。恢复窗口过期、宿主进程崩溃或凭据丢失后，账号可能仍被占用。超时不会自动授予另一设备控制权。

## 启动独立服务

[启动入口](src/run.ts)把[离线识别、房间和宿主连接](src/service.ts)放在一个受信进程。TLS 反向代理将参会者的 `/voice` 和宿主的 `/bots` 分别转到两个回环端口，保留 Origin 和 WebSocket 升级请求，禁止记录媒体、入会帧或票据。

| 服务进程环境变量 | 配置 |
| --- | --- |
| `GCLOUD_PROJECT` | 与 Teams 一致的项目及默认数据库。隔离测试使用 `demo-` 项目，`FIRESTORE_EMULATOR_HOST` 指向 127.0.0.1。 |
| `LINGXI_ROOM_PORT`、`LINGXI_HOST_PORT` | 两个不同的本地端口。测试可用 0 请求自动分配。 |
| `LINGXI_ROOM_WEB_ORIGINS` | 逗号分隔的 HTTPS 来源，例如 `https://meeting.example.org`。禁止路径和通配符。原生来源由服务加入。 |
| `LINGXI_ROOM_MIXER` | Runtime 的 `lingxi-room-pcm` 可执行文件绝对路径。 |
| `LINGXI_AUDIO_HELPER_BIN`、`LINGXI_ROOM_DATA` | 已准备好的 LingXiAudioHelper 和服务专用数据目录绝对路径。内置识别适配器使用 macOS。避免指向用户的应用数据。 |
| `LINGXI_ROOM_ASR_MODEL` | 在数据目录的 `voice-models` 下预置的 16 kHz 离线识别模型 ID。必须在项目语音目录中。 |

已有 App 依赖和 tsx 时在 `apps/audio-bridge` 执行 `npm start`。监听前先用合成数据验证混音结果，并通过辅助进程检查离线模型状态。任一步失败都退出。服务不会安装模型、请求系统麦克风权限或回退到云端识别。两个端口均就绪后才输出端口信息。实际入会仍需服务端核验。

停止时向 Node 进程发送 SIGTERM 或 SIGINT。服务停止接收新连接，取消识别、宿主提案和转接，停止混音，再给现有连接最多 8.5 秒补交收音和播放关闭回执。已确认的席位完成事务释放后才关闭数据库。没有完整回执时保持占用。替换实例前应先排空通话。多 Bot 回复中，被拒绝、额度失败或合成失败只影响对应提案。成员撤回、退出或房间失效会停止整轮。

## Web 托管

启用独立房间域名时，从 App 根目录运行 `LINGXI_TEAM_VOICE_URL=wss://room.example.org/voice node apps/audio-bridge/hosting.mjs > firebase.voice.json`，将示例替换为与 Teams 配置相同的参会者地址。在现有 Hosting 发布流程中用 `--config firebase.voice.json` 选择生成的配置，发布后删除临时文件。工具只将该参会者来源加入聊天页的 `connect-src`，保留原有约束。默认 `firebase.json` 仍禁止未配置的跨域房间。宿主专用地址不对浏览器开放。

## 服务接入边界

1. 先在隔离环境构建 Runtime 的 `packages/webrtc/room` 包和 `lingxi-room-pcm`。运行时使用可信绝对路径。混音器源码与 App 依赖锁定在同一个 Runtime 提交。独立程序需要单独构建并随房间服务提供。
2. 受信服务通过 [installForwardedTeamBridge](src/firebaseBridge.ts) 连接两个独立的 HTTP 监听器。由受信的 TLS 代理分别提供参会者与宿主的 WSS 入口。传入房间路径 `path`、宿主监听器 `hostServer` 及路径 `hostPath`、Firestore 管理端 `db`、绝对路径 `mixer` 和房间专用本地识别器 `recognizer`。将 `origins` 限制为受信 Web 来源和原生标识 `https://desktop.lingxi.invalid`、`https://ios.lingxi.invalid`、`https://android.lingxi.invalid`。来源检查之外还要兑换票据。停服时等待安装函数返回的关闭函数完成，再释放数据库和监听器。
3. 同一团队的房间、宿主和断线回执应路由到同一个服务进程。当前没有跨分片复制或进程故障转移。Teams 的 `LINGXI_TEAM_VOICE_URL` 指向参会者入口，缺失时多人入口隐藏。`LINGXI_TEAM_VOICE_HOST_URL` 指向独立的宿主入口，缺失时不注册远程 Bot。服务启用后，宿主在下一次账号权限刷新或重新启动时重新注册，普通心跳不会重复请求注册。不得把 Firestore 管理凭据发给任何客户端。投产前仍需部署服务、Teams 接口与规则，并为 `voiceTickets` 和 `voiceHostTickets` 的 `expiresAt` 设置清理策略。
4. [TeamConnector](../electron/src/main/teams/connector.ts) 为当前发布的 Bot 主动建立出站连接。[宿主票据](../firebase/src/voice-host.mjs) 有效 30 秒，只能使用一次，与入会票据分开。签发与兑换都复核维护者、团队、部署、发布版本、成员代次、宿主会话和在线租约。每个团队的每个 Bot 只绑定一个当前连接。
5. [转发服务](src/hostRelay.ts) 只把已获准的临时文字、发言者和决策所需上下文交给对应的[发布宿主](../electron/src/main/teams/roomForward.ts)。宿主按原设置参与发言选择。服务完成排序与额度检查后，选中的宿主才能对同一轮发言执行一次审批和合成。转发链路不提供原声、工具或通用指令接口。独立保活每 8 秒发送一次，客户端看门狗超时为 12 秒。断线取消待审回复，指数退避重连，旧授权和旧音频不重放。重新邀请后须再次取得全体同意。

## 语音模型与宿主审批

[房间适配器](../electron/src/main/teams/roomHost.ts) 将混音前的单人音频转为 16 kHz，复用 NativeAudioManager 的本地识别。只有得到全员授权的 Bot 才能参与该轮决策。默认宿主适配器只接收临时文字。仅当服务配置了能消费原声的处理器时才显示原声授权按钮。

发言复用原 Bot 的主动回复规则，服务在事务中复核发布身份、共享输入范围、部署、宿主租约、频道策略以及所有参会者的成员代次，并与文字主动回复共用每日计数。事务读取与发言时的宿主会话、账号代次或策略不一致时，整轮取消且不扣额度。参会名单留在房间服务端。调用模型会消耗一次额度，即使随后被拒绝。宿主通过受限的 run_private 调用已发布的模型和角色，仅允许一个回合，不提供工具、共享文件或普通会话历史。独立临时目录用于已有宿主协议的输入和输出，正常返回或抛出异常时删除。异常进程崩溃仍可能留下临时文件。

需要审批时，维护者在桌面的[原生审批窗口](../electron/src/main/teams/roomReview.ts)查看 Bot 名称和准备说出的完整回复，默认拒绝。审批绑定当前主窗口。同一窗口一次只接受一个提案，缺少可用窗口、超时 30 秒、主页面跳转、窗口关闭、渲染进程结束或收到取消信号都会拒绝。已完成审批会解除取消监听，宿主清理任务时不会重复关闭已消失的窗口。审批和合成前后均检查发布版本、声音预设、授权与取消信号。不为临时语音创建会写回原会话的待审文字任务。通过后由 localTeamVoice 合成，再转换为房间 PCM。当前支持系统和离线合成，不能借用另一位用户的云端声音账号。模型不可用、拒绝、超时或审批后撤权都不会播出。机器人语音播放复用本次授权的撤销信号，避免每 20 毫秒同步读配置文件。

## 隔离复测

[独立进程用例](test/service.emulator.test.mjs)直接启动正式入口，接入本机 Firestore 模拟器、两个参会客户端、一个测试宿主和 Rust 混音器。测试辅助程序遵循原生 JSONL 协议，对合成 PCM 返回固定文本。测试还会在通话中发送 SIGTERM，核对两个终端的关闭确认、账号席位释放和原会话零消息。该用例不衡量模型识别质量。

在 App 独立工作树中使用已构建的 bridge-client 和本地依赖。浏览器脚本需要设置 `LINGXI_TEST_PLAYWRIGHT` 指向本地 playwright-core 的 ESM 入口，`LINGXI_TEST_CHROME` 指向已有浏览器可执行文件，`LINGXI_TEST_MIXER` 指向测试用混音程序。Firestore 用例仅在独立模拟器运行，`FIRESTORE_EMULATOR_HOST` 取本机回环地址和该实例端口。使用临时 HOME，不设置真实凭据。

```sh
node --import ./packages/bridge-client/node_modules/tsx/dist/loader.mjs --test \
  apps/electron/test/account-calls.test.ts apps/electron/test/team-room-media.test.ts \
  apps/audio-bridge/test/call.test.ts
node --import ./packages/bridge-client/node_modules/tsx/dist/loader.mjs --test --test-concurrency=1 \
  apps/firebase/test/voice-seat.emulator.test.mjs \
  apps/audio-bridge/test/service.emulator.test.mjs \
  apps/audio-bridge/test/team-room.emulator.test.ts \
  apps/audio-bridge/test/browser/handoff.mjs
node --import ./packages/bridge-client/node_modules/tsx/dist/loader.mjs \
  apps/audio-bridge/test/browser/room.mjs
```

原生控制器复测由 [回环房间](test/native/room.mjs) 启动子进程，使用已有 Swift、Gradle、SDK、生成绑定及本地缓存。Android 需提供项目构建所需的隔离 Gradle 用户目录、测试配置与本地 Rootfs 路径。以下命令在 App 根目录执行，Swift 可执行文件写入当前用户的临时目录。

```sh
scratch="$(mktemp -d)"
xcrun swiftc -parse-as-library -swift-version 5 apps/ios/native/Sources/Teams/TeamRoomCall.swift \
  apps/audio-bridge/test/native/Loop.swift -o "$scratch/room-swift"
loader=./packages/bridge-client/node_modules/tsx/dist/loader.mjs
node --import "$loader" apps/audio-bridge/test/native/room.mjs iOS "$scratch/room-swift"
node --import "$loader" apps/audio-bridge/test/native/room.mjs Android \
  ./apps/android/native/gradlew -p apps/android/native --offline -Pandroid.builder.sdkDownload=false \
  :app:testPlayDebugUnitTest --rerun --tests com.lingxi.code.teams.TeamRoomCallTest
node --import "$loader" --import ./apps/electron/test/register-css-test-loader.mjs \
  --test --test-name-pattern='live room' apps/electron/test/teams-host.test.ts
```

宿主全链路用例需要同时设置模拟器和混音器环境变量。缺少这两个变量时只验证宿主本地链路。验证真实任务准入时还需要同一次离线构建生成的宿主和 Worker。下面的用例要求 macOS，使用临时 HOME、回环 Firestore、测试混音器和合成的模型响应。未设置 `LINGXI_TEST_ROOM_RUNTIME` 时使用模拟任务执行器，不能据此证明 Runtime 接纳了请求。

```sh
cargo build --offline --locked -p bridge-server --bin harness-team-host --bin harness-team-worker
export TEAM_V3_HOST_BIN="${CARGO_TARGET_DIR:-$PWD/target}/debug/harness-team-host"
export TEAM_V3_WORKER_BIN="${CARGO_TARGET_DIR:-$PWD/target}/debug/harness-team-worker"
LINGXI_TEST_ROOM_RUNTIME=1 node --import ./packages/bridge-client/node_modules/tsx/dist/loader.mjs \
  --import ./apps/electron/test/register-css-test-loader.mjs --test --test-name-pattern='live room' \
  apps/electron/test/teams-host.test.ts
```

每段临时文字通过 `run_private` 在独立任务目录下执行。任务 ID 同时作为临时会话和输入批次 ID，目录的准入文件绑定维护者、发言者、团队和 Bot。原频道会话 ID 不作为模型任务的历史范围。Runtime 只接受一条与准入身份一致的消息。该路径不接受音频附件，默认转发服务只公布临时转写授权。

先前一对一 Android 测试使用 [独立测试构建](../android/native/scripts/voice-fixture.init.gradle) 和 [模拟通话入口](../android/native/app/src/voiceFixture/java/com/lingxi/code/teams/VoiceFixtureActivity.kt)。只对 `:app:assemblePlayDebug` 显式传入该 init script。测试应用包名后缀为 `.audiosim`，清单移除麦克风和联网权限。使用临时测试签名并仅安装至新建模拟器。正式构建不加载该入口。

在已配置本地模拟器、混音器和浏览器的环境中，可以直接运行下列测试。不设置 `ROOM_ELECTRON` 时，它用四个浏览器页面复查同一套服务端授权与接力，输出 `SIMULATED_MOBILE_PAGES SIMULATED_DESKTOP` 和 `FOUR_BROWSERS_OK`。移动设备名称只是模拟身份。该结果不计入原生界面验收。

```sh
node --import ./packages/bridge-client/node_modules/tsx/dist/loader.mjs apps/audio-bridge/test/browser/four.mjs
```

### 四端同场界面联调

仅使用独立工作树、临时目录和新建模拟器。脚本不安装软件。所有模拟身份指向回环地址，使用合成音频，禁止接入已有账号、线上项目或实体设备。

1. iOS 在 `apps/ios/native` 运行 `xcodegen generate`，再运行 [prepare-room-simulator.py](../ios/native/scripts/prepare-room-simulator.py)。用 `RoomSimulator` scheme 的 `StoreDebug`、`iphonesimulator`、`build-for-testing` 编译专用测试应用和 UI 测试。仅测试该 UI 用例，测试后重新运行 XcodeGen 恢复默认工程。将 `ROOM_SIM_UDID` 指向新建并已启动的 `LingXiRoom10`，`ROOM_XCTESTRUN` 指向生成的 `RoomSimulator_iphonesimulator*.xctestrun`。
2. Android 使用独立的 [room-fixture.init.gradle](../android/native/scripts/room-fixture.init.gradle) 和 `:app:assemblePlayDebug`，只在隔离目录签名测试包。确认包名 `com.lingxi.code.roomsim`、权限仅限网络。使用隔离 ADB 端口 25107，将测试包仅安装到新建的 `LingXiVoice10` 模拟器 `emulator-5590`。设定 `ROOM_ADB` 为 adb 的绝对路径，`ANDROID_USER_HOME` 为该模拟器的专用 .android 目录。
3. 在上文的本地依赖与模拟器环境下，从 App 根目录运行 `python3 apps/audio-bridge/test/native/run-four.py`。默认使用两个独立 Chromium 页面。按下节设置 `ROOM_ELECTRON` 时，脚本改用桌面测试整包和 Web 页面，并对本地 28746 端口的独立房间运行[Android UI 操作](test/native/android-room-ui.py)、[XCUITest](../ios/native/UITests/RoomSimulatorUITests.swift) 和独立宿主进程。可通过 `ROOM_ARTIFACTS` 指定已存在的输出目录。每轮生成独立的 `four.log`、`xc.log` 和 `room.xcresult`。结束后移除测试端口映射并销毁专用模拟器。
4. [同场用例](test/browser/four.mjs) 检查三人同意时零转写、全员同意后拒绝一次与批准一次、延迟恢复、审批中撤权、iOS 接力到 Web、宿主断线重注册、Web 断线补交回执、全部语音席位释放和零聊天写入。另用 [宿主集成用例](test/hosted-room.ts) 覆盖真实 TeamConnector 的发布绑定和转发服务入口。

Android 验证使用 SDK 自带的 API 30 Google APIs ARM64 映像和 Pixel 2 配置。将 `ANDROID_ADB_SERVER_PORT=25107`、`ADB_SERVER_SOCKET=tcp:127.0.0.1:25107`、`ADB_MDNS_AUTO_CONNECT=0` 传入运行环境，专用 ADB 以 `adb -P 25107 --one-device LingXiFixtureOnly start-server` 启动。操作前用 `adb -P 25107 -s emulator-5590 emu avd name` 核对名称。模拟器使用 `-no-window -no-audio -no-snapshot`，避免采集真实音频。

磁盘空间有限时，可在**新建且从未启动**的专用 AVD 内使用 2 GiB 稀疏数据盘。设置 `disk.dataPartition.size=2147483648`。仅当 `userdata-qemu.img` 和 `encryptionkey.img` 都不存在时，用 SDK 自带的 `emulator/bin64/mkfs.ext4` 创建 524288 个 4096 字节块的空 ext4 文件，卷标为 `data`，并使用同版 SDK 系统映像附带的 `encryptionkey.img` 模板。启动时保留 AVD 内部的默认数据盘路径。不要复用现有设备的文件。

### 使用实际 Electron 整包与原生审批

在隔离工作树内用本机已有的工具链、Node 头文件、Electron 和依赖构建。先完成前述模拟器、混音器、Firestore 和浏览器准备。以下命令从 App 根目录运行。测试过程不要传入任何真实服务凭据。输出目录必须是全新路径。

```sh
(cd packages/bridge-client && node_modules/.bin/tsc -p tsconfig.json)
(cd apps/electron && node_modules/.bin/electron-vite build)
scratch="$(mktemp -d)"
node apps/audio-bridge/test/electron/build.mjs "$scratch/bundle"
export ROOM_ELECTRON="$scratch/bundle/LingXi Room Test.app/Contents/MacOS/LingXi Code"
# 选择本地已有、支持 req -addext 的 OpenSSL 3
export ROOM_OPENSSL="$(command -v openssl)"
python3 apps/audio-bridge/test/native/run-four.py
```

[测试打包脚本](test/electron/build.mjs) 使用产品的 Electron 打包函数、生产前端构建输出、依赖和 ASAR。专用测试入口隔离了登录、模型与音频设备，不改正式启动代码或发布签名。宿主与参会端分别运行独立的已打包进程、应用目录和会话。桌面端使用产品预加载脚本、真实 Teams IPC、沙箱和 `connect-src 'none'`。渲染器调用宿主注册会被拒绝。宿主进程实际展示审批面板。[测试控件](test/electron/sheet.mm) 仅访问测试宿主自身的 AppKit 窗口，核对提案、Bot、允许与取消按钮，拒绝将回车绑定到允许。测试包之外没有该控件。

[本地驱动](test/electron/driver.mjs) 只监听回环地址。每轮生成短期测试证书，仅测试进程信任，私钥文件读取后立刻移除。宿主的 WSS 链路经专用 Android 模拟器的 28747 端口往返，TLS 在独立的房间进程结束。模拟器不持有证书私钥。测试代理暂停下行 1.8 秒，并在另一次审批中切断连接。看到 `PACKAGED_IPC_OK`、`HOST_WSS_VIA_EMULATOR`、`LINK_LOSS_DISMISSED_APPROVAL`、`HOST_RECOVERED_NO_REPLAY`、`PACKAGED_APPROVAL_OK` 和 `FOUR_OK` 后仍需检查脚本退出成功及原生设备收播证明。完成后移除测试端口并销毁临时模拟器。

### 使用本地 Firebase 和独立混音虚拟机

[隔离部署脚本](test/stage/deploy.py) 固定使用 `demo-lingxi-voice`，为每次运行创建独立目录和端口，加载仓库的 Firestore 默认规则、索引与 `teamsApi`。Hosting 只提供团队语音测试页，保留项目的路由与语音入口，收紧 CSP，禁止访问线上服务。浏览器将测试域名映射到回环地址，通过同源请求获取参会票据。[启动检查](test/stage/check.mjs) 验证未登录拒绝、本人状态可读、跨用户拒绝、无法直接修改席位或读取和写入服务端票据。

完成上文的原生和 Electron 测试包准备。将 `ROOM_FIREBASE`、`ROOM_FIRESTORE_JAR` 指向已有的 Firebase CLI 和 Firestore 模拟器 1.22.0 缓存，使用 Node 22、Java 21 和已配置好的项目依赖。设置 `ROOM_ARTIFACTS` 为专用输出目录。另行启动全新的 ARM64 模拟器 `LingXiMixer19`，使用独立 ADB 端口 25109 和设备 `emulator-5588`。将 `ROOM_GUEST_HOME` 指向该专用目录，其下应有 `.android/avd/LingXiMixer19.ini`。将 `ROOM_GUEST_BINARY` 指向与项目 Runtime 版本一致的 ARM64 Android 目标 `lingxi-room-pcm`。

```sh
set -e
LINGXI_TEST_MIXER="$(python3 apps/audio-bridge/test/stage/prepare-mixer.py)"
export LINGXI_TEST_MIXER
python3 apps/audio-bridge/test/stage/deploy.py python3 apps/audio-bridge/test/native/run-four.py
```

[混音准备脚本](test/stage/prepare-mixer.py) 只在专用虚拟机临时目录写入项目程序，逐次核对模拟器名称、虚拟机标识与文件摘要，使用两路不同输入验证混音。每次启动 [语音进程](test/stage/service.mjs) 时使用项目正式服务入口和测试识别器。桌面与移动端的专用测试入口没有登录数据，由本地适配器将限定平台、来源和一次性身份映射为经 Teams API 签发的真实测试票据。独立宿主通过本地测试适配器取得模拟维护者的宿主票据，可以审核，没有参会权限。转写交付前读取最新的参与者、授权、发布状态和剩余额度，实际回复时在事务内再次校验并计数。频道发言名单同时约束人和 Bot。允许回复帖子不会单独授予发起语音发言的权限。离线 Bot 的名字也参与点名匹配。

确认启动输出包含 `HOSTING_OK`、`TEAMS_API_OK`、`FIRESTORE_RULES_OK`。同场日志应包含 `NONPARTICIPANT_REVIEWER_OK`、`NO_TRANSCRIPT_BEFORE_UNANIMOUS_CONSENT`、`FOUR_TRANSCRIPTS_ALL_SEATS_FREE`、`NO_MESSAGES_OR_OUTSTANDING_TICKETS` 和 `FOUR_OK`。还需核对 XCUITest 成功、输出 `APPROVED_BOT_AUDIO_ALL_FOUR`、脚本退出成功。宿主用固定 PCM16 标记代表获批的 Bot 发言。两端原生测试设备核对收到的播放缓冲区，Electron 和 Web 核对交给 Web Audio 播放的采样。人工发言使用不同的波形。测试结束自动停止本地服务，移除专用模拟器时一并销毁测试程序和数据。

| 验证场景 | 覆盖范围 |
| --- | --- |
| 一对一 Android API 30 ARM64（前一阶段） | 实际启动 Play Debug 测试整包，加载 JNI 和 UniFFI，模拟输入、静音、播放、打断与转接。操作 Compose 弹窗同意并在就绪前挂断。 |
| 同机跨进程 | 两个独立的 Chromium 页面驱动 PeerHost，回环 ICE、真实 WebRTC DataChannel 和 Firestore Emulator。竞争只成功一次，模型启动一次，拒绝不完整回执和过期音频，断线后重新连通补交回执。 |
| 多人房间 | 三名模拟参会者、共享 Bot、Firestore Emulator、WebSocket 与实际 Rust 进程。验证不同成员混音、加入时取消、重复票据、审批、撤权、迟到转写、变更成员代次、断线补交和聊天消息数为零。 |
| 交互 | 三个 Chromium 页面分别运行桌面和 Web 传输，桌面启用禁止直连的 CSP。验证转接前无新音轨、旧音轨关闭、接听和断线补交回执。 |
| 原生多人 | iOS StoreDebug 和 Android PlayDebug 的测试整包通过专用入口展示真实通话面板。两端操作加入、静音、解除静音、同意并收到非静音混音。Android 撤权、挂断，iOS 确认转接。 |
| 四端同场 | 使用正式 Runtime 依赖和本地 Firebase 栈，授权加固后重新部署两轮。两台独立 ARM64 虚拟机分别执行混音和 Android 客户端，Electron、Web 与 iOS 模拟器在同一台 Mac。检查获批的 Bot 音频能否到达四端，iOS 切至 Web 后席位是否保持唯一，退出后席位和票据是否清空。宿主下行暂停 1.8 秒，`WEAK_LINK_RECOVERED` 记录从模拟发言至开始合成的毫秒数，含审批。 |
| 真实审批 | 四次原生审批中拒绝一次、允许一次、Android 撤权取消一次、断线取消一次。只合成一次，重连无重放，确认关闭后无重复关闭错误。 |
| 已发布 Bot | 模拟团队、宿主模型及人员审批，真实 TeamConnector、配额事务、语音预设、音频格式转换和混音。拒绝和撤权没有音频，批准后只有一次回复，没有写入会话消息。 |
| 授权变更时序 | 在事务开始时分别改变频道主动回复版本、宿主账号代次和另一位参会者的成员代次。两次检查分别注入这三种变化，均拒绝旧请求，额度未变。 |

测试使用真实 Rust 混音器和本地 Firestore 模拟器。音频、语音识别、模型输出、团队及账户均由测试提供。网络跨进程和模拟器边界，所有进程位于同一物理机。未覆盖正式发行签名、生产登录导航、实体设备、真实模型、异地公网、持续丢包和多分片容灾。服务端和 Hosting 仅部署到本机临时模拟器。
