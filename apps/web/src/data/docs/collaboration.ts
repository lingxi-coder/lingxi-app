import type { DocPage } from './types';

const t = (en: string, zh: string) => ({ en, zh });
const sourceUrl = 'https://github.com/lingxi-coder/lingxi-app';

export const collaborationPages: DocPage[] = [
  {
    id: 'teams', group: 'product', sourceUrl,
    title: t('Teams, chats and messages', '团队、群聊与私信'),
    description: t('Create a team, start a conversation, send a message or work with a shared Bot.', '创建团队，开群聊、频道或私信，发送消息，和共享 Bot 一起工作。'),
    sources: [
      { repo: 'lingxi-app', path: 'packages/teams/TeamSidebar.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/NewConversationDialog.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/Composer.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/attachments.ts' },
      { repo: 'lingxi-app', path: 'packages/teams/TeamDetailsDrawer.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/BotDirectory.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/AutoReplyDialog.tsx' },
      { repo: 'lingxi-app', path: 'apps/firebase/src/shared-bots.mjs' },
      { repo: 'lingxi-app', path: 'apps/electron/src/main/teams/replyTriage.ts' },
    ],
    sections: [
      { id: 'create-team', title: t('Create a team', '创建团队'), steps: [
        t('Sign in and open Teams. From the team switcher choose Create a team.', '登录后打开「团队」，在团队切换菜单中选择「创建团队」。'),
        t('Enter a name and confirm. The new team opens under your account.', '填写名称并确认。创建成功后会打开新团队。'),
      ], links: [{ label: t('Open Teams', '打开团队'), href: '/teams' }] },
      { id: 'invite', title: t('Invite a member or join a team', '邀请成员或加入团队'), paragraphs: [
        t('An owner or admin opens the team details, creates an invitation and shares its link. The recipient can open the link or paste the code under Join with an invite, sign in and confirm. An expired or revoked invitation needs replacing.', '团队所有者或管理员在团队详情里创建邀请并分享链接。接收者可以打开链接，也可以在「通过邀请加入」里粘贴邀请码，登录并确认。邀请过期或已撤销时，请对方重新邀请。'),
      ], links: [{ label: t('Invite a friend to a team', '邀请好友加入团队'), href: '/docs/friends#team-offer' }] },
      { id: 'roles', title: t('Roles, ownership and leaving a team', '角色、所有权与退出团队'), bullets: [
        t('Owner: everything an admin can do, plus delete the team, make or remove admins and Make owner. Handing over ownership keeps the old owner as an admin. The single owner cannot leave.', '所有者：拥有管理员的全部权限，还可以删除团队、设置或取消管理员，以及「设为所有者」。转让后原所有者保留管理员身份。唯一的所有者不能退出团队。'),
        t('Admin: create and revoke invites, invite friends and remove ordinary members. Member: use permitted conversations and shared Bots, and Leave team.', '管理员：创建和撤销邀请、邀请好友、移除普通成员。成员：使用有权限的对话和共享 Bot，也可以「退出团队」。'),
        t('An invite link allows 1–50 uses and expires after 1 hour to 7 days. Leaving or removal ends access to the team’s conversations and shared Bots; returning needs a new invite. Delete team removes access for everyone and cannot be undone. A team has at most 200 members and a person joins at most 20 teams.', '邀请链接可用 1–50 次，有效期 1 小时到 7 天。退出或被移除后将无法访问团队对话和共享 Bot，重新加入需要新邀请。「删除团队」会让所有人失去访问权限，且无法撤销。每个团队最多 200 名成员，每人最多加入 20 个团队。'),
      ] },
      { id: 'chat-type', title: t('Choose a chat', '新建哪种对话'), paragraphs: [
        t('To chat privately with the LingXi assistant, use New Chat in the main workspace. Open a team to start a DM with a member, a group chat with several participants, a named channel, or a direct chat with a shared Bot. A conversation in Friends reaches the friend you select.', '想单独问灵犀助手，在主界面新建对话。想找团队成员说话，进入团队后选成员私信、多人群聊或有名称的频道；想找共享 Bot，选择 Bot 对话。联系好友可以从「好友」选人打开对话。'),
      ] },
      { id: 'group-chat', title: t('Start a group chat or channel', '创建群聊或频道'), steps: [
        t('Select the team. For a group, use the + beside Direct messages, choose New message → Group and select the people and any participating Bots.', '先选团队。建群时点「私信」旁的加号，在「新建私信」里选「群聊」，勾选成员以及需要参与的 Bot。'),
        t('Confirm to open the group. A group with other people can use a generated name. If you selected only Bots, enter a name. To create a named channel, use the + beside Channels, enter the channel name, choose its participants and confirm.', '确认后打开群聊。有其他真人成员时可沿用自动生成的群名。只选了 Bot 时需要填写群名。建频道请点「频道」旁的加号，输入频道名称，选择参与者并确认。'),
      ] },
      { id: 'direct-message', title: t('Start a direct message (DM)', '发起成员私聊（DM）'), paragraphs: [
        t('In the team, choose Direct messages → New message → Direct message and select one current member. An existing DM with that person opens again. For a friend outside the team, open the conversation in Friends. To start a personal conversation with the LingXi assistant, use New Chat.', '在团队里打开「私信 → 新建私信 → 私信」，选择一名当前成员。双方已有私信时会重新打开原对话。联系团队外的好友可以打开「好友」里的对话。想与灵犀助手单独交谈，则使用主界面的新对话入口。'),
      ], links: [
        { label: t('Open Friends', '打开好友'), href: '/friends' },
        { label: t('Add a friend or share a link', '添加好友或分享链接'), href: '/docs/friends#add-friend' },
      ] },
      { id: 'send-message', title: t('Send a message or attachment', '发送消息或附件'), paragraphs: [
        t('Open the intended DM, group or channel. Type a message or attach a file, wait for any uploads and choose Send. On Web and Desktop, Enter sends and Shift+Enter inserts a new line. For a reply to a particular message use Reply on that message.', '打开目标私信、群聊或频道，输入文字或添加文件，等附件上传完成后点发送。Web 和桌面端按 Enter 发送，Shift+Enter 换行。要回复某条消息，可在那条消息上选择「回复」。'),
        t('On Web, attach up to five nonempty files per message, up to 10 MB each and 20 MB in total. Teams accepts PNG, JPEG, PDF and plain text. Channels, direct messages and Bot DMs also support WAV and MP4.', '网页版每条消息最多附加 5 个非空文件，单个文件上限 10 MB，合计上限 20 MB。团队支持 PNG、JPEG、PDF 和纯文本，频道、成员私信和 Bot 私聊还支持 WAV 与 MP4。'),
        t('If a message is pending, reconnect and check the original entry. Web and Desktop retry temporary failures automatically. If the entry shows Retry, use that button. A delivered message and a completed Bot task have separate statuses.', '遇到待发送状态，重新连接后查看原消息。Web 和桌面端会自动重试临时失败的消息。原记录上出现「重试」按钮时再点。消息送达后，可在 Bot 任务卡里另行查看执行结果。'),
      ], links: [{ label: t('Notifications and read receipts', '通知与已读回执'), href: '/docs/using-web#notifications' }] },
      { id: 'bot-chat', title: t('Message a Bot directly or address it in a group', '与 Bot 私聊或在群里点名'), paragraphs: [
        t('Use the + beside Bot chats, select an available shared Bot and open the chat. A Bot DM already addresses the Bot. In a group or channel, type @ and pick a participating Bot from the suggestions to request work from it explicitly.', '在「Bot 对话」旁点加号，选择可用的共享 Bot 并打开对话。Bot 私聊里的消息直接发给它，无需 @。在群聊或频道里要明确派给某个 Bot，可以输入 @ 并从候选列表中点选它。'),
      ], links: [{ label: t('Let a Bot respond to ordinary messages', '让 Bot 自主判断普通消息是否需要回复'), href: '/docs/teams#auto-reply' }] },
      { id: 'auto-reply', title: t('Let a Bot decide whether to reply', '让 Bot 自主判断是否回复'), steps: [
        t('Open the team’s Bots settings and select the Bot to check whether it can decide when to reply. The Bot needs auto-reply enabled in its existing publication and a Decision service on the Mac that hosts it.', '打开团队的 Bot 设置，选择该 Bot，查看它能否自主判断是否回复。Bot 需要在已发布的配置中启用自主回复，并在宿主 Mac 上配置 Decision 服务。'),
        t('In the group, channel or Bot DM, a participant opens “Bots that answer on their own”, selects the participating Bot and saves. This setting applies to that conversation. A group or channel has two more settings in the same window: “Most Bots that answer one message on their own” (1 to 5, 1 by default) and “Let Bots also judge messages that @mention only people” (off by default).', '参与者在群聊、频道或 Bot 私聊中打开「自主回复的 Bot」，选中该 Bot 后保存。这个设置只作用于当前对话。群聊和频道里，同一个窗口还有两项设置：「每条消息最多几个 Bot 自主回复」（1 到 5，默认 1）和「让 Bot 也判断只 @ 了成员的消息」（默认关闭）。'),
        t('Send a normal group or channel message without an @. An enabled, available Bot can answer or stay silent. With either switch off, an ordinary unaddressed group message does not start a task for it. A Bot DM already makes a direct request. Enabling this option there lets it leave an acknowledgement unanswered.', '在群聊或频道里直接发一条普通消息，无需 @。满足配置且可用的 Bot 可以回复，也可以保持安静。Bot 或当前会话的开关关闭时，未点名的普通群消息不会触发它。Bot 私聊本身就是直接请求。在私聊里开启自主判断后，它可以选择不再回复一句「谢谢」。'),
      ], links: [{ label: t('Who answers when several Bots could', '多个 Bot 都能回复时由谁回复'), href: '/docs/teams#reply-rounds' }, { label: t('Which messages ask a Bot', '哪些消息会让 Bot 回复'), href: '/docs/teams#bot-mentions' }] },
      { id: 'reply-rounds', title: t('Who answers when several Bots could', '多个 Bot 都能回复时由谁回复'), paragraphs: [
        t('In a group or channel, a message that asks no Bot is not judged by each Bot on its own. The service opens a round of about 15 seconds. Each Bot with auto-reply on in this chat reports how sure it is that a reply is wanted, and the service picks the surest ones, up to “Most Bots that answer one message on their own” (1 by default). The Bots not picked do not run and use no quota. A newer message from a person ends a round that is still open, and a Desktop that does not answer within the round is left out of it.', '在群聊或频道里，没有点名任何 Bot 的消息，不再由每个 Bot 各自决定要不要回。服务会开启一个约 15 秒的轮次：本对话中开启了自主回复的 Bot 各自报告对「需要回复」有多大把握，服务挑出把握最大的几个，人数不超过「每条消息最多几个 Bot 自主回复」（默认 1）。没被选中的 Bot 不会运行，也不占用额度。有人发出更新的消息时，尚未结束的轮次即作废；在轮次内没有回应的 Desktop 不参与本轮。'),
        t('Bots are ranked by how sure they are. A Bot that was spoken to comes first, then one whose own keyword matched, then one that judged a reply is wanted, then one that is willing to reply but may stay silent. Bots on different Desktops are compared by that level first. Decision probabilities from different maintainers’ services are not compared directly: they only order Bots of the same level, and a fixed order settles any tie left. A Bot whose own judgement was “no” never answers. If a chosen Bot has not started about 20 seconds later, the next-ranked Bot takes its place, once.', 'Bot 按把握程度排序：被直接对话的最先，其次是命中了自己关键词的，其次是自己判断需要回复的，最后是愿意回复但可以选择不回的。不同 Desktop 上的 Bot 先比较这个等级。不同维护者的判断服务给出的概率不直接比较，只用来给同一等级的 Bot 排先后，仍相同时按固定顺序决定。自己判断「不需要回复」的 Bot 不会回复。被选中的 Bot 约 20 秒后仍没有开始时，由排名下一位的 Bot 顶替，只顶替一次。'),
      ] },
      { id: 'bot-mentions', title: t('Which messages ask a Bot', '哪些消息会让 Bot 回复'), bullets: [
        t('@ a Bot: that Bot answers and no other Bot joins in, whatever its settings. In a group it cannot choose to stay silent.', '@ 了某个 Bot：由它回复，其他 Bot 不会插话，不管它们怎么设置。在群里它不能选择沉默。'),
        t('@ several Bots: each one answers in its own role, and each is told which others were asked too.', '@ 了几个 Bot：每个都按各自的角色回复，并知道还有哪些 Bot 被问到。'),
        t('Replying to a Bot’s message, or calling a Bot by name, without an @: this counts as speaking to that Bot. It answers unless the message plainly needs no answer.', '没有 @，但回复了某个 Bot 的消息，或在文字里叫了它的名字：视为在对这个 Bot 说话。除非消息明显不需要回答，否则它会回复。'),
        t('@ only people: Bots stay quiet, unless the chat turns on “Let Bots also judge messages that @mention only people”. Then the message takes part in a round like any ordinary message.', '只 @ 了成员：Bot 保持安静，除非本对话开启了「让 Bot 也判断只 @ 了成员的消息」。开启后，这条消息和普通消息一样参与轮次。'),
        t('No @ and no name: the Bots with auto-reply on in this chat take part in a round.', '既没有 @ 也没有叫名字：本对话中开启了自主回复的 Bot 参与轮次。'),
        t('Quiet hours and the cooldown set for a Bot apply only when it judges for itself, never to a message that asked it.', '为 Bot 设置的安静时段和冷却时间只在它自行判断时生效，不适用于点名它的消息。'),
        t('The Bot’s Desktop is offline: in a group or channel the message still posts, and the chat shows that the Bot is offline and will reply when it’s back online. The Bot answers once its Desktop returns, for up to a day, and after that the task card shows it expired. A Bot DM, or a hosted Bot service, does not take a message while its host is offline.', 'Bot 所在的 Desktop 离线：在群聊或频道里消息照常发出，对话里会显示该 Bot 已离线、上线后会回复。Desktop 回来后 Bot 再回复，最长等一天，超过一天任务卡显示已过期。Bot 私聊和托管的 Bot 服务在宿主离线时不接收消息。'),
        t('Editing a message does not notify a Bot, because an edit never starts a Bot task. To ask a Bot, send a new message. Recalling a message ends its open round and cancels the Bot requests still waiting to run.', '编辑消息不会通知 Bot，因为编辑不会产生新的 Bot 任务。要请求 Bot，请另发一条消息。撤回消息会结束它尚未结束的轮次，并取消仍在排队的 Bot 请求。'),
        t('Text a Bot writes never asks another Bot and never opens a round, and an @ in it triggers nothing. A Bot asks another Bot only through the delegation described next.', 'Bot 写出的文字不会让别的 Bot 回复，也不会开启轮次，文字里的 @ 不会触发任何事。Bot 只能通过下一节说明的委托去请求另一个 Bot。'),
      ] },
      { id: 'bot-delegation', title: t('Let a Bot ask another Bot for help', '让 Bot 请另一个 Bot 帮忙'), paragraphs: [
        t('In a group or channel, a Bot that is working on your request can hand part of it to another Bot that takes part in the same chat. It does this as a step of its own work, not because its text contains an @. It either waits for the other Bot’s answer and goes on with it, or lets the other Bot answer in the chat itself.', '在群聊或频道里，正在处理你请求的 Bot 可以把其中一部分交给同一对话里的另一个 Bot。这是它工作中的一个步骤，并不是因为它的文字里写了 @。它可以等对方回复后接着做，也可以让对方直接在对话里回答。'),
        t('Both Bots have to agree. The Bot that is asked publishes whom it takes requests from: no Bot (the default), any Bot of the team, or only the Bots its maintainer lists. The Bot that asks publishes the Bots it may ask, with a daily limit. This is set only on the publishing Mac, as described under Personal and shared Bots. Everyone else reads it, without changing it, in the Bot directory and in a Bot’s details as “Accepts delegation from” and “May delegate to”.', '双方 Bot 都必须同意。被请求的 Bot 发布时决定接受谁的请求：不接受（默认）、团队中的任何 Bot，或只接受维护者列出的 Bot。发起请求的 Bot 发布时列出它可以请求的 Bot，并设置每日上限。这些只能在发布它们的 Mac 上设置，做法见「个人与共享 Bot」。其他成员只能在 Bot 目录和 Bot 详情里查看，对应「接受谁的委托」和「可委托给」，不能修改。'),
        t('Your own rights apply. The other Bot works for you, the person who sent the message: you must be allowed to use it, exactly as if you had written to it yourself, and it uses only what has been shared with it, never what the first Bot may use.', '你自己的权限同样适用。对方 Bot 是在为发出消息的你工作：你必须有权使用它，和你直接给它发消息时一样；它只能使用共享给它的内容，不会用到第一个 Bot 能用的内容。'),
      ], bullets: [
        t('How far it goes: at most two hops from your message (you → Planner → Travel → Chef, and Chef cannot ask anyone), and never a Bot that is already on the chain.', '最多传两层：从你的消息算起最多两跳（你 → Planner → Travel → Chef，Chef 不能再请求别人），也不会再请求链上已有的 Bot。'),
        t('Waiting: the first Bot’s task card says “Waiting for Travel” and nobody has to answer anything. The other Bot’s task card shows the chain, “Delegated: Planner → Travel”. The first Bot waits up to ten minutes. After that it goes on without the answer and says so, and the other Bot’s reply is still posted in the chat when it comes.', '等待回复：第一个 Bot 的任务卡显示「等待 Travel 回复」，不需要任何人回答。对方 Bot 的任务卡显示链条「委托：Planner → Travel」。第一个 Bot 最多等十分钟；之后它会在没有对方回复的情况下继续并如实说明，对方回复好后仍会发到对话里。'),
        t('Replying directly: when the first Bot does not need the answer, it only sends the request and does not wait. The other Bot posts its reply in the chat itself.', '直接回复：第一个 Bot 不需要对方的答案时，只发出请求，不会等待，由对方 Bot 自己把回复发到对话里。'),
        t('If the other Bot’s Desktop is off, its request is kept for up to a day and its task card says that Bot “is offline and will reply when it’s back online”. The first Bot still stops waiting after ten minutes.', '对方 Bot 所在的 Desktop 离线时，请求最多保留一天，它的任务卡会显示该 Bot「已离线，上线后会回复」。第一个 Bot 仍然最多只等十分钟。'),
        t('Cancel: you, the maintainer of the Bot that was asked and the maintainer of the Bot that asked can cancel the other Bot’s task from its task card. Cancelling also stops what was started under it, and a Bot that was waiting for it goes on, told that the request was cancelled. Cancelling the first Bot’s waiting task cancels its request to the other Bot as well.', '取消：你、被请求 Bot 的维护者，以及发起请求的 Bot 的维护者，都可以在对方 Bot 的任务卡上取消它。取消会同时停止由它引出的其他任务，正在等它的 Bot 会得知请求已被取消，然后继续。取消第一个 Bot 那张等待中的任务卡，也会取消它对另一个 Bot 的请求。'),
        t('The auto-reply log of a Bot marks a request that came from another Bot with “Delegated by Planner”.', 'Bot 的自主回复记录里，来自另一个 Bot 的请求会标注「由 Planner 委托」。'),
      ], links: [{ label: t('Publish Bots that may ask each other', '发布可以互相请求的 Bot'), href: '/docs/bots#delegation' }] },
      { id: 'share-bot', title: t('View Bots shared with your team', '查看团队中的共享 Bot'), paragraphs: [
        t('On Desktop or Web, open the team’s details, choose Bots and select a Bot. Its details show its availability, maintainer, shared resources and limits. If you have access and the host is available, choose Message Bot to start a chat.', '在桌面端或 Web 端打开团队详情，进入「Bot」并选择一个 Bot。详情会显示可用状态、维护者、共享资源和额度。你有使用权限且宿主可用时，可以选择「与 Bot 对话」开始对话。'),
      ], links: [{ label: t('Other ways to share a Bot', '其他 Bot 共享方式'), href: '/docs/bots#audience' }] },
    ],
  },
  {
    id: 'bots', group: 'product', sourceUrl,
    title: t('Personal and shared Bots', '个人与共享 Bot'),
    description: t('Create a persistent assistant, choose who can use it and check a missing reply.', '创建持久助手，选择谁能使用，排查 Bot 没回复的原因。'),
    sources: [
      { repo: 'lingxi-app', path: 'apps/electron/src/renderer/bridge/botCreation.ts' },
      { repo: 'lingxi-app', path: 'packages/teams/FriendBotsPanel.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/HostedServices.tsx' },
      { repo: 'lingxi-app', path: 'apps/electron/src/main/bots/marketHost.ts' },
    ],
    sections: [
      { id: 'create', title: t('Create a personal Bot', '创建个人 Bot'), paragraphs: [
        t('In Chat or Code enter /create-bot followed by what the assistant should do. Review its proposed name, description and role. On Mac choose Review & create, check the model and permissions and confirm Create Bot. On clients without that card, copy the draft into the manual form in Desktop → Bots → New Bot.', '在 Chat 或 Code 输入 /create-bot，再描述助手要做的事。核对草案里的名字、简介和角色。Mac 上打开审核创建卡片，检查模型与权限，再确认创建。当前客户端没有卡片时，可将草案复制到桌面版「Bot → 新建 Bot」的手动表单。'),
      ] },
      { id: 'audience', title: t('Choose who uses the Bot', '选择 Bot 的使用对象'), bullets: [
        t('Your own second device: enable remote access for the personal Bot on the Mac and open it from a paired device.', '自己的另一台设备：在 Mac 上为个人 Bot 开启远程访问，从已配对设备打开。'),
        t('To share with one friend, use Shared Bots in the friend chat on Desktop. The Bot runs on the maintainer’s Mac.', '要与一位好友分享，请在桌面端的好友对话中使用「共享 Bot」。Bot 运行在维护者的 Mac 上。'),
        t('For people using a hosted service, set its audience in Bot services. For someone who wants their own copy and model, share the Bot Market listing.', '希望别人使用你托管的服务，可以在 Bot 服务里选受众。希望对方安装副本、使用自己的模型，可以分享 Bot 市场条目。'),
      ], links: [{ label: t('View shared team Bots', '查看团队共享 Bot'), href: '/docs/teams#share-bot' }, { label: t('Open Bot services', '打开 Bot 服务'), href: '/services' }, { label: t('Check access and limits', '查看服务访问条件与额度'), href: '/docs/using-web#services' }] },
      { id: 'delegation', title: t('Let Bots ask each other', '让 Bot 互相请求帮忙'), paragraphs: [
        t('A Bot can ask another Bot on the same team when both published configurations allow it. Select the Bot in the team’s Bots settings to see which Bots it can ask and which Bots it takes requests from.', '同一团队里的两个 Bot 在各自已发布的配置中都允许时，就可以互相请求。在团队的 Bot 设置中选择一个 Bot，查看它可以请求哪些 Bot，以及它接受哪些 Bot 的请求。'),
      ], links: [{ label: t('Let a Bot ask another Bot for help', '让 Bot 请另一个 Bot 帮忙'), href: '/docs/teams#bot-delegation' }, { label: t('View shared team Bots', '查看团队共享 Bot'), href: '/docs/teams#share-bot' }] },
      { id: 'no-reply', title: t('When a Bot does not reply', 'Bot 不回消息时'), paragraphs: [
        t('Check the conversation first. In a team, check the published Bot’s availability, your access, remaining quota and any waiting task card. For an unaddressed group message, check this Bot’s auto-reply publication option and then the conversation switch. Even with both enabled it may choose silence. For a personal Bot opened remotely, check the Mac and the Bot’s remote access.', '先确认是哪种对话。团队里先看 Bot 的发布状态、宿主是否在线、自己的权限和剩余额度，再看任务卡是否在等人回答。若发的是未点名的群消息，先查这个 Bot 的自主回复发布选项，再查本对话的开关。两者都开启时它仍可能选择沉默。远程打开个人 Bot 时则检查 Mac 和该 Bot 的远程访问开关。'),
        t('In a group or channel a reply can also be late for these reasons. If the Bot’s Mac is offline, the message still posts and the task card says the Bot will reply when it is back online; after a day it expires. A message that @mentions only people reaches no Bot unless the chat’s “Let Bots also judge messages that @mention only people” is on, and an edit never asks a Bot, so send a new message.', '在群聊或频道里，回复也可能因为下面的原因来得晚。Bot 的 Mac 离线时，消息照常发出，任务卡会写明它上线后会回复，超过一天则过期。只 @ 了成员的消息不会找到 Bot，除非本对话开启了「让 Bot 也判断只 @ 了成员的消息」；编辑消息也不会让 Bot 回复，请另发一条消息。'),
        t('A task card that says “Waiting for Travel” means the Bot asked another Bot and goes on when that Bot answers, or after ten minutes. To see whether the other Bot is working or its Mac is off, look at that Bot’s own task card.', '任务卡上显示「等待 Travel 回复」，表示这个 Bot 请求了另一个 Bot，会在对方回复后继续，最多等十分钟。想知道对方是在处理还是它的 Mac 已关机，请看对方 Bot 自己的任务卡。'),
      ], links: [{ label: t('Auto-reply settings', '自主回复设置'), href: '/docs/teams#auto-reply' }, { label: t('Which messages ask a Bot', '哪些消息会让 Bot 回复'), href: '/docs/teams#bot-mentions' }, { label: t('Let a Bot ask another Bot for help', '让 Bot 请另一个 Bot 帮忙'), href: '/docs/teams#bot-delegation' }, { label: t('Remote connection checks', '检查远控连接'), href: '/docs/remote-control#direct' }] },
    ],
  },
  {
    id: 'friends', group: 'product', sourceUrl,
    title: t('Friends', '好友'),
    description: t('Add a friend, chat one-to-one, share a Bot with a friend or invite a friend to a team.', '添加好友，一对一聊天，把 Bot 分享给好友，或邀请好友加入团队。'),
    sources: [
      { repo: 'lingxi-app', path: 'packages/teams/AddFriendView.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/FriendsSidebar.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/MyFriendCard.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/friend-dialogs.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/FriendsMain.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/FriendProfileSettings.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/FriendBotsPanel.tsx' },
      { repo: 'lingxi-app', path: 'apps/firebase/src/friends.mjs' },
    ],
    sections: [
      { id: 'add-friend', title: t('Add a friend', '添加好友'), steps: [
        t('Choose Add friend and search by @username, full email address or friend link. You can also select Add friend for a member under Team details → Members.', '点「添加好友」，通过 @用户名、完整邮箱或好友链接查找。添加同一团队的成员时，也可以在「团队详情 → 成员」中对该成员选择「添加好友」。'),
        t('Check the profile, add an optional note and send the request. Once accepted, select the friend to start a private chat.', '核对对方资料，可附上留言再发送请求。对方接受后，选择该好友即可开始私聊。'),
        t('If a search comes up empty, try the full username. Under Friends → Profile settings, choose whether others can find you by username, part of a username or email.', '搜索没有结果时，试试完整用户名。打开「好友 → 个人资料设置」，可选择是否允许别人通过用户名、部分用户名或邮箱找到你。'),
      ], links: [
        { label: t('Add a friend', '添加好友'), href: '/friends/add' },
        { label: t('Open Friends', '打开好友'), href: '/friends' },
      ] },
      { id: 'friend-link', title: t('Share or reset a friend link', '分享或重置好友链接'), paragraphs: [
        t('In Friends, select Me and find My friend link. If the link is off, create one. Share it or its QR code with the intended person. Anyone who opens the link and confirms becomes your friend immediately, without a second approval from you.', '打开「好友 → 我」，找到「我的好友链接」。若链接已关闭，先创建链接。把链接或二维码发给指定的人。拿到链接的人确认添加后会立即成为你的好友，无需你再次批准。'),
        t('Reset link invalidates the previous link. Turn off link stops new additions through the link. If a link has expired, ask the sender for a new one.', '「重置链接」会让旧链接立即失效。「关闭链接」会停止通过链接添加好友。收到失效的链接时，请对方重新分享。'),
      ] },
      { id: 'requests', title: t('Answer friend requests', '处理好友请求'), paragraphs: [
        t('Friend requests → Received lists requests to Accept or Decline; Sent lets you Cancel request. If the other person already asked you, sending your own request accepts theirs. You can have 50 outgoing requests and 500 friends.', '在「好友请求 → 收到的」里接受或拒绝；在「发出的」里可以取消请求。对方已经向你发出请求时，你再发送请求会直接成为好友。最多可同时有 50 个待处理的发出请求，好友上限为 500 人。'),
      ] },
      { id: 'block', title: t('Remove or block someone', '删除或拉黑好友'), paragraphs: [
        t('In the friend’s menu choose Remove friend or Block. Both end the friendship and delete the chat for both people. A blocked person cannot find you or send requests until you unblock them in Blocked people. Unblocking does not restore the friendship.', '在好友菜单里选择「删除好友」或「拉黑」。两者都会结束好友关系，并为双方删除聊天。被拉黑的人在你从「已拉黑」中解除之前无法找到你或发送请求。解除拉黑不会恢复好友关系。'),
      ] },
      { id: 'friend-bots', title: t('Share a Bot with a friend', '把 Bot 分享给好友'), paragraphs: [
        t('Open the friend chat → Shared Bots. To share one of your Bots, use LingXi Desktop on the Mac that runs it, choose Share a Bot with the friend, review and confirm. The friend gets one Bot DM per Bot. The Bot runs on its maintainer’s Desktop and the maintainer can read every conversation with it. Stop sharing blocks new requests and keeps history.', '打开好友对话的「共享 Bot」。要分享自己的 Bot，在运行它的 Mac 上用灵犀桌面端选择「与好友分享 Bot」，复核后确认。好友对每个 Bot 有一个 Bot 私聊。Bot 运行在维护者的桌面端，维护者能看到与它的所有对话。「停止共享」会阻止新请求，保留历史记录。'),
      ], links: [{ label: t('Other ways to share a Bot', '其他 Bot 共享方式'), href: '/docs/bots#audience' }] },
      { id: 'team-offer', title: t('Invite a friend to a team', '邀请好友加入团队'), paragraphs: [
        t('A team owner or admin opens the team details → Invite friends, picks a current friend and chooses Invite. The friend sees the team name and your name under Team invitations in Friends and can Join or Dismiss. Nothing else is shared until they join, always as a member. The invitation expires after 7 days.', '团队所有者或管理员在团队详情里选择「邀请好友」，选中一位当前好友并发送邀请。好友会在「好友」的「团队邀请」中看到团队名称和你的名字，可以加入或忽略。加入前不会共享其他内容，加入后身份为成员。邀请 7 天后过期。'),
      ], links: [{ label: t('Team invite links', '团队邀请链接'), href: '/docs/teams#invite' }] },
    ],
  },
  {
    id: 'datasets', group: 'product', sourceUrl,
    title: t('Datasets', '数据集'),
    description: t('Create a Dataset, share it into a conversation with fixed, latest or editable access, connect a data source and bind data to apps, pages, Bots and tasks.', '创建数据集，以固定版本、最新数据或共同编辑的方式分享到会话，连接数据源，并把数据绑定到应用、页面、Bot 和任务。'),
    sources: [
      { repo: 'lingxi-app', path: 'packages/teams/DatasetsWorkspace.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/dataset-workspace-model.ts' },
      { repo: 'lingxi-app', path: 'packages/teams/DatasetActivity.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/DatasetConversation.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/DatasetPage.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/BotDatasetTaskSettings.tsx' },
      { repo: 'lingxi-app', path: 'apps/electron/src/renderer/components/LocalAppDatasets.tsx' },
      { repo: 'lingxi-app', path: 'apps/electron/src/renderer/components/LocalAppDataSettings.tsx' },
    ],
    sections: [
      { id: 'personal-data', title: t('Create a Dataset and add records', '创建数据集并添加记录'), steps: [
        t('On Desktop open Datasets in the Apps rail, or choose Datasets in the Chat top bar. Your datasets are listed under LingXi Cloud. Choose New dataset and enter a Name.', '在桌面端从「应用」侧栏打开「数据集」，或点 Chat 顶栏的「数据集」。你的数据集列在「LingXi Cloud」下。选择「新建数据集」并填写名称。'),
        t('Create from Fields: add up to 64 fields, each with a name, a Type and Required. Or create from a CSV file: the first line holds the field names, the types are guessed from the rows and can be changed before you choose Create dataset, which then imports up to 5,000 rows at a time. If the import stops, retry to finish it.', '选择「字段」创建：最多添加 64 个字段，每个字段有名称、类型和「必填」。也可以选择「CSV 文件」：第一行是字段名，类型会根据各行推断，创建前可以修改；点「创建数据集」后一次最多导入 5,000 行。导入中断时重试即可继续。'),
        t('Use the schema from the latest reply: when the latest assistant reply in Chat contains one JSON Schema block, opening Datasets from the Chat top bar offers this choice in New dataset and fills in the fields. Properties that are not simple text, number, yes-or-no or date fields are kept as Custom fields.', '使用最近回复中的 Schema：当 Chat 中最近一条助手回复含有一个 JSON Schema 代码块时，从 Chat 顶栏打开「数据集」，「新建数据集」会提供这个选项并自动填好字段。不是简单文本、数字、是否或日期的属性会保留为「自定义」字段。'),
        t('Open the Records tab to Add record or to edit a row; saving sends only the fields you changed. In Web Chat turn on Dataset beside the composer, or attach one of My datasets; the assistant looks up and reads your data at once, and each dataset it creates or record it writes waits for your approval.', '在「记录」标签中可以「添加记录」，也可以编辑某一行；保存时只提交你改过的字段。在 Web Chat 中，打开输入框旁的「数据集」开关，或附加「我的数据集」中的一项；助手查找和读取你的数据会直接进行，创建数据集和写入记录都要等你批准。'),
      ] },
      { id: 'dataset-workspace', title: t('Work with a Dataset', '使用数据集'), bullets: [
        t('Records: browse records page by page, add, edit or Archive them. An archived record leaves the list and keeps its history.', '记录：分页浏览记录，添加、编辑或「归档」。归档的记录不再出现在列表中，历史会保留。'),
        t('Structure: rename fields, add fields and change which are Required, then Apply. A change that only widens the structure is applied as a new structure version. A change that rewrites stored records, such as removing a field, first needs Check records, then Update structure; if any record does not fit, nothing is changed, and an unfinished update can be continued or dismissed.', '结构：修改字段、新增字段、调整「必填」后点「应用」。只放宽结构的修改会作为新的结构版本直接生效。会改写已存记录的修改（例如删除字段）要先「检查记录」，再「更新结构」；只要有记录不符合，就不会改动任何内容，未完成的更新可以继续或忽略。'),
        t('Activity: Show activity lists record changes from the last 30 days, newest first. Older changes expire.', '动态：「显示动态」列出最近 30 天的记录变更，最新的在前。更早的变更会过期。'),
        t('Share: pick a Team and a conversation, then Share data as below.', '分享：选择团队和会话，按下文的方式分享数据。'),
        t('Pages: publish an interactive page that shows this Dataset to a conversation the Dataset was shared to.', '页面：把展示这份数据集的交互页面发布到已分享过该数据集的会话。'),
        t('Delete removes the Dataset and its records from your account and from every conversation it was shared in.', '「删除」会把数据集及其记录从你的账号和所有分享过的会话中移除。'),
      ] },
      { id: 'share-data', title: t('Share data into a conversation', '把数据分享到会话'), steps: [
        t('In the team conversation choose Add data and pick a Data location: My datasets, Team datasets or Shared in this conversation. Or open the Dataset’s Share tab and choose the Team and conversation.', '在团队会话中点「添加数据」，选择数据位置：我的数据集、团队数据集或本会话中已共享的数据；也可以在数据集的「分享」标签里选择团队和会话。'),
        t('Choose Access: Use fixed version shares one immutable snapshot, See latest shares read-only current records, and Edit together lets the audience read and write. Narrow Visible fields and optional Partitions.', '选择访问方式：「使用固定版本」分享一份不可变快照，「查看最新」分享只读的当前记录，「共同编辑」允许对方读写。可以限制可见字段和分区。'),
        t('Check Share with … and choose Share data.', '确认「分享给 …」的受众后点「分享数据」。'),
      ], note: t('Revoking access or leaving the team affects later reads only. What people already saw or exported stays with them. A record card shared before Datasets moved to the new service is now a pinned share of that one record: it opens exactly that record, not the whole Dataset.', '撤销权限或退出团队只影响之后的读取。对方已经看到或导出的内容由对方持有。数据集升级之前分享的记录卡片现在是固定的单条记录分享：打开后看到的正是那一条记录，而不是整个数据集。') },
      { id: 'conversation-data', title: t('Open shared data in a conversation', '在会话中打开共享的数据'), paragraphs: [
        t('A shared Dataset appears in the conversation as a card. Choose Open latest data or Open fixed data, move between Next page and Previous page, Refresh, and Show activity to read its recent changes. With Edit together, Edit record changes the editable fields and Save record stores them; if a save reports that the record changed, load the latest revision and save again.', '共享的数据集会以卡片形式出现在会话里。选择「打开最新数据」或「打开固定数据」，用「下一页」「上一页」翻页，「刷新」重新读取，「显示动态」查看最近变更。在「共同编辑」下，「编辑记录」可修改可编辑字段，「保存记录」提交；保存时提示记录已变化，请先加载最新版本再保存。'),
      ] },
      { id: 'data-providers', title: t('Connect a database or folder', '连接数据库或文件夹'), paragraphs: [
        t('Open Datasets → Add provider (on Web and on Desktop). On Desktop first choose where the credential is kept: Only this Mac, or LingXi Cloud (works when your Mac is off); Web offers LingXi Cloud only. Then choose the Type, a Name and the connection fields, and Save. Only this Mac covers PostgreSQL, MySQL, SQLite, MongoDB, Redis, Files and Object storage; the passwords and keys are kept in Keychain on this Mac, and reads work while this Mac is on. On the provider’s page use Test connection, Edit or Remove. Expand the provider in the sidebar to see its tables; a table page shows its columns and a Records preview with Filter and Sort by.', '在「添加数据源」里（网页和桌面端都有）添加数据源。在桌面端，先选择凭据保存在哪里：「仅这台 Mac」，或「LingXi 云（Mac 关机时也能用）」；网页端只有「LingXi 云」。然后选择类型、填写名称和连接信息，再保存。「仅这台 Mac」支持 PostgreSQL、MySQL、SQLite、MongoDB、Redis、文件和对象存储；密码和密钥保存在这台 Mac 的钥匙串里，这台 Mac 开机时才能读取。在数据源页面可以「测试连接」、编辑或移除。在侧栏展开数据源即可看到它的表；表页面显示列和「记录预览」，可以筛选和排序。'),
        t('LingXi Cloud runs PostgreSQL, MySQL, MongoDB, Redis and Object storage for you. Object storage is any S3-compatible service, such as S3, R2, Google Cloud Storage with HMAC keys, OSS or COS, and its CSV, JSON, JSONL and Excel files are tables. It connects from the internet over TLS, which is always on, and only to public addresses, so the database must accept connections from any IP address; private, local and cloud-metadata addresses are refused. The credential is sent once and stored encrypted: afterwards the provider’s page shows only where it connects (the host and user, or the bucket) and Credential set, never the credential. Use Replace credential for a new password or key, Change connection to edit the connection and keep the credential, Test connection, Turn off or Turn on, and Remove.', '「LingXi 云」替你运行 PostgreSQL、MySQL、MongoDB、Redis 和对象存储。对象存储可以是任何兼容 S3 的服务，例如 S3、R2、使用 HMAC 密钥的 Google Cloud Storage、OSS 或 COS，其中的 CSV、JSON、JSONL 和 Excel 文件就是表。它从互联网通过始终启用的 TLS 连接，并且只连接公网地址，所以数据库必须允许任意 IP 地址连接；内网、本机和云元数据地址会被拒绝。凭据只发送一次并加密保存：之后数据源页面只显示它连到哪里（主机和用户，或存储桶）以及「凭据已设置」，不会显示凭据本身。用「更换凭据」设置新的密码或密钥，用「更改连接」修改连接并保留凭据，另有「测试连接」「停用」「启用」和「移除」。'),
        t('On a table page choose New live dataset, pick Columns to show, Key columns and an optional partition column, then Create live dataset. Rows stay in the database. A dataset of a provider on a Mac is read through the owner’s Mac, which must be awake with LingXi open, and members on Web and phones see Open on LingXi Desktop. A dataset of a LingXi Cloud provider is read by LingXi Cloud itself, so the owner and the members read it on Web, Desktop and phones even when the owner’s Mac is off; a table of a LingXi Cloud provider shows its columns, and its records appear once it is a live dataset. A live dataset is shared for reading only, and a share ends the next time it is read after it is revoked.', '在表页面点「新建实时数据集」，选择「要显示的列」「主键列」和可选的分区列，然后「创建实时数据集」。数据仍留在数据库里。连接在 Mac 上的数据源，其数据集通过所有者的 Mac 读取，这台 Mac 需要开机并打开灵犀，网页和手机上会提示「在灵犀 Desktop 上打开」。「LingXi 云」数据源的数据集由 LingXi 云直接读取，所以所有者和成员在网页、桌面端和手机上都能读取，即使所有者的 Mac 已关机；「LingXi 云」数据源的表页面显示列，创建实时数据集之后才显示记录。实时数据集只能以只读方式分享，撤销分享后，下一次读取就会被拒绝。'),
        t('To publish a report, the owner opens the live dataset’s Report tab, chooses Group by, the partition column, the metric and the conversation, then Publish report. For a provider on a Mac, do it on the Mac that holds the data source: that Mac computes and signs the aggregate, and raw rows and connection details never leave it. For a LingXi Cloud provider, do it on Web or Desktop: LingXi Cloud computes the aggregate itself, and neither rows nor the credential are in the report.', '发布报表时，所有者打开实时数据集的「报表」标签，选择分组列、分区列、指标和会话，然后「发布报表」。连接在 Mac 上的数据源，要在持有该数据源的 Mac 上操作：这台 Mac 计算并签名汇总结果，原始行和连接信息都不会离开它。「LingXi 云」数据源则在网页或桌面端操作：由 LingXi 云自己计算汇总结果，报表里没有原始行，也没有凭据。'),
      ] },
      { id: 'agent-data', title: t('Let the Agent query and update your data', '让 Agent 查询和修改你的数据'), bullets: [
        t('In a Desktop session, and in its scheduled tasks, the Agent sees your data sources, their tables and columns, and your datasets, and runs structured queries on them: filters, sorting, grouping with totals, and pages of up to 50 rows. It reads with your access and needs no approval, also in Plan mode.', '在桌面端会话及其定时任务中，Agent 能看到你的数据源、其中的表和列以及你的数据集，并对它们做结构化查询：筛选、排序、分组汇总，每页最多 50 行。它以你的权限读取，不需要批准，计划模式下也可以。'),
        t('The Agent can save a record of a LingXi Cloud dataset, replacing it or changing some fields. Each write asks for your approval, unless you allowed writes to that dataset in the permission prompt.', 'Agent 可以保存 LingXi 云数据集中的一条记录，整条替换或只改部分字段。每次写入都会请求你的批准，除非你在权限提示中允许了对该数据集的写入。'),
        t('In Web Chat with Dataset turned on, the assistant has the same tools for data in LingXi Cloud; data sources and live datasets on a Mac are not available there.', '在打开了「数据集」的 Web Chat 中，助手对 LingXi 云中的数据有同样的工具；连接在 Mac 上的数据源和实时数据集在这里不可用。'),
        t('A Team Bot only reads the reports shared into its conversation and, when the share allows it, opens a review case for one group of a report. Local App Agents do not get these tools.', '团队 Bot 只能读取分享到其会话的报表，在分享允许时还可以为报表的某一组发起复核。Local App 的 Agent 没有这些工具。'),
        t('Every query and write an Agent makes appears in the dataset’s Activity as Agent activity, visible to you for 90 days.', 'Agent 的每次查询和写入都会出现在数据集「动态」的「Agent 动态」中，你可以查看 90 天内的记录。'),
      ] },
      { id: 'bindings', title: t('Use a Dataset in apps, pages, Bots and tasks', '在应用、页面、Bot 和任务中使用数据集'), bullets: [
        t('Local App: the app declares a data binding. On Desktop open Apps → the app’s details panel → Data bindings and enter the Dataset ID, the share grant and, for read access, an optional fixed snapshot.', 'Local App：应用声明数据绑定。在桌面端打开「应用」→ 该应用的详情面板 →「数据绑定」，填写数据集 ID、共享授权；只读绑定还可以指定固定快照。'),
        t('Interactive page: from a visualization choose Publish interactive page, pick the conversation and its Dataset share, then review the code, assets and permitted actions before publishing.', '交互页面：在可视化中选择「发布交互页面」，选好会话和其中的数据分享，复核代码、资源和允许的操作后发布。'),
        t('Shared Bot: the maintainer opens Bot Dataset permission in the conversation, enters the Dataset ID and task plan and chooses Review plan. It applies to the current published Bot in that conversation and can be revoked there.', '共享 Bot：维护者在会话中打开「Bot 数据集权限」，填写数据集 ID 和任务计划后复核。权限只适用于该会话中当前发布的 Bot，并可在同一处撤销。'),
        t('Scheduled task: open the task in Scheduled, choose Bind Dataset, enter the Dataset ID and task plan and review it.', '定时任务：在「定时任务」中打开任务，选择「绑定数据集」，填写数据集 ID 和任务计划并复核。'),
      ] },
    ],
  },
  {
    id: 'local-apps', group: 'product', sourceUrl,
    title: t('Publish and share Local Apps', '发布和共享 Local App'),
    description: t('Release to your Apps library, share an installable copy or use your running desktop app from a paired device.', '发布到应用库，让别人安装副本，或从自己的已配对设备使用桌面上的同一份应用。'),
    sources: [
      { repo: 'harness-runtime', path: 'crates/local-app/assets/skill/SKILL.md' },
      { repo: 'harness-runtime', path: 'crates/skill/src/builtin/lingxi-api/references/local-app.md' },
      { repo: 'lingxi-app', path: 'apps/electron/src/renderer/components/LocalApps.tsx' },
      { repo: 'lingxi-app', path: 'apps/electron/src/renderer/components/LocalAppPublish.tsx' },
      { repo: 'lingxi-app', path: 'apps/electron/src/main/local-apps/remoteGateway.ts' },
      { repo: 'lingxi-app', path: 'apps/ios/native/Sources/Apps/AppsPages.swift' },
      { repo: 'lingxi-app', path: 'apps/android/native/app/src/main/java/com/lingxi/code/apps/UnifiedAppsPages.kt' },
      { repo: 'lingxi-app', path: 'packages/teams/attachments.ts' },
      { repo: 'lingxi-app', path: 'docs/LOCAL_APP_REMOTE_ACCESS.md' },
    ],
    sections: [
      { id: 'publish-local', title: t('Publish a local release', '发布到本机应用库'), steps: [
        t('In Code mode open the source project on the host you want to use. Ask LingXi to build or update the Local App and publish it into Apps. The local-app skill guides the release through the available LocalApp tool.', '在要运行应用的设备上进入 Code 模式，打开源项目，请灵犀制作或更新 Local App 并发布到「应用」。local-app 技能会按当前宿主提供的 LocalApp 工具完成发布。'),
        t('Open the released revision from Apps and check that it runs. For an update, open Modify on the existing app so the new release uses the same app ID. If the revision changed elsewhere, review the newer source before publishing.', '在「应用」中打开刚发布的版本，确认它能运行。更新时从原应用的「修改」进入，沿用同一应用 ID。如其他地方已发布新版本，先核对最新源码再发布。'),
      ] },
      { id: 'share-options', title: t('Choose how to share a Local App', '选择 Local App 的共享方式'), bullets: [
        t('For anyone to install a copy, make the market listing public and share its link.', '要让大家都能安装副本，在市场上架应用后分享详情页链接。'),
        t('To give the source to one person, share a source ZIP. The Export source ZIP entry is available only on iOS and Android.', '只想把源码给指定的人，可以私下发送源码 ZIP。「导出源码 ZIP」入口仅在 iOS 和 Android 提供。'),
        t('To use an app running on your own computer, open it from a paired device. You can continue working with records saved by its backend.', '要从自己的另一台设备继续使用电脑上的应用，通过已配对设备打开，就能继续使用应用后端保存的记录。'),
      ], links: [{ label: t('Publish a market listing', '上架应用并分享链接'), href: '/docs/local-apps#market' }, { label: t('Share a source ZIP privately', '单独分享源码 ZIP'), href: '/docs/local-apps#source-zip' }, { label: t('Open the running app', '访问正在运行的应用'), href: '/docs/local-apps#paired-devices' }] },
      { id: 'market', title: t('Publish to the market and send the listing', '发布到市场并发送链接'), steps: [
        t('Sign in on the device that holds the release and enter Code mode. On Desktop, choose Apps → the app’s ••• menu → Publish to market, fill in the listing and release notes, then choose Review source and publish. On iOS or Android, open the app’s details and choose Publish to market. Review the source files and confirm the upload.', '在保存这个版本的设备上登录并切到 Code 模式。桌面版从「应用 → 目标应用的 ••• → Publish to market」进入，填写条目与版本说明，点「Review source and publish」。iOS 和 Android 从「应用 → 应用详情 → 发布到市场」进入。核对要上传的源码文件后确认提交。'),
        t('A new listing starts hidden. Open the publication manager on the publishing device and check the release status. On Desktop this is Manage publications. After approval, choose Make public. Anyone can now open the listing.', '新条目默认隐藏。在发布设备上打开市场管理页查看版本状态。桌面版入口是「Manage publications」，iOS 是「管理市场发行与审核」，Android 是「管理市场发布」。审核通过后点「上架应用」。此时所有人都可以打开该条目。'),
        t('Open the public market detail page and send its link in the intended DM or group. The recipient reviews the release and installs a compatible copy with their own permissions and data.', '打开已上架应用的市场详情页，把链接发到目标私信或群聊。接收者查看版本并在兼容设备上安装，使用自己的权限和数据。'),
      ], links: [{ label: t('Send a team message', '发送团队消息'), href: '/docs/teams#send-message' }] },
      { id: 'source-zip', title: t('Give someone a source ZIP privately', '单独分享源码 ZIP'), steps: [
        t('The Export source ZIP entry is available only on iOS and Android. On the device that holds the release, open Apps → app details → Export source ZIP and save the file. The archive contains the release source. Runtime databases, browser data and permissions stay with the original installation.', '「导出源码 ZIP」入口仅在 iOS 和 Android 提供。在保存该版本的移动设备上进入「应用 → 应用详情 → 导出源码 ZIP」并保存文件。压缩包包含发布版本的源码。运行数据库、浏览器数据和授权保存在原设备上。'),
        t('Send the ZIP privately using a channel that accepts it, such as AirDrop or email. To share through a LingXi team DM, send a download link restricted to that person. Team messages cannot attach ZIP files.', '通过隔空投送或邮件等支持 ZIP 的方式单独发送。要在灵犀团队私信里分享，可以发送仅接收者可访问的下载链接。团队消息不支持直接附加 ZIP 文件。'),
        t('On iOS in Code mode, open Apps → + → Import source folder and select the ZIP. On Android in Code mode, choose Import source in Apps and select the ZIP. Open the imported app from its details.', '接收者在 iOS 的 Code 模式打开「应用 → + → 导入源码文件夹」并选择 ZIP。在 Android 的 Code 模式打开「应用 → 导入源码」，选择 ZIP。导入完成后，在应用详情打开本机副本。'),
      ] },
      { id: 'paired-devices', title: t('Open the same running app on your own device', '在自己的设备访问同一运行实例'), steps: [
        t('On Desktop configure the remote app gateway and enable Remote Control. In Apps → •••, turn on Allow access from paired devices for this app.', '先在桌面版配置远程应用网关并开启远控。在「应用」中打开目标应用的 •••，勾选允许已配对设备访问。'),
        t('With the same account, open Remote Control, pair with the computer and select the app under Apps. It uses the same backend and the records that backend saves. To stop access, turn off this app’s remote-access setting on Desktop.', '在自己的另一台设备用同一账号打开远控，完成配对，在所连电脑的「应用」里打开它。访问的是同一后端，可以继续使用后端保存的记录。要停止访问，在桌面版关闭该应用的远程访问。'),
        t('Each remote opening gets a new browser origin. Cookies, localStorage and IndexedDB are isolated for that opening. If an app saves a counter only in the browser, reopening it on the same phone shows the initial count.', '每次远程打开都会获得新的浏览器源。Cookie、localStorage 和 IndexedDB 都按这次打开隔离。如果应用只把计数存在浏览器里，在同一手机上重新打开也会看到初始值。'),
      ], links: [{ label: t('Pair a device', '配对设备'), href: '/docs/remote-control#same-account' }] },
    ],
  },
];
