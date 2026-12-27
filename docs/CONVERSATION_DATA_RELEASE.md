# 会话数据与正式版功能范围

## 正式版行为

Desktop、Web、iOS Store 与 Full、Android Play 与 Direct 都停用独立 Dataset 管理、Local App 和本地数据源。深链接、窗口、远程控制、后台任务及模型工具均执行同一限制。安装目录、项目、数据源配置、授权和消息原样保留。停用期间不得导入或补跑任务。

会话里的云端数据、Bot 市场、普通可视化、模型选择和其他远程控制继续工作。固定快照和外部实时表不提供记录新增。与 Local App 业务动作绑定的表不能改走普通写入。

| 功能 | 授权范围 | 写入前的用户操作 |
|---|---|---|
| 共享 Bot 私聊建表 | 发起者个人持有 | 发起者确认表结构和可选的首条记录 |
| 团队频道建表 | 团队持有 | 当前团队所有者逐表批准，选择仅查看或共同编辑，默认仅查看 |
| Bot 修改或新增 | 发起人当前可编辑的表 | 操作者核对提案并确认。拒绝、超时或授权失效不执行 |
| 表单编辑 | 当前登录者对当前卡片的有效权限 | 点新增或修改，填写后点一次保存 |
| 管理权限 | 会话详情列出本会话授权，卡片更多定位到当前授权 | 所有者切换模式、停止共享或明确为当前成员重新授权 |

团队所有者必须能在目标频道内发布。成员离开后，其他仍获授权的成员可以使用原表。团队转交、成员新增或重新入群不会自动扩大原授权。权限面板只管理当前会话的有效绑定。Bot 只能使用明确绑定给该 Bot 的表。

- `TeamDataset.list` 每页最多 20 张表。将返回的 `cursor` 作为下一次的 `after`，直到不再返回游标。使用 `describe` 获取单张表的字段。列举、描述和查询都要重新核对当前绑定。
- Bot 回复后，指定审批人可以在会话内或会话详情的「数据权限」中处理待审批请求。卡片菜单仅显示本卡片的授权。
- 内置表单只使用 `records` 和 `default` 分区。自定义卡片面对多个分区时必须让用户明确选择，向 `insert` 传入 `partition` 和 `changes`。

## 交付顺序

1. 在 `lingxi-data` 发布支持卡片插入和一次性 Bot 读取票据的服务。同步 `contract/agent-tools.json`、App 的 `packages/teams/agent-tools.json`、Runtime 的 `crates/tools/data/vectors/agent-tools.json`。按既有流程发布 Firestore 规则和 TTL 配置。客户端不能直接读写票据、提案、权限变更日志和表绑定。
2. 配置 Firebase 的 `LINGXI_DATASET_ORIGIN`、`LINGXI_DATASET_PAGES_BUCKET`、`LINGXI_TEAM_VISUALIZATION_CHANNELS`。频道范围沿用现有的 `teamId/conversationId` 列表或 `*`。先验证受控频道。正式环境不启用 `LINGXI_INTERNAL_BUILD`。保留原有 Bot 卡片的编辑范围限制。
3. 发布 Runtime 后，把 App 的 `Cargo.toml` 和 `Cargo.lock` 一起更新到同一可获取提交。运行正式依赖检查，确保 App、Data 和 Runtime 的工具契约一致。桌面端使用同一提交编译的宿主和工作进程，按当前任务授权启用 TeamDataset。
4. 由同一 Runtime 重新生成 iOS UniFFI 与 XCFramework，以及 Android 两个渠道的 JNI 和 Kotlin 绑定。Web 和 Electron 使用默认生产构建。仅内部构建可用 `--mode internal`。macOS 按项目既有签名流程使用 `npm run package:mac:flare`。核对实际包没有内部配置和本地数据源宿主。
5. 用当前发行包执行下表。分开记录生产构建、签名、真机、真实模型和跨端验证结果。

## 可重复的本机检查

三个仓库并列放置。以下命令从 App 根目录执行。先按项目要求安装依赖、Firebase 模拟器、Java 21 和对应的 Rust 工具链。跨仓库检查使用离线 Cargo 缓存。开发检查只在临时目录生成 Cargo 配置，正式版清单和锁文件保持不变。

```sh
python3.13 scripts/checks/check-conversation-runtime.py --local-runtime ../harness-runtime --compile
(cd ../lingxi-data && CARGO_PROFILE_DEV_DEBUG=0 cargo build --locked --offline -j 2 --bin lingxi-data)
python3.13 apps/firebase/scripts/test-conversation-data.py --desktop
(cd apps/web && npm run typecheck && npm run build)
(cd apps/electron && npm run typecheck && npm run build)
(cd apps/electron && node --test test/desktop-release.test.mjs)
```

正式依赖检查使用 Cargo.lock 中的提交。

```sh
python3.13 scripts/checks/check-conversation-runtime.py --compile
```

会话联调使用隔离的 Auth、Firestore 模拟器和真实 Rust 数据服务。对象存储及模型回复使用测试替身。测试不会访问生产账号，也不验证签名或设备安装。

已安装 Chrome、Playwright 及 Web 依赖时，可用下列命令让浏览器实际操作消息中的卡片。Playwright 需可从 Web 工作目录解析。页面加载和静态资源由本机测试提供，卡片读写经过 Teams 请求处理器和 Rust 服务。模拟器账号凭据只保留在测试进程。

```sh
LINGXI_CARD_SCREENSHOTS="$PWD/apps/web/output/playwright" python3.13 apps/firebase/scripts/test-conversation-data.py --desktop --browser
```

## 上架验收

| 用例 | 必须观察到的结果 |
|---|---|
| 空账号私聊 | 用户确认午餐 32 元。卡片新增咖啡 18 元，Bot 查询 50 元。Bot 提议午餐改 35 元并确认，卡片显示 53 元。卡片改咖啡为 20 元，另一端重开仍为两条共 55 元 |
| 权限隔离 | 维护者不能代替私聊用户读取、确认或取得所有权。成员和管理员不能代批团队建表。只读时两种写入都失败，共同编辑允许修改其他成员的行 |
| 撤销与交接 | 撤销后旧卡片清空，旧提案不能执行。离队者不能读取原表。交接后仅新所有者能重新授权，原表和其他授权均保留 |
| 中断与冲突 | 重复确认、上传中断、保存回包丢失、并发编辑和降级为只读均不重复建表或写入。表单保留冲突草稿和最新值。权限变更中断可按原请求恢复 |
| 正式版功能范围 | 私聊、团队、远程控制、Bot 市场及通用设置可用。独立管理页和本地功能不可用，后台任务与远程指令不能启动本地服务 |

## 故障处理

- `LINGXI_CONVERSATION_DATA=0` 停止发放新会话工具并拒绝其调用和未完成的写入审批。已授权的卡片及权限管理仍遵循原有校验。个人 Web 聊天可通过 `LINGXI_DATASET_WEB_AGENT=0` 和构建设置 `VITE_LINGXI_DATASET_WEB_AGENT=0` 单独关闭。
- 一次普通提案有效期为 24 小时。建表、首条记录和发卡分开记录进度。重试沿用原操作标识，禁止自动切换所有者。过期的未完成操作需核对已保存步骤。
- 降级或撤销先收回原授权。未确认撤销成功时，不能假定原权限已经失效。中断后按原操作重试，或明确停止共享。若成员范围、所属身份或所有者发生变化，旧审批失效。当前所有者需要重新核对接收人并明确选择权限。新卡片发布、绑定替换和变更完成在同一个事务中提交。不会静默恢复编辑权，也不会删除数据表、消息或本地文件。
