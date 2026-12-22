# LiveKit 团队语音

多人通话使用 [LiveKit SFU](https://docs.livekit.io/reference/internals/livekit-sfu/)。每位参会者向 LiveKit 发布一路麦克风音频，在各自终端播放订阅的音轨。LingXi 的 Teams API 和控制服务负责入会、设备接管、Bot 收听授权、主持审批、撤销及离会回执。

## 服务边界

1. 从群聊或频道明确加入。客户端使用原会话取得一次性 Teams 票据。控制服务兑换票据，检查团队、会话、成员代次和设备占用。每个会话使用新的随机房间名，每个设备使用独立的随机 LiveKit 身份。
2. 控制连接激活后，服务签发短时 [LiveKit 入房令牌](https://docs.livekit.io/frontends/reference/tokens-grants/)。初始令牌没有发布、订阅和数据发送权限。原控制连接提交 SDK 返回的参会者 SID，服务通过官方 Room Service API 复核身份和 SID 后授予订阅和麦克风发布权限，随后客户端才开启收音。客户端拿不到服务密钥。
3. 账户换机时，新端先等待。必须由旧端确认转移，停止收音和播放并提交两项关闭回执，服务确认原 LiveKit 席位移除后新端才能接管。连接中断不会自动确认设备已关闭。
4. [授权逻辑](src/consent.ts) 逐个 Bot 收集全员同意。独立语音处理端以关闭自动订阅的方式加入，只有至少一个 Bot 取得有效同意后才会订阅已核验的参会者麦克风。订阅根据身份和 SID 校验，收听权限、成员、宿主或相关设置变化时清除失效的音轨读取器和发言缓存。每段发言只识别一次，原声需要另外取得全员限时授权。
5. [发言决策](src/teamRoom.ts) 沿用 Bot 的主动回复设置、配额、宿主审批及合成服务。只有到达播放时仍获授权的回复才能进入官方 SDK 的音频发布源。真人插话、撤销或失去控制权会取消待处理回复并清空待播放音频。通话结束不自动保存转写、录制会议或向原会话发消息。
6. 控制通道仅接受 JSON。媒体重连、音频编解码和网络适配由 LiveKit 负责。控制连接丢失时停止本端音频并补交回执。控制服务独立维护安全心跳与授权到期检查。

## 部署

安装并锁定本目录、Web、Electron 三个包的依赖。iOS 使用 XcodeGen 项目中的 LiveKit Swift Package，Android 使用 Maven Central 的 LiveKit Android SDK。部署 [LiveKit Server](https://docs.livekit.io/transport/self-hosting/) 并关闭未授权自动建房。在正式环境配置 HTTPS、WSS 和 WebRTC 网络入口。

| 参数 | 用途 |
| --- | --- |
| `LIVEKIT_URL` | 规范的 WSS 源，形如 `wss://sfu.example.org`。服务运行、Electron 构建及 Web Hosting 配置必须一致。 |
| `LIVEKIT_API_KEY`、`LIVEKIT_API_SECRET` | 仅注入控制服务。禁止写入客户端、聊天、遥测或代码仓库。 |
| `GCLOUD_PROJECT` | 服务端授权所属的项目。测试必须使用 demo 项目及回环 Firestore 模拟器。 |
| `LINGXI_ROOM_PORT`、`LINGXI_HOST_PORT` | 参与者控制连接和 Bot 宿主连接使用独立端口。反向代理分别转发 `/voice` 和 `/bots`。 |
| `LINGXI_ROOM_WEB_ORIGINS` | 参与者页面的 HTTPS 源列表，用逗号分隔。 |
| `LINGXI_ROOM_ASR_MODEL`、`LINGXI_AUDIO_HELPER_BIN`、`LINGXI_ROOM_DATA` | 已安装的离线识别模型、辅助进程绝对路径及隔离数据目录。 |
| `LINGXI_TEAM_VOICE_URL` | Teams 签发给客户端的控制连接地址。生成 Web 策略时同时提供此地址和 LiveKit 源。 |

从仓库根目录执行 `node apps/audio-bridge/hosting.mjs` 生成包含控制服务与 LiveKit 信令源的 Web 策略。配置核对完成后，在本目录执行 `npm start`。Web 策略和桌面 CSP 仅开放指定的信令源。不要向浏览器公开管理端点的凭据。

本次测试使用 [LiveKit Server v1.14.1](https://github.com/livekit/livekit/blob/v1.14.1/config-sample.yaml)。在自托管实例上启用原生令牌撤销，保留时间应覆盖 SDK 刷新令牌的最长有效期，并留出时钟偏差。使用同一时钟源同步控制服务和 SFU。下面是本次测试的关键配置。

```yaml
room:
  auto_create: false
token_revocation:
  enabled: true
  ttl: 20m
```

控制服务在第一位成员入房前使用一张仅供自检的零权限令牌检查 `/rtc/validate`。建房前必须返回 404，显式建房后必须成功，指定撤销时间后必须返回 401 且原因是令牌已撤销。反向代理需转发该接口、认证头和响应正文，禁止记录认证头及令牌。未启用撤销、时钟误差过大或网关行为异常都会阻止入房。参见 [LiveKit 的撤销测试](https://github.com/livekit/livekit/blob/v1.14.1/test/tokenrevocation_test.go)。

关闭设备时必须确认撤销成功且原身份已离房。即使成员名单没有旧端，撤销失败时也不能确认停止或发起移交。重试时只撤销原身份。客户端收到重连事件后复核原 SID，只有麦克风状态确认后才重新显示通话状态。SID 变化时结束本次连接，需要再次授权入房。

## 隔离验证

用 [本地开发模式](https://docs.livekit.io/transport/self-hosting/local/) 启动独立 LiveKit Server。测试专用配置要求信令只绑定 `127.0.0.1:38960`、UDP 只绑定 `127.0.0.1:38962`、禁用 ICE/TCP、仅允许回环候选，并使用开发模式内置的演示身份。启动后检查实际监听地址。不要对外发布本地服务。

```sh
export LINGXI_TEST_LIVEKIT=1
cd apps/audio-bridge
npm test
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/browser/livekit.mjs
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/livekit-load.mjs
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/livekit-load.mjs --ring
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/livekit-full.mjs
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/livekit-full.mjs --synchronized
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/browser/livekit.mjs --weak
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/browser/livekit.mjs --electron
```

- [控制与授权回归](test/livekit.test.mjs) 使用官方 RTC Node 和隔离 SFU，覆盖过期令牌、未使用令牌撤销、已刷新令牌撤销、撤销接口故障重试、全员同意、审批中撤回、信令重连、设备换机和关闭回执。模型与审批决策是模拟的。
- [浏览器测试](test/browser/livekit.mjs) 需指定 `LINGXI_TEST_CHROME`、`LINGXI_TEST_PLAYWRIGHT` 和 `ROOM_OPENSSL` 的绝对路径。临时 TLS 代理将入会凭证中的信令地址替换为本地加密入口，后端运行正式控制逻辑。测试用合成音轨与模拟账户，不使用个人目录。
- `--electron` 需要先完成 macOS Electron 生产构建。测试在临时应用包中装入生产产物、测试启动入口和模拟账户，经过实际预加载脚本、主进程 IPC、通话按钮和原生审批取消路径。Web 也使用产品通话按钮。两个移动端席位由 RTC Node 模拟。此测试不能代替正式签名包和移动端模拟器验收。
- `--weak` 将 Web 测试端的媒体候选指向[仅限回环的转发器](test/browser/impair.mjs)，保持控制连接正常。三轮各 18 秒双向 8% 模拟丢包、单程 35–50 毫秒延迟与 2.7 秒断流。验证断流期间接收计数停止、恢复后的接收包数和解码能量持续增加，并核对挂断时的采集音轨。
- [单人广播与环形订阅](test/livekit-load.mjs) 和 [32 人全互订阅](test/livekit-full.mjs) 是三种独立负载。全互订阅使用 8 个进程，32 人各发布一路、各订阅其余 31 路。检查每路 RTP 字节增长，轮流解码识别 992 路不同来源的音调。延迟按同一主机上各源首次提交非静音帧到接收端检测到对应频率的时间计算。RTP 载荷不含传输开销，频率能量占比不能替代主观音质测试。
- 全互订阅默认让 8 个发送进程在 20 毫秒帧周期内依次发帧。使用 `--synchronized` 可复测所有进程同时发帧的突发负载。两种负载都保持 32 路发布、992 路订阅和相同的 850 毫秒音调识别窗口。检查 `LIVEKIT_LOAD_TIMING` 中的最大发送偏差、丢包、缺失和迟到计数。只有进程正常退出且出现 `LIVEKIT_RELEASED 32` 才能确认完整清理。
- 关停回归分别模拟移除响应丢失和设备停止回执丢失。前者仅对同一席位重试一次。撤权持续失败或设备未交回收音及播放回执时，服务不能确认释放。
- Firestore 相关用例还要提供回环 `FIRESTORE_EMULATOR_HOST` 和独立的 demo 项目。测试结束后关闭本轮进程，清除临时测试配置。
