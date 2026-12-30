# 会话中的云端数据表

用共享 Bot 记一笔账，在团队频道审批建表，或在 Visualize 卡片中编辑记录。每张表的权限都与所在会话关联。

<a id="find-tables"></a>

## 查找已有云端数据表

回到原会话查找已有数据表卡片，在会话详情的「数据权限」中查看本会话的授权。共享 Bot 只能列出本会话中授权给它的表。查询结果为空不代表其他会话也没有表。

正式版没有全账号数据集浏览入口。用原账号打开对应的 Bot 私聊或团队频道。若卡片已不可用，请当前所有者核对授权。

- [检查表格权限](datasets.md#share-data)

<a id="default-tables"></a>

## 新账号有哪些默认数据集？

新个人账号没有预设的云端数据表。团队里可能已有共享表。先到原频道检查已有卡片和你的权限，查表无需新建。

- [查找已有表](datasets.md#find-tables)

<a id="personal-data"></a>

## 在 Bot 私聊里建个人表

1. 打开与共享 Bot 的私聊。会话支持数据工具时，可以说“在这里记午餐费，第一笔是面条 32 元”。
2. 核对表名、字段和可选的首条记录，确认无误再批准。即使 Bot 由他人运行，这张表也归你个人所有。
3. 等数据表卡片出现后，再在同一会话请这个 Bot 查询合计。请求仍待处理时，保存结果还没有确认。

- [找到共享 Bot](bots.md#audience)

这项功能需要已启用的共享 Bot 私聊或团队频道。普通群聊、好友私聊和设备配对本身都不会授予表格访问权。

<a id="team-approval"></a>

## 在团队频道逐表审批

1. 频道成员向已加入频道的 Bot 发起建表请求，说明用途、列名和需要记录的第一笔数据。
2. 当前团队所有者逐表审核。所有者需要在目标频道中并能发消息。频道管理员或 Bot 维护者不能代为批准。
3. 所有者为这张表选择「仅查看」（默认）或「共同编辑」，再批准。表归团队所有。共同编辑允许获授权的成员新增记录，也能修改其他成员填写的行。

- [管理数据权限](datasets.md#share-data)

<a id="conversation-data"></a>

## 新增或修改记录

1. 在卡片上选择「新增记录」，填入咖啡 18 元。核对表单，只点一次「保存」。保存成功后合计为 50 元。输入内容本身不会写入数据。
2. 请 Bot 把午餐从 32 元改成 35 元。核对它提出的记录和金额后确认。即使有编辑权限，每次通过 Bot 写入仍需发起人确认。合计变为 53 元。
3. 在卡片中修改咖啡这条记录，把 18 元改为 20 元并保存。重新打开卡片，两条记录合计 55 元。

保存结果未确认时，重试原提交。若其他人已修改该行，先对比最新值与草稿，再决定如何保存。不要让 Bot 重复新增一行。

<a id="share-data"></a>

## 查看数据权限或停止共享

- 等 Bot 回复后，指定审批人可直接在会话中批准或拒绝。也可从会话详情打开「数据权限」查看待审批请求和有效授权。卡片菜单只显示当前卡片对应的授权。
- 权限变更中断后，可重试原操作或停止共享。若成员或所有者已变动，由当前所有者重新核对成员并明确授权，或停止共享。操作失败时不能假定原授权已撤销。
- 所有者可以更改本表的权限或选择「停止共享」。受影响的卡片将无法继续访问，原始记录和独立授权会保留。变更后请使用新授权的卡片。
- 成员离开后失去访问权，其他获授权成员仍可使用团队表。新成员和重新加入的成员不会自动获得访问权。成员变动或团队转交后，由当前所有者核对范围，再为当前频道成员重新授权。

<a id="bindings"></a>

## 在 Visualize 中使用数据表

首次建表获批后，发布的表格卡片绑定云端表。个人图表预览没有共享绑定。转到其他会话时，需要目标会话自己的授权。

固定快照保持不变。「仅查看」可以跟随最新记录。修改记录需要当前编辑授权，新增行还需要新增权限。访问权失效后，请关闭失效视图并检查「数据权限」。

- [卡片接口与保存方式](runtime-visualization.md#conversation-cards)

<a id="agent-data"></a>

## 共享 Bot 可以做什么

任务提供 TeamDataset 时，Bot 只能列出和查询本会话中明确授权给它的表。它可以提议建表、新增记录或修改指定记录。每项提案单独确认，通常在 24 小时后过期。

Bot 获得报告或定时任务的权限，不代表能访问底层表。若没有出现提案，请检查当前 Bot、会话以及服务是否已为该会话启用数据工具。

<a id="dataset-workspace"></a>

## 找不到数据集入口？

桌面、Web、iOS 和 Android 正式版均隐藏独立数据集管理页。请回到包含卡片的会话。「数据权限」只显示该会话的授权范围。

<a id="data-providers"></a>

## 本地数据源与只读卡片

正式版停用本地数据源，原配置和数据保留。外部实时表和固定快照不支持从卡片新增记录。需要本地应用处理的卡片仅供查看，配对其他设备也不会开放写入。

- [本地应用可用范围](local-apps.md#publish-local)

## 源码与文档基线

[源码仓库](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/packages/teams/ConversationData.tsx](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/packages/teams/ConversationData.tsx) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/packages/teams/VisualizationMessage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/packages/teams/VisualizationMessage.tsx) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/packages/teams/releaseFeatures.ts](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/packages/teams/releaseFeatures.ts) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/firebase/src/conversation-data.mjs](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/firebase/src/conversation-data.mjs) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/firebase/src/shared-bots.mjs](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/firebase/src/shared-bots.mjs) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/resources/team-visualization/guest.js](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/resources/team-visualization/guest.js) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/ios/native/Sources/Teams/TeamDataPermissions.swift](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/ios/native/Sources/Teams/TeamDataPermissions.swift) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/android/native/app/src/main/java/com/lingxi/code/teams/TeamDataPermissions.kt](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/android/native/app/src/main/java/com/lingxi/code/teams/TeamDataPermissions.kt) — 已提交源码 (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [harness-runtime/crates/tools/data/src/team_dataset.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/tools/data/src/team_dataset.rs) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/assets/skill/SKILL.md](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/assets/skill/SKILL.md) — 已提交源码 (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)

- lingxi-app: HEAD cbdc6314301a1bbfeb6a3198c8043b5849144216; 所据文件指纹 sha256:bd3c78f949462a5adbd025ee1dbd941db4f28bfee5404eedd925a6d53897a607
- harness-runtime: HEAD 9ca485d48fd28ce33f31a64bfe6ebf273e814b18; 所据文件指纹 sha256:e4b2c853abb2109e8d1b76cf85d94139da192de9a2998aa359bbddb90abf730b; 产品固定版本 9ca485d48fd28ce33f31a64bfe6ebf273e814b18

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
