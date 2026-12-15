# 网页工作区

在浏览器里与 Agent 对话、查找好友或团队会话、查看通知。要继续电脑上的项目会话时，再配对电脑。

<a id="sign-in"></a>

## 登录网页工作区

1. 在官网首页选择「开始对话」，也可以直接打开收到的团队邀请、好友链接或 Bot 服务链接。
2. 选择 Google 登录，或输入邮箱和密码。首次使用可在登录表单切换到注册。
3. 核对对话列表底部显示的账号。若用错了账号，退出登录后再用受邀账号重新打开链接。

- [打开网页对话](https://lingxios.net/chat)
- [创建或加入团队](teams.md)

单独的 /login 页面用于预览开发者控制台，不会发送验证码或创建账号。要登录工作区，请从 /chat 进入。

<a id="web-chat"></a>

## 配置模型并开启新对话

1. 选择「开启新对话」，再点「配置模型」。要管理已有连接，从账号菜单进入「模型服务」。
2. 选择服务商，在设置表单中填写 API 密钥。接入自定义服务时，还需填写服务地址、协议和模型 ID。保存后查看连接测试结果。
3. 回到输入框，选择模型并发送问题。要继续之前的会话，在同一浏览器的「Agent 对话」中查找。

- [打开模型服务设置](https://lingxios.net/chat/settings/providers)
- [在对话中使用数据集](datasets.md#agent-data)

网页 Agent 对话历史保存在创建它的浏览器中。在其他浏览器打开链接无法恢复这段历史。保存在账号中的模型服务配置单独管理。

<a id="inbox"></a>

## 查找会话与私聊消息

进入「私聊」查找与好友的一对一对话。搜索时输入会话标题开头的文字。要查找团队、Bot 或电脑上的会话，请从对话列表中的相应分组进入。

- 打开列表上方的菜单，按「未读」或「待处理」筛选。找不到对话时，检查「已归档」。查找结束后，清空搜索并切回「全部」。
- 打开单条会话的菜单，可置顶、归档或标为未读。要恢复已归档的会话，先进入「已归档」，再取消该会话的「归档」。
- 「将已列出的会话标为已读」只处理已加载的列表。「全部标为已读」还会覆盖尚未加载的匹配会话，需要联网。操作前先核对筛选条件。

- [打开私聊](https://lingxios.net/inbox)
- [继续桌面会话](remote-control.md#same-account)

<a id="notifications"></a>

## 通知与已读回执

- 从侧栏进入「通知」回看提醒。在单条会话的菜单里，可选择接收全部通知或只接收提及，也可以将该会话静音。
- 在「私聊」列表菜单中打开「会话设置」，选择是否共享已读回执。只有双方都开启共享，才能看到对方的回执。

- [打开通知](https://lingxios.net/notifications)

<a id="friends"></a>

## 好友与团队怎么选

想和团队外的人单独聊天，可以从「好友」发送请求。联系已有的团队成员时，直接发起团队私信。多人讨论可用群聊或频道。

- [打开好友](https://lingxios.net/friends)
- [添加好友或分享好友链接](friends.md)
- [给团队成员发私信](teams.md#direct-message)

<a id="services"></a>

## 使用 Bot 服务

1. 打开收到的服务链接，或在「Bot 服务」中粘贴链接。登录后查看发布者、请求额度和内容保留说明。
2. 发布者承担模型费用，也能阅读这段会话。确认接受后选择「同意并打开」，再点「新会话」。使用服务无需加入发布者的团队。
3. 请求失败时，检查当天剩余额度和发布者的电脑是否在线。若提示访问权限已变更，用获准的账号重新打开链接。

- [打开 Bot 服务](https://lingxios.net/services)
- [选择谁能使用你的 Bot](bots.md#audience)

## 源码与文档基线

[源码仓库](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/apps/web/src/layouts/WorkspaceLayout.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/layouts/WorkspaceLayout.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/teams/SignInCard.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/teams/SignInCard.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/LoginPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/LoginPage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/ChatPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/ChatPage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/ChatSidebar.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/ChatSidebar.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/ChatWorkspace.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/ChatWorkspace.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/agent/AgentPane.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/agent/AgentPane.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/agent/ProviderSettings.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/agent/ProviderSettings.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/agent/history.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/agent/history.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/inbox/NotificationCenter.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/inbox/NotificationCenter.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/inbox/contracts.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/inbox/contracts.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/InboxPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/InboxPage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/inbox/InboxList.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/inbox/InboxList.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/inbox/controller.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/inbox/controller.ts) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/FriendsPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/FriendsPage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/ServicesPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/ServicesPage.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/teams/HostedServices.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/teams/HostedServices.tsx) — 已提交源码 (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)

- lingxi-app: HEAD ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d; 所据文件指纹 sha256:ba8fc2376a02120c5ddbdb705eeab6d7b527b5bbccaf76e76150dc7d58aed9d8

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
