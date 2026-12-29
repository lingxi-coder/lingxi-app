# LiveKit 团队语音

多人通话使用 [LiveKit SFU](https://docs.livekit.io/reference/internals/livekit-sfu/)。每位参会者向 LiveKit 发布一路麦克风音频，在各自终端播放订阅的音轨。LingXi 的 Teams API 和控制服务负责入会、设备接管、Bot 收听授权、主持审批、撤销及离会回执。

## 服务边界

1. 从群聊或频道明确加入。客户端使用原会话取得一次性 Teams 票据。控制服务兑换票据，检查团队、会话、成员代次和设备占用。每个会话使用新的随机房间名，每个设备使用独立的随机 LiveKit 身份。
2. 控制连接激活后，服务签发短时 [LiveKit 入房令牌](https://docs.livekit.io/frontends/reference/tokens-grants/)。初始令牌没有发布、订阅和数据发送权限。原控制连接提交 SDK 返回的参会者 SID，服务通过官方 Room Service API 复核身份和 SID 后授予订阅和麦克风发布权限。控制连接的 `enabled` 和 SDK 的本地权限更新到达顺序不固定。两者齐备且 SID 匹配时，客户端才可启用麦克风。发布来源必须仅包含麦克风，禁止数据发送。等待期间保留入会超时，开始后若权限失效则结束通话。客户端拿不到服务密钥。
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

控制服务在第一位成员入房前使用一张仅供自检的零权限令牌检查 `/rtc/validate`。建房前必须返回 404，显式建房后必须成功，指定撤销时间后必须返回 401 且原因是令牌已撤销。反向代理需转发该接口、认证头、上游 `Date` 和响应正文，禁止记录认证头及令牌。自检在缺少有效时间或时差超过 10 秒时拒绝建连。每次入房使用新的随机身份。撤销时间预留 30 秒，覆盖 SFU 刷新令牌的秒级时间戳和控制请求延迟。移除耗时达到 19 秒时必须用新的撤销时间重试，仍无法确认就保留未释放状态。未启用撤销、时钟误差过大或网关行为异常都会阻止入房。参见 [LiveKit 的撤销测试](https://github.com/livekit/livekit/blob/v1.14.1/test/tokenrevocation_test.go)。

关闭设备时必须确认撤销成功且原身份已离房。即使成员名单没有旧端，撤销失败时也不能确认停止或发起移交。重试时只撤销原身份。客户端收到重连事件后复核原 SID，只有麦克风状态确认后才重新显示通话状态。SID 变化时结束本次连接，需要再次授权入房。

## 隔离验证

用 [本地开发模式](https://docs.livekit.io/transport/self-hosting/local/) 启动独立 LiveKit Server。测试专用配置要求信令只绑定 `127.0.0.1:38960`、UDP 只绑定 `127.0.0.1:38962`、禁用 ICE/TCP、仅允许回环候选，并使用开发模式内置的演示身份。启动后检查实际监听地址。不要对外发布本地服务。

### 在独立虚拟机测试

也可以用隔离的 AppleHV Podman 虚拟机代替本机测试服务。两者不能同时占用测试端口。在虚拟机里准备当前用户独占的 `/var/tmp/lk-qa` 目录，放入解压后的官方 Linux ARM64 LiveKit Server v1.14.1 可执行文件 `livekit-server`。需要预先缓存 BusyBox 镜像，并提供 Bash、Podman、curl、ip 和 jq。请勿在共享或对外开放的虚拟机上运行。

每次虚拟机启动后，在虚拟机中执行 `LINGXI_TEST_LIVEKIT=1 bash test/livekit-vm.sh /var/tmp/lk-qa`。脚本校验二进制哈希，使用虚拟机专用网卡和容器宿主网络，并通过 [gvproxy](https://github.com/containers/gvisor-tap-vsock#gateway) 恢复 Mac 回环地址的 TCP 38960、UDP 38962 转发。它只适用于网关 `192.168.127.1` 和来宾 `192.168.127.2` 的隔离网络。重复执行不会接管冲突端口。信令就绪后，还需在 Mac 上运行下列测试，确认 ICE 和真实音频均可用。结束后销毁本次专用虚拟机。

### 隔离的 CPU 压测

为压测使用独立的 4 核虚拟机。按 [LiveKit v1.14.1 配置说明](https://github.com/livekit/livekit/blob/v1.14.1/config-sample.yaml#L86-L90)分配四个 UDP 端口。启动前仅在可销毁的来宾系统内设置本轮验证过的 socket 上限，不要持久化或修改宿主机。具体数值是这套虚拟网卡的实验参数，部署到其他网络前需重新测量。

```sh
sudo sysctl -w net.core.rmem_max=8388608 net.core.wmem_max=1048576
LINGXI_TEST_LIVEKIT=1 bash test/livekit-vm.sh /var/tmp/lk-qa --pressure
```

并行编译等额外负载可能使来宾网卡的发送队列积压。保留 10,240 包容量以吸收短时积压。4,096 包容量在 RTC Node 的同步突发测试中曾出现大量溢出。在这台隔离机上，默认时间参数下曾同时出现 `fq_codel` 丢包、LiveKit 节点丢包和 UDP 发送缓冲错误。以下是本次压测的[队列参数](https://man7.org/linux/man-pages/man8/tc-fq_codel.8.html)。只在新建的专用来宾内、启动压测配置后执行一次。先保留默认队列的计数，切换后重新取基线。不要修改宿主机、共享虚拟机或已有自定义队列。

```sh
(
  set -eu
  test "$(systemd-detect-virt)" = apple
  test "$(nproc)" = 4
  test "$(podman inspect lingxi-livekit-qa --format '{{index .Config.Labels "lingxi.qa.profile"}}')" = pressure
  test "$(ip -j route get 192.168.127.1 | jq -er '.[0] | select(.prefsrc=="192.168.127.2") | .dev')" = enp0s1
  tc -s qdisc show dev enp0s1
  tc qdisc show dev enp0s1 | grep -q '^qdisc fq_codel 0: root'
  sudo tc qdisc replace dev enp0s1 root fq_codel limit 10240 target 20ms interval 200ms
  tc -s qdisc show dev enp0s1
)
```

记录每轮压测的主机总 CPU、竞争任务、客户端和虚拟机进程占用。对比每轮的计划发送与实际提交两种延迟，并单独列出发送缓冲错误、队列丢包与解码补偿。并行工作量会变化，单轮计数相同不足以证明所有丢包都来自同一环节。

压测时同时核对每路 PCM 的样本数与音调到达时间。以 48 kHz 单声道、31 轮、每轮 1.2 秒为例，每路至少需要 1,785,600 个采样。即使全部 30,752 个音调都按时到达，任何一路样本不足，或最大 PCM 间隔超过 850 毫秒，这轮也判失败。保留每轮退出码和 `LIVEKIT_RELEASED 32` 回执。不同 SDK 或不同轮次的成功指标不能拼成一次通过。

本轮原生持续解码测试使用 1 MiB 发送缓冲上限。此值只在这台虚拟机内验证过。压测使用回环 UDP 38980–38983，弱网代理和原生模拟器需要单端口模式。脚本拒绝接管其他模式的容器。计数端点 `http://192.168.127.2:38963/metrics` 仅供来宾内部采集。检查实际绑定和 `subscriberPorts`，同时采集以下三组数据。

- 发送端记录定时器唤醒偏差、等待 SDK 完成提交的时间和累计迟交。模拟麦克风每 20 毫秒提交一帧，允许 SDK 暂存最多 200 毫秒的输入。禁止预送、丢帧或跳过迟到轮次。Bot 播报仍使用独立的 40 毫秒队列。
- 来宾内使用 `ss -unam`、`/proc/net/snmp` 的 UDP 缓冲错误、`tc -s qdisc show dev enp0s1` 和 SFU 的收发包、丢包及 CPU 计数。按相同测试窗口取差值。转发耗时直方图没有样本时无法推断 SFU 内部用时。
- 接收端记录每路 RTP 增量、丢包、抖动缓冲停留时间、补偿样本和解码后音调到达时间。接收缓冲和解码后到达时间都包含调度的影响，无法直接换算成解码器 CPU 用时。

### 持续解码和独立计时

在本机只使用合成信号、回环 SFU 和临时身份。两组测试都通过 `LiveKitRoom` 发放席位并逐一确认 SID，关闭时核验回收结果。32 人全互订阅形成 992 条流。每人每 20 毫秒提交一帧，31 个周期各 60 帧，每周期中间连续 28 帧发声。每条流在每个周期都要识别相应频率，合计 30,752 次。首个匹配片段相对计划和实际提交均不得超过 850 毫秒。每路至少输出 1,785,600 个 48 kHz 单声道采样，最大 PCM 交付间隔不得超过 850 毫秒。记录缺失、迟到、发送积压以及异常退订。断流、字节不足、缺少确认或进程异常退出都不能计为通过。

- [Node SDK](test/livekit-full.mjs) 同时打开全部 `AudioStream`。每次交付 100 毫秒，按原始 20 毫秒窗口检查音调。延迟取整批数据到达的单调时间。匹配成功后仍持续读取直到测量结束。SDK 未报告的解码耗时显示为 null。
- [Go SDK 原生对照](test/livekit-native.mjs) 使用[独立测试模块](test/livekit-pcm)。每条流有自己的接收缓冲与解码器。仅在原生测试子进程中设置 GOMAXPROCS=4、GOGC=500、GOMEMLIMIT=1536MiB。保留 32 个独立连接、992 个解码器和相同的发帧节奏。先等待所有来源的准备标记，再按同一时钟发送正式音频。每个 Opus 包用标准填充补到至少 72 字节，保持每路至少 28.8 kbit/s 的 RTP 载荷。分别记录编码字节数与线上字节数。收到包后直接解码，不经过终端播放缓冲。序号间隙使用 Opus 丢包补偿，单列为 `concealed`，补偿不计入已收包、计时分布或音调命中。失序迟到单独计数。两条链路的数字需分开报告。
- [独立解码基准](test/livekit-opus.c) 在 16 个线程上维护 992 个解码器。先生成同一组 Opus 帧，再测量 1,845,120 次解码调用的线程 CPU 时间和实际经过时间。计时器开销单列。这个基准不包含 SDK 和传输耗时。

仅在已有 Go 1.26、C 编译器、pkg-config、libopus 和已核验的离线模块缓存时执行以下命令。先为本次隔离目录设置 `GOMODCACHE`、`GOCACHE` 与 `TMPDIR`，从 `apps/audio-bridge` 运行。Go 模块和可执行文件仅供隔离测试，不能使用生产密钥。两个回环测试都要分别执行同步和常规负载，验收还需记录同机 CPU 竞争负载及其全程存活情况。

```sh
export LINGXI_TEST_LIVEKIT=1 GOWORK=off GOPROXY=off GOTOOLCHAIN=local
out="$(mktemp -d "$TMPDIR/pcm.XXXXXX")"
cc -O3 -std=c11 test/livekit-opus.c $(pkg-config --cflags --libs opus) -lm -pthread -o "$out/opus"
"$out/opus"
(cd test/livekit-pcm && go mod verify && go test -mod=readonly . && go build -mod=readonly -o "$out/pcm" .)
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/livekit-native.mjs "$out/pcm" --synchronized
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/livekit-native.mjs "$out/pcm"
```

### 在 Mac 上运行回归

```sh
export LINGXI_TEST_LIVEKIT=1
cd apps/audio-bridge
npm test
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/browser/livekit.mjs
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/livekit-load.mjs
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/livekit-load.mjs --ring
TOKIO_WORKER_THREADS=2 node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/livekit-full.mjs
TOKIO_WORKER_THREADS=2 node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/livekit-full.mjs --synchronized
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/browser/livekit.mjs --weak
node --import ../../packages/bridge-client/node_modules/tsx/dist/loader.mjs test/browser/livekit.mjs --electron
```

- [控制与授权回归](test/livekit.test.mjs) 使用官方 RTC Node 和隔离 SFU，覆盖过期令牌、未使用令牌撤销、已刷新令牌撤销、撤销接口故障重试、全员同意、审批中撤回、信令重连、设备换机和关闭回执。模型与审批决策是模拟的。
- 浏览器回归在测试页面延迟应用来自 SFU 的真实发布授权，核对等待期间采集音轨为零。`LIVEKIT_CONTROL_BEFORE_MEDIA_GRANT` 表示已检查这个顺序，仍需验证随后能通话和释放设备。
- [浏览器测试](test/browser/livekit.mjs) 需指定 `LINGXI_TEST_CHROME`、`LINGXI_TEST_PLAYWRIGHT` 和 `ROOM_OPENSSL` 的绝对路径。临时 TLS 代理将入会凭证中的信令地址替换为本地加密入口，后端运行正式控制逻辑。测试用合成音轨与模拟账户，不使用个人目录。
- `--electron` 需要先完成 macOS Electron 生产构建。测试在临时应用包中装入生产产物、测试启动入口和模拟账户，经过实际预加载脚本、主进程 IPC、通话按钮和原生审批取消路径。Web 也使用产品通话按钮。两个移动端席位由 RTC Node 模拟。此测试不能代替正式签名包和移动端模拟器验收。
- `--weak` 将 Web 测试端的媒体候选指向[仅限回环的转发器](test/browser/impair.mjs)，保持控制连接正常。三轮各 18 秒双向 8% 模拟丢包、单程 35–50 毫秒延迟与 2.7 秒断流。验证断流期间接收计数停止、恢复后的接收包数和解码能量持续增加，并核对挂断时的采集音轨。
- [单人广播与环形订阅](test/livekit-load.mjs) 和 [32 人全互订阅](test/livekit-full.mjs) 是三种独立负载。全互订阅使用 16 个进程，每个进程独立处理两名参会者的 62 路接收回调。32 人各发布一路、各订阅其余 31 路。检查每路 RTP 字节增长，从发送前到测量结束同时保持 992 条 PCM 读流，每轮在每条流上识别来源。延迟按同一主机上各源首次提交非静音帧到接收端检测到对应频率的时间计算。RTP 载荷不含传输开销，频率能量占比不能替代主观音质测试。
- 四端、Bot 和全互订阅压测均采用 LiveKit 的语音预设，Opus 目标上限为 24 kbit/s。实际 RTP 载荷还受冗余编码和帧内容影响。全互订阅默认让 16 个发送进程在 20 毫秒帧周期内依次发帧。使用 `--synchronized` 单独复测所有进程同时采集、同时发声的突发负载。两种负载都启用 Opus DTX，保持 32 路发布、992 路订阅。每路每轮提交 60 帧，其中 28 帧连续发声。每轮全量压测需提交 59,520 帧。对每个首个有声帧同时按计划发送时间和实际提交时间计时，两者任一超过 850 毫秒即失败。`backlogged` 单独记录仅因发送积压超时的路径。接收探针独立于本机发送循环，每个来源每轮更换频率。额外观察一轮只用于诊断，迟到、陈旧或缺失的音调都会使测试失败。检查 `LIVEKIT_LOAD_TIMING` 中的传输协议、最大发送偏差、丢包、缺失和迟到计数。`overdueFrames` 统计推迟至少一个 20 毫秒帧周期才提交的帧数。`jitter_buffer_ms` 是每次缓冲区输出的平均停留时间。压测与整包编译共用主机时，单独记录并发构建对调度和缓冲的影响。只有进程正常退出且出现 `LIVEKIT_RELEASED 32` 才能确认完整清理。
- 关停回归分别模拟移除响应丢失和设备停止回执丢失。前者仅对同一席位重试一次。撤权持续失败或设备未交回收音及播放回执时，服务不能确认释放。
- Firestore 相关用例还要提供回环 `FIRESTORE_EMULATOR_HOST` 和独立的 demo 项目。测试结束后关闭本轮进程，清除临时测试配置。
