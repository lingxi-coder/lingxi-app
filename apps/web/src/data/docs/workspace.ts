import type { DocPage, DocText } from './types';

const t = (en: string, zh: string): DocText => ({ en, zh });

export const webWorkspace: DocPage = {
  id: 'using-web', group: 'use',
  title: t('Web workspace', '网页工作区'),
  description: t('Chat with an Agent, find a friend or team conversation, and check notifications in the browser. Pair a computer when you want to work in a desktop session.', '在浏览器里与 Agent 对话、查找好友或团队会话、查看通知。要继续电脑上的项目会话时，再配对电脑。'),
  sourceUrl: 'https://github.com/lingxi-coder/lingxi-app',
  sources: [
    { repo: 'lingxi-app', path: 'apps/web/src/layouts/WorkspaceLayout.tsx' },
    { repo: 'lingxi-app', path: 'apps/web/src/teams/SignInCard.tsx' },
    { repo: 'lingxi-app', path: 'apps/web/src/pages/LoginPage.tsx' },
    { repo: 'lingxi-app', path: 'apps/web/src/pages/ChatPage.tsx' },
    { repo: 'lingxi-app', path: 'apps/web/src/chat/ChatSidebar.tsx' },
    { repo: 'lingxi-app', path: 'apps/web/src/chat/ChatWorkspace.tsx' },
    { repo: 'lingxi-app', path: 'apps/web/src/chat/agent/AgentPane.tsx' },
    { repo: 'lingxi-app', path: 'apps/web/src/chat/agent/ProviderSettings.tsx' },
    { repo: 'lingxi-app', path: 'apps/web/src/chat/agent/history.ts' },
    { repo: 'lingxi-app', path: 'packages/inbox/NotificationCenter.tsx' },
    { repo: 'lingxi-app', path: 'packages/inbox/contracts.ts' },
    { repo: 'lingxi-app', path: 'apps/web/src/pages/InboxPage.tsx' },
    { repo: 'lingxi-app', path: 'packages/inbox/InboxList.tsx' },
    { repo: 'lingxi-app', path: 'packages/inbox/controller.ts' },
    { repo: 'lingxi-app', path: 'apps/web/src/pages/FriendsPage.tsx' },
    { repo: 'lingxi-app', path: 'apps/web/src/pages/ServicesPage.tsx' },
    { repo: 'lingxi-app', path: 'packages/teams/HostedServices.tsx' },
  ],
  sections: [
    { id: 'sign-in', title: t('Sign in to the workspace', '登录网页工作区'), steps: [
      t('Choose Start chatting on the home page, or open the team invitation, friend link or Bot service link you received.', '在官网首页选择「开始对话」，也可以直接打开收到的团队邀请、好友链接或 Bot 服务链接。'),
      t('Continue with Google or enter your email and password. To create an account, switch to registration on the sign-in form.', '选择 Google 登录，或输入邮箱和密码。首次使用可在登录表单切换到注册。'),
      t('Check the account at the bottom of the conversation list. If needed, sign out and reopen the invitation with the intended account.', '核对对话列表底部显示的账号。若用错了账号，退出登录后再用受邀账号重新打开链接。'),
    ], links: [
      { label: t('Open Web Chat', '打开网页对话'), href: '/chat' },
      { label: t('Create or join a team', '创建或加入团队'), href: '/docs/teams' },
    ], note: t('The separate /login page previews the developer console. It sends no verification code and creates no account. For workspace access, open /chat.', '单独的 /login 页面用于预览开发者控制台，不会发送验证码或创建账号。要登录工作区，请从 /chat 进入。') },
    { id: 'web-chat', title: t('Set up a model and start a chat', '配置模型并开启新对话'), steps: [
      t('Choose New chat, then Set up a model. To manage existing connections, open Model providers from the account menu.', '选择「开启新对话」，再点「配置模型」。要管理已有连接，从账号菜单进入「模型服务」。'),
      t('Choose a provider and enter the API key in the settings form. For a custom service, also enter the base URL, protocol and model IDs. Save and check the connection result.', '选择服务商，在设置表单中填写 API 密钥。接入自定义服务时，还需填写服务地址、协议和模型 ID。保存后查看连接测试结果。'),
      t('Return to the message box, select a model and send a question. You can find previous Agent chats in the same browser under Agent.', '回到输入框，选择模型并发送问题。要继续之前的会话，在同一浏览器的「Agent 对话」中查找。'),
    ], links: [
      { label: t('Open model settings', '打开模型服务设置'), href: '/chat/settings/providers' },
      { label: t('Work with a Dataset', '在对话中使用数据集'), href: '/docs/datasets#agent-data' },
    ], note: t('Web Agent history stays in the browser where the chat started. A link alone cannot restore that history in a different browser. Model services saved to your account are managed separately.', '网页 Agent 对话历史保存在创建它的浏览器中。在其他浏览器打开链接无法恢复这段历史。保存在账号中的模型服务配置单独管理。') },
    { id: 'inbox', title: t('Find a conversation or private chat', '查找会话与私聊消息'), paragraphs: [
      t('Open Private chats for direct conversations with friends. Search by the start of the conversation title. For a team, Bot or computer, use its section in the conversation list.', '进入「私聊」查找与好友的一对一对话。搜索时输入会话标题开头的文字。要查找团队、Bot 或电脑上的会话，请从对话列表中的相应分组进入。'),
    ], bullets: [
      t('Open the menu above the list to filter by Unread or Attention. Check Archived if a conversation is missing. Clear the search and switch back to All when you finish.', '打开列表上方的菜单，按「未读」或「待处理」筛选。找不到对话时，检查「已归档」。查找结束后，清空搜索并切回「全部」。'),
      t('Use a conversation’s menu to pin it, archive it or mark it unread. To bring an archived conversation back, open Archived and toggle Archive off for that conversation.', '打开单条会话的菜单，可置顶、归档或标为未读。要恢复已归档的会话，先进入「已归档」，再取消该会话的「归档」。'),
      t('Mark listed conversations read affects the loaded list. Mark all read also covers matches beyond the loaded page and requires a connection. Check the active filters first.', '「将已列出的会话标为已读」只处理已加载的列表。「全部标为已读」还会覆盖尚未加载的匹配会话，需要联网。操作前先核对筛选条件。'),
    ], links: [
      { label: t('Open private chats', '打开私聊'), href: '/inbox' },
      { label: t('Continue a desktop session', '继续桌面会话'), href: '/docs/remote-control#same-account' },
    ] },
    { id: 'notifications', title: t('Notifications and read receipts', '通知与已读回执'), bullets: [
      t('Choose Notifications in the sidebar to review notices. In a conversation’s menu, choose all notifications or mentions, or use Mute to silence that conversation.', '从侧栏进入「通知」回看提醒。在单条会话的菜单里，可选择接收全部通知或只接收提及，也可以将该会话静音。'),
      t('Open Conversation settings in the Private chats menu to change read receipts. Both people must enable sharing before either can see a receipt.', '在「私聊」列表菜单中打开「会话设置」，选择是否共享已读回执。只有双方都开启共享，才能看到对方的回执。'),
    ], links: [{ label: t('Open notifications', '打开通知'), href: '/notifications' }] },
    { id: 'friends', title: t('Choose between Friends and Teams', '好友与团队怎么选'), paragraphs: [
      t('For a one-to-one chat outside a team, open Friends and send a request. To message someone already in your team, start a team DM. For a group discussion, use a group chat or channel.', '想和团队外的人单独聊天，可以从「好友」发送请求。联系已有的团队成员时，直接发起团队私信。多人讨论可用群聊或频道。'),
    ], links: [
      { label: t('Open Friends', '打开好友'), href: '/friends' },
      { label: t('Add a friend or share your link', '添加好友或分享好友链接'), href: '/docs/friends' },
      { label: t('Send a DM to a teammate', '给团队成员发私信'), href: '/docs/teams#direct-message' },
    ] },
    { id: 'services', title: t('Open a Bot service', '使用 Bot 服务'), steps: [
      t('Open the service link or paste it into Bot services. Sign in to review the publisher, request limits and retention statement.', '打开收到的服务链接，或在「Bot 服务」中粘贴链接。登录后查看发布者、请求额度和内容保留说明。'),
      t('The publisher pays for model calls and can read the conversation. If you agree, choose Agree and open, then New session. You can use the Bot without joining the publisher’s team.', '发布者承担模型费用，也能阅读这段会话。确认接受后选择「同意并打开」，再点「新会话」。使用服务无需加入发布者的团队。'),
      t('If a request fails, check the remaining daily allowance and whether the publisher’s computer is online. If access has changed, open the link again with the account it was shared with.', '请求失败时，检查当天剩余额度和发布者的电脑是否在线。若提示访问权限已变更，用获准的账号重新打开链接。'),
    ], links: [
      { label: t('Open Bot services', '打开 Bot 服务'), href: '/services' },
      { label: t('Choose who can use your Bot', '选择谁能使用你的 Bot'), href: '/docs/bots#audience' },
    ] },
  ],
};
