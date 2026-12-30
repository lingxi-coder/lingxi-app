# 移动端逻辑对照与验证

以移除 Workflow 后的协议为准，包含 LingXi App 和 Harness Runtime 两个工作区的本地改动。设备包的构建时间和代码范围见本轮验证。Android 使用 Compose，iOS 使用 SwiftUI。[早期验收记录](verification.md) 对应另一份代码。

## 用户能看到的变化

| 功能 | 对齐内容 | 可复查入口 |
|---|---|---|
| 会话和项目 | 首条消息标题、跨模式去重、搜项目和会话、展开更多、已读标记、组内排序、归档确认及暂停关联定时任务。交接摘要失败时可在原连接重试，校验请求、会话与目标模式。 | Android RootScreen、SessionHomePage、SessionHandoffRetry，iOS RootView、SessionHost、ProjectScopedPreferences |
| 发送与模型 | 对齐命令筛选、别名、键盘操作、本地复制、外观和设置等入口。错误参数保留草稿。Android 接入快速模式与命令列表变更。临时回退模型仅标注回复。 | 双端 Composer、SlashCommand 系列、会话控制和模型选择器 |
| 执行记录 | 按轮次汇总文件更改，保留重复编辑。修复工具心跳、孤立结果、回复替换、Agent 归属与撤回。资源仅展示元数据。 | Android ChatViewModel、ConversationSummaryMenu、ConversationDetailHost，iOS EngineConversationSource、ConversationSummarySheet |
| 后台任务 | 在代理与后台任务详情读取输出，运行时每 1.5 秒刷新，完成后取全量，暂停或离开前台停止轮询。按行偏移重读末行，断档回到全量，保留末尾 256 Ki 个 UTF-16 单元。停止任务需要确认。 | 双端 ExecutionStatus 或 ConversationExecution、后台任务详情和深链 |
| 会话可靠性 | 展示磁盘空间不足、插件状态、通知和日志。临时提示不会覆盖其他插件的状态。区分终端 API 错误和普通回复，额度提示不替换用户的模型设置。 | Android ConversationEvents、ChatState，iOS ConversationModels、EngineConversationSource |
| 设置和审批 | 加载 Agent 目录、状态及诊断报告。完善分层设置、Provider 引用校验和 MCP 新建防覆盖。审批前校验当前配置版本、权限和同名冲突，批准全部会说明也影响未来添加的服务。 | Android SettingsEngineBridge、ConfigurationManagers，iOS DesktopSettingsRepository、DesktopAdminPages |
| 主动执行 | 只显示引擎开放的会话选项，计划模式和旁聊不提供该选择器。级别切换显式传递 offerBypass=false，完全访问由单独的权限确认控制。 | Android 设置的权限模式页，iOS 会话权限面板 |
| 定时任务 | 增加常用频率、时间、星期、自定义表达式、时区变化检查、6 个模板、删除确认、按模型能力提供的推理设置及项目账号模型筛选。iOS 项目模型需要调度授权时由用户主动刷新。 | 两端 Cron 编辑器和 Repository |
| 团队、Bot 和收件箱 | 按任务身份分组，未回复任务也能看到状态。通知按成员和实际可见行确认。增加搜索、任务摘要 JSON/CSV 导出、远程 Bot 工作文件夹与申请管理。 | 双端 Teams、Inbox、Remote、Bots |
| 本地应用 | 保留发布摘要和错误说明，检查成功动作再展示打开入口。继续使用既有浏览器和宿主权限路径。 | Android LocalAppCard，iOS UnifiedLocalAppModels |

## 如何复查遗漏

从产品仓库根目录执行以下命令。协议脚本使用 Python 3.11 或以上版本。

```sh
python3 scripts/checks/check_client_protocol.py
python3 scripts/checks/check_mobile_desktop_parity.py --bindings
python3 resources/translations/generate.py --check
```

`check_mobile_desktop_parity.py` 对照 `apps/electron/src/shared/clientCommands.ts` 与 `packages/bridge-client/src/protocol.generated.ts`，扫描两端生产源码，排除生成绑定与测试。本轮协议有 92 条命令和 121 种事件，其中桌面暴露或降级处理 45 条命令和 91 种事件。两端另外检查 14 个原生接口的调用与导出。脚本列出直接名称未对应的已知差异，对旁聊、调度、MCP 等检查替代接口的源代码引用。名称命中可能来自同名符号，也不说明参数、入口、事件顺序或权限正确。桌面主进程 IPC、平台服务和用户交互仍需逐项审查。

## 第二轮补齐的接口

| 入口 | 运行时行为与约束 |
|---|---|
| 长按会话 | 重命名和拖动排序使用目标会话、模式、项目和记录文件的短期凭据。改名不会打开另一会话。排序按模式和项目保留隐藏项。 |
| 输入框 | 在本地会话输入 `@` 或点加号可选文件、目录、Skill、插件及模式。引用写入可编辑草稿。Android 为加载中的新草稿分配正式会话 ID 时保留选区，切到其他已有会话时重置选区。文件查询最多检查 4096 项，返回 64 条，排除符号链接、隐藏项和常用构建目录。 |
| 排队消息 | 仅撤回当前会话中尚未被执行器领取的单条消息。已运行或已合并的消息继续处理，原有草稿保留。 |
| 文件更改 | `turnFileSnapshots` 列出运行时记录的整轮 Write/Edit 提交，确认后用 `applyTurnFileAction` 撤销或重做。会话、挂载、文件现状和执行状态均须匹配。引擎重启后，普通历史记录不能用来还原文件。 |
| 模型选择器 | 会话账号分开处理固定、优先及自动路由。按可用性和可见设置筛选，保留完整模型路径，计费账号要求确认。身份绑定按会话和工作区保存，切换不改全局顺序。 |
| 后台任务 | 按请求 ID 收齐任务列表再删除过期行。保留刷新期间的生命周期变化。向本地 Agent 任务发消息沿用工作区授权。 |
| 定时任务 | 独立工作区提供模型目录，任务可选截止时间和高频运行建议。授权远控连接可管理既有 Bot 任务的工作目录。须由桌面在 Bot 权限中单独启用远程修改任务目录，默认关闭。不能更改固定会话的目录或远程创建、删除任务。 |
| 前台扩展 | 移动端通过 `UiAttach` 和 `UiDetach` 登记与释放交互客户端。该登记与重连后台执行的轮次分开。 |
| iOS 启动 | 先清理尚未启动的 Firestore 存储，更新账号归属后启动读者。清理或归属写入失败时退回内存缓存。 |

## 当前协议和数据

两端只写入、读取当前的会话 UUID、按所有者分开的草稿、排序和排队记录。缺失必要字段的记录会被拒绝，不导入旧数据库或档案。旧文件保留在原位置。收件箱和 Teams 不再使用会话总序号代替个人未读数。工作区授权、身份隔离和文件冲突检查继续生效。

本机 MCP 只由引擎管理，移除启动时从 settings.json 迁入 MCP 配置的逻辑。权限模式只读取设备最近一次经过引擎确认的选择。iOS 冷启动不读取旧偏好中的缓存所有人。调度使用唯一的 `createConfigured`、`updateConfigured` 与 `runCronTaskNowAt` 接口。截止时间允许显式为空。配对时双方需使用当前协议。两端都在任务入队时记录通知策略，没有执行回执的中断不发结果通知。

桌面端不再根据旧单服务配置新建 Decision 提供商，不搬迁 IM 目录，也不再重放旧收件箱归档。账号资料只在登录时从响应中解析。Bot 的自定义技能授权按当前来源 ID 精确匹配。工具请求只接受当前有序 UUIDv8。Teams 不再通过旧页面或预览接口读取数据，用户主动下载文件与编辑数据集结构仍可用。

## Runtime 版本和本地联调

产品的 `Cargo.toml` 和 `Cargo.lock` 已锁定 Runtime 主线提交 `b316762005ab3538993ee73472ab9a2f283e5279`，常规构建可直接从该提交生成新增接口。以下步骤仅用于同时修改两个仓库时验证本地源码。不要将本地路径写入发布依赖。

先准备平台 SDK、根文件系统、Gradle、Rust 目标和项目需要的依赖缓存。使用 Python 3.11 或更高版本。将新的工作目录建在两个仓库之外。生成的绑定会更新产品目录下由构建脚本管理的文件。临时目录保留整套 Cargo 清单和锁文件，平台源码通过符号链接共用。若 App、Runtime 或 SDK 依赖版本变化，需要重新生成临时目录，并重新验证对应的原生支持库。Android 临时目录只链接现有调试密钥，不复制发布签名。

```sh
APP="$PWD"
QA="$(mktemp -d)"
python3 scripts/checks/check-conversation-runtime.py --local-runtime ../harness-runtime --mobile-workspace "$QA/app"
python3 scripts/checks/check_client_protocol.py --cargo-workspace "$QA/app"
cd "$QA/app"
export LINGXI_FFI_PROFILE=debug LINGXI_ANDROID_ABI=arm64-v8a
bash apps/android/native/scripts/build-mobile-linux-native.sh --variant direct --support-only
bash apps/android/native/scripts/build-jni.sh --variant direct
(cd apps/android/native && ./gradlew --no-daemon -PlingxiDirectQaDevJni=true -PlingxiTargetAbis=arm64-v8a :app:assembleDirectDebug :app:assembleDirectDebugAndroidTest)
```

为 iPhone 构建时，先提供标准 GStreamer SDK 路径，并从同一个临时工作区编译 `native-bindgen` 和设备静态库。库、Swift 接口和头文件使用相同输入。

```sh
export CARGO_TARGET_DIR="$QA/ios-rust"
cargo build --locked -p native-bindgen --bin uniffi-bindgen
python3 scripts/lib/mobile_gstreamer_cargo.py run ios --target aarch64-apple-ios -- \
  cargo rustc --locked -p ios-framework --features uniffi --lib --crate-type staticlib --target aarch64-apple-ios --profile dev
cd "$APP"
bash apps/ios/native/scripts/build-linux-runtime.sh --release
bash apps/ios/native/scripts/verify-linux-runtime.sh
export LINGXI_BINDGEN_PATH="$CARGO_TARGET_DIR/debug/uniffi-bindgen"
export LINGXI_FFI_METADATA_LIBRARY="$CARGO_TARGET_DIR/aarch64-apple-ios/debug/libios_framework.a"
LINGXI_DEVICE_ONLY=1 LINGXI_REUSE_RUST_STATICLIBS=1 bash apps/ios/native/scripts/build-xcframework.sh
```

## 平台边界

- Fusion 在当前配置中关闭。桌面私有页面按[原有契约](../technical/zh/runtime-visualization.md)保留在发布电脑上，移动端显示不可用提示。旁聊保留原生监听器与句柄。
- 桌面常驻通道、电脑控制和系统窗口依赖桌面宿主。远控需要主机授权。系统后台唤醒、浏览器、文件选择、麦克风、设备剪贴板、付费模型实扣及长时间断线恢复需要分别验收。

## 本轮验证

- 检查两端原生接口与生成类型，确认 14 个直接调用及导出。App、Runtime 与 Data 的工具定义一致。Electron 主进程和渲染进程通过 TypeScript 类型检查。
- 在本地 Runtime 变更上运行 64 项移动端定向测试、169 项定时任务测试、文件历史与账号各 1 项。同步移除 Workflow 后，重新编译了原生库。工作区在此期间有并行提交，分阶段的测试数字不合计。
- iPhone 11 使用签名 FullDebug。两次完整运行各 590 项通过，包含首次清理 Firestore、引擎接口、账户切换、队列和定时任务恢复。另有两次 XCTest 进程收到 SIGKILL，各丢失一个不同的用例，同期有其他任务使用这部 iPhone，未能确认终止原因。最后单独运行通过后，未注入测试环境变量，终止并正常启动三次。各次约 11 秒后都核对了新进程，未发现新的 LingXi 崩溃报告。
- iPhone 模拟语音服务、授权选择与设备驱动均使用测试替身。未启用真实麦克风或计费。测试对当前协议缺失字段、错误会话及无效文件令牌保留拒绝断言。
- Android Direct 和 Play JVM 测试分别通过 2,804 和 2,741 项，没有跳过。同时编译两种发行配置的 AndroidTest。真机使用 Direct Debug，按设备 ABI 构建 arm64-v8a。K40（M2012K11C）11 组共 47 项测试全部通过。包括新会话的草稿光标、跨会话选区隔离、键盘下滚动锚点、模型选择、重命名与排序、任务恢复和原生接口。MIUI 禁止在后台拉起测试页面时，测试控制器从系统桌面启动公开的调试 Activity。测试按主应用的竖屏方向运行，结束后恢复原自动旋转。三次普通冷启动为 920、895、903 毫秒，每次约 9 秒后都核验了进程和前台 Activity。设备的主包及测试包 SHA-256 均与归档一致。
- 构建时有其他开发任务正在提交。iOS 的 App 基线为 `e36471bd2`，包含当时工作区中的 Workflow 移除和本轮修复。Android 使用 App `9642bfd19` 所在工作区的源码快照并含最终光标修复。两次解析的本地 Cargo 锁文件字节一致。Android JNI 的 Runtime 基线为 `38ae2cc2`，本地 HEAD 为 `65614902`，两者只差检查脚本和基线文件。设备结果仅覆盖实测包，不代表随后其他任务提交的设置或 Connect 改动。
- 另行编译桌面 Bot 技能授权及 iOS 音频绑定 Rust 测试时，首次遇到编译中依赖变更，重试时因磁盘不足暂停。它们没有计入已通过的测试。Runtime 已推送到主线，未部署 Firebase。

## 第一轮历史验证记录（不计入本次真机测试）

- Android 运行 `:app:testDirectDebugUnitTest` 和 `:app:testPlayDebugUnitTest`，Direct 2,783 项、Play 2,720 项，均无失败或跳过。两种发行配置的 AndroidTest Kotlin 源码也已编译，未执行设备界面测试。
- iOS FullDebug 的真机 arm64 应用、单测和界面测试目标通过无签名 `build-for-testing`，未安装到物理设备。模拟器独立工程引用当前源码，复用另一工作树的 arm64 模拟器库。两份生成绑定和 FFI 头文件一致，模拟器库所在工作树的 Runtime 锁定版本为 `ef1ac064`，不作为当前锁定 Runtime 二进制的验收。
- 按项目 CI 给单测宿主设置 `LINGXI_ISOLATED_SIM_TEST=1` 和 `NATIVE_UNIT_HOST=1`。定向套件 719 项零失败。随后使用独立的 iPhone 18 Pro 模拟器运行 FullDebug 的隔离回归，Xcode 以成功状态退出。2,195 项中 2,181 项通过、14 项按设备、渠道、文件系统、模型或服务条件跳过，包含确认未初始化 Firebase 的断言。两轮有重叠，不累加。按 CI 约定另行执行的 GoalNativeLifecycleTests/testWorkspaceTrustAndGoalLifecycle 依赖独立的 GOAL_ORACLE 服务，本轮没有运行。
- 普通宿主启动曾遇到 Firestore 的 `GetToken cannot be called after listener removed` 断言，发生于用例启动前。第一轮的隔离单测未覆盖这一路径，第二轮已修改冷启动流程。
- 协议源和生成类型匹配，翻译生成器 26 项测试通过。最终只调整繁体中文的「指令用法」「星期幾」「每日」三条文案，重新生成两端资源并通过翻译配对检查。
