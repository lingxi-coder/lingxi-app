# 内联可视化集成

发布不可变可视化 revision，并在 Electron、Android 与 iOS 中经同一授权服务挂载。

<a id="host-opt-in"></a>

## 能力与宿主显式启用

桌面／移动组合仅在宿主 WebView 能呈现 widget 时通过 inline_visualization 显式启用。该 flag 注册 Visualization 工具和 visualize skill。发布会在当前对话写入不可变 revision；list 只返回这些 revision，不会生成公开 URL。CLI 和 headless 关闭该 flag，这些能力均不声明。浏览器式呈现界面是显式前提。

runtime 在进程中为每个 config-home 共享一个 store，让发布工具与宿主服务一致地串行化写入。宿主转发 scheme 请求与 shell 消息；共享服务负责路由、授权、文档组装、CSP 与状态比较并交换。

<a id="revision-storage"></a>

## 不可变 revision 与确认状态

存储根为 <config-home>/visualizations/<root-session-uuid>，包含 index.json、不可变 revisions/<id>/<rev>.html 和版本化 state/<id>/<rev>.json。写入使用 rooted 原子 write／sync／rename，仅成功后确认。Advisory lock 在跨进程间串行化写入。

确认的 widget 状态区分 modelContent 与 privateContent。合并状态上限 16 KiB；会话 fragment 存储上限 64 MiB，每个可视化 ID 最多 50 revision。校验／配额／存储失败返回明确错误，之后 UI 不能宣称已保存。

<a id="mount-lifecycle"></a>

## 授权挂载生命周期

1. 请求 VisualizationService 按 root-session revision、主题、语言与展开状态挂载。它返回 capability token、generation 与文档 URL。
2. 将 WebView scheme 请求转发共享服务并保留其 status／CSP header。UI 不能通过读取任意 fragment 文件绕过服务。
3. 使用活动挂载标识与预期版本转发状态写入。过期挂载或版本冲突被拒绝；冲突时采用返回的胜出状态。
4. 替换或会话切换时卸载。会话删除及孤儿 sweep 经所属 runtime 清理存储，不由 UI 任意删除文件系统。

<a id="followup-context"></a>

## 后续上下文在发送时取快照

SendPrompt 可携带 visualization_context {id, revision}。runtime 在提示发送／排队时读取该 revision 已确认 modelContent，并在输入文本前加围栏。未知 session／id／revision 保持原文本不变。Widget privateContent 不提升到模型上下文。

### ClientCommand · 继续 revision 2

```json
{
  "type": "send_prompt",
  "text": "Explain the selected option",
  "images": [],
  "visualization_context": {
    "id": "viz-example",
    "revision": 2
  }
}
```

验证方式: 接口摘录

将示例 ID 替换为实际发布返回的 ID。该字段不授权读取其他对话可视化，虚构 ID 不会贡献后续上下文。

<a id="private-pages"></a>

## 本机私有页面留在这台电脑上

本机私有页面使用另一个 flag：private_pages。Electron 打开它并注册 Page 工具。CLI、headless 和移动端保持关闭。页面存在 <config-home>/pages，在灵犀里打开。没有公开链接。

发布保存一段 HTML fragment。文档外壳，包括离线内容安全策略，在打开时才套上。list 返回这台电脑上页面的 id、revision 和标题。引用行把页面放进对话。该会话的 bridge 提供这一 revision。内容不会上传。

<a id="conversation-cards"></a>

## 把 Visualize 卡片绑定到云端记录

个人 Visualization 预览不接收共享绑定。包内使用示例数据。共享卡片需要为目标受众获得授权绑定，HTML 中不得嵌入凭据或私有记录。

任务提供 TeamDataset 时，list 每页最多返回本会话授权给该 Bot 的 20 张表的摘要。把返回的 cursor 作为下一次的 after，直到结果没有 cursor。用 describe 加表 ID 获取字段，再用 query 查记录。create、insert 和 patch 会产生提案。等待审批和发布确认后再使用新绑定。宿主决定审批人并处理 Bot 提案的行版本。

通过 lingxi.data.read(alias) 读取，或用 lingxi.data.watch(alias, onSnapshot) 订阅。刷新时替换获准显示的数据页，草稿单独保留，挂起时退订。权限失效后清除不可访问的内容。

修改需要 page.access === "edit"，新增还要满足 page.canInsert === true。只有带宿主审批字段的内置 records 卡片才能用 lingxi.data.form("records", { partition: "default" }) 新增。修改时从选中行的引用取得 record 和 expectedRevision。

自定义卡片有多个可选分区时，即使包含 default 也必须让用户明确选择。用 lingxi.data.insert(alias, { changes, partition }) 或 lingxi.data.patch(alias, { record, expectedRevision, changes }) 提交类型明确的草稿。只响应用户主动操作，由宿主提供唯一的保存按钮。发生冲突时保留草稿，核对当前记录后再提交。

- [表格归属与审批](datasets.md#team-approval)

<a id="server-pages"></a>

## 正式版与本地应用页面

正式版停用本地应用发布与远程启动。共享 Visualize 卡片仍可使用获授权的云端绑定。依赖本地应用动作的卡片在动作不可用期间保持只读。

- [本地应用可用范围](local-apps.md)

<a id="visualization-acceptance"></a>

## 跨平台验收

- 测试覆盖 revision 存储、token／generation 授权、过期状态拒绝、配额及共享宿主行为。按实际复制提示验证主题／语言、折叠与展开挂载及后续上下文。
- Electron 自定义 scheme 和 iOS／Android WebView 消息路由、触控、无障碍及 CSP 约束仍需实际宿主 UI 验收。共享 Rust 测试不能证明三端原生 viewer 均通过。

### 共享存储与宿主契约

```bash
cargo test --locked -p visualization --lib
cargo test --locked -p harness-runtime --features desktop --test inline_visualization
cargo test --locked -p harness-runtime --features desktop,mobile --test visualization_host
```

验证方式: 需环境验证

## 源码与文档基线

[源码仓库](https://github.com/lingxi-coder/harness-runtime)

- [harness-runtime/crates/runtime/src/inline_visualization.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/inline_visualization.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/desktop_visualization.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/desktop_visualization.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/src/mobile/visualization_host.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/src/mobile/visualization_host.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/tools/ui/src/inline_visualization.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/tools/ui/src/inline_visualization.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/src/store.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/src/store.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/src/service.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/src/service.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/src/document.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/src/document.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/src/context.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/src/context.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/src/checks.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/src/checks.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/tests/inline_visualization.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/tests/inline_visualization.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/runtime/tests/mobile/visualization_host.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/runtime/tests/mobile/visualization_host.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [lingxi-app/resources/team-visualization/guest.js](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/resources/team-visualization/guest.js) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/packages/teams/VisualizationMessage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/packages/teams/VisualizationMessage.tsx) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/firebase/src/conversation-data.mjs](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/firebase/src/conversation-data.mjs) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [harness-runtime/crates/visualization/assets/skill/SKILL.md](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/assets/skill/SKILL.md) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)

- lingxi-app: HEAD cbdc6314301a1bbfeb6a3198c8043b5849144216; 所据文件指纹 sha256:bd3c78f949462a5adbd025ee1dbd941db4f28bfee5404eedd925a6d53897a607
- harness-runtime: HEAD 9ca485d48fd28ce33f31a64bfe6ebf273e814b18; 所据文件指纹 sha256:e4b2c853abb2109e8d1b76cf85d94139da192de9a2998aa359bbddb90abf730b; 产品固定版本 9ca485d48fd28ce33f31a64bfe6ebf273e814b18

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
