# Web · 工作区、远控与文档

从网页路由查找协作服务、配对的桌面宿主、公开文档和控制台预览各自的实现。

<a id="web-current-boundary"></a>

## 网页与宿主各自负责什么

React/Vite 应用提供公开文档和需要登录的工作区。网页对话调用模型服务，将 Agent 历史保存在浏览器中。协作页面用当前账号请求数据并订阅变更。远控将操作发送到已配对的桌面端，项目命令在那台电脑上执行。

开发者控制台使用独立的预览流程。提交 /login 表单后，页面更新本地状态并进入 /console，不发送验证码。预览页的用量、余额与 API 密钥记录来自 mockData。

- [网页工作区指南](using-web.md)
- [配对桌面电脑](remote-control.md#same-account)

<a id="web-route-and-state"></a>

## 路由与数据来源

路由器规范化固定路径，保留远控与服务链接中标识符的大小写。在公开站点、协作、远控登录和远控工作区之间切换时，浏览器重新加载文档，使目标页面使用相应的响应头。

src/app/docRoutes.ts 的页面 ID 需与 src/data/docs 一致。独立的路由清单使首页无需加载手册正文。文档渲染、搜索、复制与 Markdown 导出共用同一份双语数据。仅 API 参考页加载 /api-index.json。

| 路由 | 处理逻辑与数据 |
| --- | --- |
| /docs 与 /docs/<id> | 公开手册、章节锚点与生成的 API 索引。 |
| /chat、/chat/settings/providers | 网页 Agent 对话、团队和好友会话，以及模型服务设置。 |
| /inbox、/notifications | 好友私聊和通知中心。/projects 也解析为 /inbox。 |
| /teams、/teams/join | 团队工作区及邀请确认。 |
| /friends、/friends/add | 好友对话、请求和好友链接。 |
| /services、/services/<id> | 托管 Bot 服务与使用条件。 |
| /remote、/login/remote | 选择电脑、配对及远控登录。电脑 ID 与会话 ID 共同定位共享会话。 |
| /login、/console/* | 使用本地表单状态和示例数据的控制台预览。 |
| /download、/pricing | 平台开放情况和套餐示例。 |

<a id="web-build-and-hosting"></a>

## 构建与托管

Vite 将网站构建到 dist。仓库根目录的 firebase.json 优先转发 API 请求，页面路由回退到 index.html。模型管理入口为 /admin/models。

Firebase Hosting 将 /v1/inbox 和 /v1/llm 请求分别交给 inboxApi 和 llmApi。可视化订阅路径 /v1/teams/visualization-watch 使用 teamsWatchApi。团队、好友、Bot 服务和数据集路由使用 teamsApi。其余 /v1/** 请求交给 catalogApi。

文档脚本需要 Python 3.11 或更高版本。只有产品仓库时用 docs:check:content 核对已保存的来源与导出。三个 SDK 仓库与产品仓库并列时，可执行 docs:sync 和 docs:check 更新并核对源码版本。

### 从产品根目录开发官网

```bash
npm --prefix apps/web ci
npm --prefix apps/web run docs:check:content
npm --prefix apps/web run typecheck
npm --prefix apps/web test
npm --prefix apps/web run build
npm --prefix apps/web run dev -- --host 127.0.0.1
```

验证方式: 需环境验证

<a id="web-verification"></a>

## 验证网站与工作区

- 直接打开 /docs/using-web#friends，切换语言、搜索章节并复制页面。在手机宽度下检查导航与表格。
- 构建后直接打开文档子路径并刷新，检查托管路由回退。登录、邀请与消息送达需连接相应服务验证，远程执行还需要已配对的电脑。

- [本地 Node Bridge 接入](bridge-client.md)
- [桌面运行时宿主](desktop-host.md)
- [文档检查](validation-evidence.md#docs)

## 源码与文档基线

[源码仓库](https://github.com/lingxi-coder/lingxi-app/tree/main/apps/web/src/app/App.tsx)

- [lingxi-app/apps/web/src/app/App.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/app/App.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/app/router.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/app/router.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/app/docRoutes.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/app/docRoutes.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/layouts/WorkspaceLayout.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/layouts/WorkspaceLayout.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/InboxPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/InboxPage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/ChatPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/ChatPage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/ChatWorkspace.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/ChatWorkspace.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/agent/client.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/agent/client.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/agent/history.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/agent/history.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/RemotePage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/RemotePage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/RemoteSignInPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/RemoteSignInPage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/remote/viewerConnection.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/remote/viewerConnection.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/teams/SignInCard.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/teams/SignInCard.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/vite.config.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/vite.config.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/app/usePersistentState.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/app/usePersistentState.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/DocsPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/DocsPage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/LoginPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/LoginPage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/ConsolePages.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/ConsolePages.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/data/mockData.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/data/mockData.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/utils/apiKeys.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/utils/apiKeys.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/package.json](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/package.json) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/firebase.json](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/firebase.json) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)

- lingxi-app: HEAD ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d; 所据文件指纹 sha256:ba8fc2376a02120c5ddbdb705eeab6d7b527b5bbccaf76e76150dc7d58aed9d8

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
