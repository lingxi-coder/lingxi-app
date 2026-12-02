# 数据集

创建数据集，以固定版本、最新数据或共同编辑的方式分享到会话，连接数据源，并把数据绑定到应用、页面、Bot 和任务。

<a id="personal-data"></a>

## 创建数据集并添加记录

1. 在桌面端从「应用」侧栏打开「数据集」，或点 Chat 顶栏的「数据集」。你的数据集列在「LingXi Cloud」下。选择「新建数据集」并填写名称。
2. 选择「字段」创建：最多添加 64 个字段，每个字段有名称、类型和「必填」。也可以选择「CSV 文件」：第一行是字段名，类型会根据各行推断，创建前可以修改；点「创建数据集」后一次最多导入 5,000 行。导入中断时重试即可继续。
3. 使用最近回复中的 Schema：当 Chat 中最近一条助手回复含有一个 JSON Schema 代码块时，从 Chat 顶栏打开「数据集」，「新建数据集」会提供这个选项并自动填好字段。不是简单文本、数字、是否或日期的属性会保留为「自定义」字段。
4. 在「记录」标签中可以「添加记录」，也可以编辑某一行；保存时只提交你改过的字段。在 Web Chat 中，打开输入框旁的「数据集」开关，或附加「我的数据集」中的一项；助手查找和读取你的数据会直接进行，创建数据集和写入记录都要等你批准。

<a id="dataset-workspace"></a>

## 使用数据集

- 记录：分页浏览记录，添加、编辑或「归档」。归档的记录不再出现在列表中，历史会保留。
- 结构：修改字段、新增字段、调整「必填」后点「应用」。只放宽结构的修改会作为新的结构版本直接生效。会改写已存记录的修改（例如删除字段）要先「检查记录」，再「更新结构」；只要有记录不符合，就不会改动任何内容，未完成的更新可以继续或忽略。
- 动态：「显示动态」列出最近 30 天的记录变更，最新的在前。更早的变更会过期。
- 分享：选择团队和会话，按下文的方式分享数据。
- 页面：把展示这份数据集的交互页面发布到已分享过该数据集的会话。
- 「删除」会把数据集及其记录从你的账号和所有分享过的会话中移除。

<a id="share-data"></a>

## 把数据分享到会话

1. 在团队会话中点「添加数据」，选择数据位置：我的数据集、团队数据集或本会话中已共享的数据；也可以在数据集的「分享」标签里选择团队和会话。
2. 选择访问方式：「使用固定版本」分享一份不可变快照，「查看最新」分享只读的当前记录，「共同编辑」允许对方读写。可以限制可见字段和分区。
3. 确认「分享给 …」的受众后点「分享数据」。

撤销权限或退出团队只影响之后的读取。对方已经看到或导出的内容由对方持有。数据集升级之前分享的记录卡片现在是固定的单条记录分享：打开后看到的正是那一条记录，而不是整个数据集。

<a id="conversation-data"></a>

## 在会话中打开共享的数据

共享的数据集会以卡片形式出现在会话里。选择「打开最新数据」或「打开固定数据」，用「下一页」「上一页」翻页，「刷新」重新读取，「显示动态」查看最近变更。在「共同编辑」下，「编辑记录」可修改可编辑字段，「保存记录」提交；保存时提示记录已变化，请先加载最新版本再保存。

<a id="data-providers"></a>

## 连接数据库或文件夹

在「添加数据源」里（网页和桌面端都有）添加数据源。在桌面端，先选择凭据保存在哪里：「仅这台 Mac」，或「LingXi 云（Mac 关机时也能用）」；网页端只有「LingXi 云」。然后选择类型、填写名称和连接信息，再保存。「仅这台 Mac」支持 PostgreSQL、MySQL、SQLite、MongoDB、Redis、文件和对象存储；密码和密钥保存在这台 Mac 的钥匙串里，这台 Mac 开机时才能读取。在数据源页面可以「测试连接」、编辑或移除。在侧栏展开数据源即可看到它的表；表页面显示列和「记录预览」，可以筛选和排序。

「LingXi 云」替你运行 PostgreSQL、MySQL、MongoDB、Redis 和对象存储。对象存储可以是任何兼容 S3 的服务，例如 S3、R2、使用 HMAC 密钥的 Google Cloud Storage、OSS 或 COS，其中的 CSV、JSON、JSONL 和 Excel 文件就是表。它从互联网通过始终启用的 TLS 连接，并且只连接公网地址，所以数据库必须允许任意 IP 地址连接；内网、本机和云元数据地址会被拒绝。凭据只发送一次并加密保存：之后数据源页面只显示它连到哪里（主机和用户，或存储桶）以及「凭据已设置」，不会显示凭据本身。用「更换凭据」设置新的密码或密钥，用「更改连接」修改连接并保留凭据，另有「测试连接」「停用」「启用」和「移除」。

在表页面点「新建实时数据集」，选择「要显示的列」「主键列」和可选的分区列，然后「创建实时数据集」。数据仍留在数据库里。连接在 Mac 上的数据源，其数据集通过所有者的 Mac 读取，这台 Mac 需要开机并打开灵犀，网页和手机上会提示「在灵犀 Desktop 上打开」。「LingXi 云」数据源的数据集由 LingXi 云直接读取，所以所有者和成员在网页、桌面端和手机上都能读取，即使所有者的 Mac 已关机；「LingXi 云」数据源的表页面显示列，创建实时数据集之后才显示记录。实时数据集只能以只读方式分享，撤销分享后，下一次读取就会被拒绝。

发布报表时，所有者打开实时数据集的「报表」标签，选择分组列、分区列、指标和会话，然后「发布报表」。连接在 Mac 上的数据源，要在持有该数据源的 Mac 上操作：这台 Mac 计算并签名汇总结果，原始行和连接信息都不会离开它。「LingXi 云」数据源则在网页或桌面端操作：由 LingXi 云自己计算汇总结果，报表里没有原始行，也没有凭据。

<a id="agent-data"></a>

## 让 Agent 查询和修改你的数据

- 在桌面端会话及其定时任务中，Agent 能看到你的数据源、其中的表和列以及你的数据集，并对它们做结构化查询：筛选、排序、分组汇总，每页最多 50 行。它以你的权限读取，不需要批准，计划模式下也可以。
- Agent 可以保存 LingXi 云数据集中的一条记录，整条替换或只改部分字段。每次写入都会请求你的批准，除非你在权限提示中允许了对该数据集的写入。
- 在打开了「数据集」的 Web Chat 中，助手对 LingXi 云中的数据有同样的工具；连接在 Mac 上的数据源和实时数据集在这里不可用。
- 团队 Bot 只能读取分享到其会话的报表，在分享允许时还可以为报表的某一组发起复核。Local App 的 Agent 没有这些工具。
- Agent 的每次查询和写入都会出现在数据集「动态」的「Agent 动态」中，你可以查看 90 天内的记录。

<a id="bindings"></a>

## 在应用、页面、Bot 和任务中使用数据集

- Local App：应用声明数据绑定。在桌面端打开「应用」→ 该应用的详情面板 →「数据绑定」，填写数据集 ID、共享授权；只读绑定还可以指定固定快照。
- 交互页面：在可视化中选择「发布交互页面」，选好会话和其中的数据分享，复核代码、资源和允许的操作后发布。
- 共享 Bot：维护者在会话中打开「Bot 数据集权限」，填写数据集 ID 和任务计划后复核。权限只适用于该会话中当前发布的 Bot，并可在同一处撤销。
- 定时任务：在「定时任务」中打开任务，选择「绑定数据集」，填写数据集 ID 和任务计划并复核。

## 源码与文档基线

[源码仓库](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/packages/teams/DatasetsWorkspace.tsx](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/packages/teams/DatasetsWorkspace.tsx) — 已提交源码 (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [lingxi-app/packages/teams/dataset-workspace-model.ts](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/packages/teams/dataset-workspace-model.ts) — 已提交源码 (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [lingxi-app/packages/teams/DatasetActivity.tsx](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/packages/teams/DatasetActivity.tsx) — 已提交源码 (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [lingxi-app/packages/teams/DatasetConversation.tsx](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/packages/teams/DatasetConversation.tsx) — 已提交源码 (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [lingxi-app/packages/teams/DatasetPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/packages/teams/DatasetPage.tsx) — 已提交源码 (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [lingxi-app/packages/teams/BotDatasetTaskSettings.tsx](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/packages/teams/BotDatasetTaskSettings.tsx) — 已提交源码 (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [lingxi-app/apps/electron/src/renderer/components/LocalAppDatasets.tsx](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/apps/electron/src/renderer/components/LocalAppDatasets.tsx) — 已提交源码 (e816e737ef56dc1d16880655493a28ae7fa4b9dd)
- [lingxi-app/apps/electron/src/renderer/components/LocalAppDataSettings.tsx](https://github.com/lingxi-coder/lingxi-app/blob/e816e737ef56dc1d16880655493a28ae7fa4b9dd/apps/electron/src/renderer/components/LocalAppDataSettings.tsx) — 已提交源码 (e816e737ef56dc1d16880655493a28ae7fa4b9dd)

- lingxi-app: HEAD e816e737ef56dc1d16880655493a28ae7fa4b9dd; 所据文件指纹 sha256:64abf640b327427d27e0c43515d4b8aa48284c1b88b8d243e6abdf648f25b052

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
