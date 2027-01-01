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
      ] },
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
      ], links: [{ label: t('Open Friends', '打开好友'), href: '/friends' }] },
      { id: 'send-message', title: t('Send a message or attachment', '发送消息或附件'), paragraphs: [
        t('Open the intended DM, group or channel. Type a message or attach a file, wait for any uploads and choose Send. On Web and Desktop, Enter sends and Shift+Enter inserts a new line. For a reply to a particular message use Reply on that message.', '打开目标私信、群聊或频道，输入文字或添加文件，等附件上传完成后点发送。Web 和桌面端按 Enter 发送，Shift+Enter 换行。要回复某条消息，可在那条消息上选择「回复」。'),
        t('If a message is pending, reconnect and check the original entry. Web and Desktop retry temporary failures automatically. If the entry shows Retry, use that button. A delivered message and a completed Bot task have separate statuses.', '遇到待发送状态，重新连接后查看原消息。Web 和桌面端会自动重试临时失败的消息。原记录上出现「重试」按钮时再点。消息送达后，可在 Bot 任务卡里另行查看执行结果。'),
      ] },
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
      { id: 'channel-data', title: t('Request a shared table', '申请团队数据表'), paragraphs: [
        t('In an enabled channel, ask a participating Bot for a table. Only the team owner can approve it and choose the access level for that table. Sharing a Bot or granting it permission to reply does not grant access to records.', '在已启用的频道中，可以请参与会话的 Bot 建表。只有团队所有者可以逐表批准并选择权限。共享 Bot 或允许 Bot 回复不会同时授予记录访问权。'),
      ], links: [{ label: t('Review a team request', '审核团队建表请求'), href: '/docs/datasets#team-approval' }] },
      { id: 'bot-delegation', title: t('Let a Bot ask another Bot for help', '让 Bot 请另一个 Bot 帮忙'), paragraphs: [
        t('In a group or channel, a Bot that is working on your request can hand part of it to another Bot that takes part in the same chat. It does this as a step of its own work, not because its text contains an @. It either waits for the other Bot’s answer and goes on with it, or lets the other Bot answer in the chat itself.', '在群聊或频道里，正在处理你请求的 Bot 可以把其中一部分交给同一对话里的另一个 Bot。这是它工作中的一个步骤，并不是因为它的文字里写了 @。它可以等对方回复后接着做，也可以让对方直接在对话里回答。'),
        t('Both Bots have to agree. The Bot that is asked publishes whom it takes requests from: no Bot (the default), any Bot of the team, or only the Bots its maintainer lists. The Bot that asks publishes the Bots it may ask, with a daily limit. Maintainers set these choices on the device that hosts each Bot. On mobile, open the local Bot and choose Team sharing. Everyone else reads it, without changing it, in the Bot directory and in a Bot’s details as “Accepts delegation from” and “May delegate to”.', '双方 Bot 都必须同意。被请求的 Bot 发布时决定接受谁的请求：不接受（默认）、团队中的任何 Bot，或只接受维护者列出的 Bot。发起请求的 Bot 发布时列出它可以请求的 Bot，并设置每日上限。维护者在各自托管 Bot 的设备上设置这些权限。手机上可从本机 Bot 详情页进入「团队共享」。其他成员只能在 Bot 目录和 Bot 详情里查看，对应「接受谁的委托」和「可委托给」，不能修改。'),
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
        t('Open the team’s details, choose Bots and select a Bot. Its details show its availability, maintainer, shared resources and limits. If you have access and the host is available, choose Message Bot to start a chat.', '打开团队详情，进入「Bot」并选择一个 Bot。详情会显示可用状态、维护者、共享资源和额度。你有使用权限且宿主可用时，可以选择「与 Bot 对话」开始对话。'),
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
        t('On iPhone or Android, open Bots → This device → New Bot. Give it a name, describe its role, and add anything it should remember across conversations. Choose a model and permission mode, then save.', '在 iPhone 或 Android 上打开「Bots → 本机 → 新建 Bot」。填写名称和角色设定，把希望它在多次对话中记住的内容写入「长期记忆」。选好模型和权限模式后保存。'),
        t('You can also enter /create-bot in Chat or Code and describe the assistant you want. On Desktop or mobile, choose Review and create Bot on the proposal. Check its name, description and persona, then choose the model and permissions yourself. Saving the form creates the Bot.', '也可以在 Chat 或 Code 输入 /create-bot，再描述助手要做的事。在桌面或手机上打开草案的审核创建入口，核对名称、简介和角色设定，自己选择模型和权限。保存表单后才会创建 Bot。'),
        t('You can select which skills the Bot can invoke automatically. Leave the selection empty to disable automatic calls. You can still use slash commands yourself.', '可以勾选允许 Bot 自动调用的技能。选择「仅限所选技能」并清空勾选，可以停用自动调用。你仍能手动使用斜杠命令。'),
        t('On a saved Bot, open Private skills to import a complete folder from the local skill library or the file picker. Include SKILL.md at the root. Check the file list before confirming. The copy preserves nested resources and binary files, up to 512 files and 16 MiB. Canceling edits or removing the skill keeps its copy in bot-skills. Importing does not run scripts.', '先保存 Bot，再打开「私有技能」。可以从本机技能库或文件选择器导入完整目录。根目录需有 SKILL.md。确认前请检查文件列表。副本保留子目录和二进制资源，最多 512 个文件、共 16 MiB。取消编辑或移除技能后，副本仍保留在 bot-skills 下。导入时不会执行脚本。'),
        t('You can also write a prompt or import just one Markdown file. Save the Bot and run /private:name. To allow automatic use, select the private command in the skill list. Review access again after changing instructions or replacing the folder.', '也可以直接编写提示词或只导入一个 Markdown 文件。保存 Bot 后，用 /private:名称 调用。如需自动调用，请在技能列表中勾选对应的私有命令。编辑正文或更换目录后需重新授权。'),
        t('Open Bot voice to choose automatic read-aloud, text only or the app setting. You can preview a system voice, an installed offline model or a configured provider. Cloud speech sends spoken text to the provider and uses normal speed. Save the voice settings and then save the Bot. Other Bots keep their own settings.', '打开「Bot 语音」，选择自动朗读、仅文字或跟随设置。可试听系统音色、已安装的离线模型或已配置的云端语音。云端朗读会将文字发送给提供商，语速固定为 1 倍。先保存语音设置，再保存 Bot。其他 Bot 的设置不变。'),
        t('On mobile, open Authorized folders in a saved Bot. Add a read-only or writable folder with the system picker. This device remembers the grant for your account and this Bot. Choose Make read-only to stop writes, select the folder again with Add writable folder to upgrade, or choose Revoke access to disconnect it.', '在手机上打开已保存 Bot 的「授权工作区」，用系统选择器添加只读或读写目录。授权按本机账号和 Bot 保存。选「改为只读」即可停止写入。需要恢复写入时，用「添加读写目录」重新选择该目录。选「撤销授权」即可断开访问。'),
        t('Select a UTF-8 text file up to 64 KiB. Ask Bot sends its relative path and contents to the selected model. In a writable folder, preview the complete edit and confirm before writing to the original. If the file changes, reopen it and generate a new preview. Team members and other Bots do not receive the folder grant.', '选取不超过 64 KiB 的 UTF-8 文本文件。提问时会把相对路径和正文发送给当前 Bot 的模型。在读写目录中，可先预览修改后的全文，确认后再写回原文件。若原文发生变化，请重新打开并生成预览。其他 Bot 和团队成员不会获得目录权限。'),
        t('Give the folder a label to distinguish directories with the same name. The label is private to this Bot. Search by filename or relative path, then choose Follow up on this file to include earlier questions and answers with your next request. Up to eight exchanges fit within the context limit. Clear the history or close the file to start fresh.', '可以给同名目录设置别名，别名只在此 Bot 中显示。按文件名或相对路径搜索文件，选择「继续追问此文件」可在下一次提问时带上之前的问答。上下文容量允许时最多带上 8 轮。清空记录或退出文件即可重新开始。'),
        t('Open the main file and choose Add reference file to compare it with up to seven other UTF-8 text files in the same folder. Each file can be up to 64 KiB, with 128 KiB for all files together. The model receives the selected relative paths and their contents. Only the main file can be changed. If any file changes, reopen the main file and review the references again. Clear follow-up history before changing the selection.', '打开主文件后，点「添加参考文件」，可对照同一目录下最多 7 个其他 UTF-8 文本文件。每个文件最多 64 KiB，全部文件合计最多 128 KiB。模型会收到所选文件的相对路径和正文。只有主文件可以写回。任一文件发生变化时，请重新打开主文件并核对引用。如需更换参考文件，先清空追问记录。'),
        t('Open Resources and network in a personal Bot. In builds with Local Apps and dataset management, choose individual app versions and personal cloud datasets. An app update requires a new grant. Datasets start read-only. Enable writes or report review on an editable stored dataset, then confirm each action. Reviewing a report does not publish it. Remove old dataset grants before changing accounts.', '编辑个人 Bot 时，打开「资源与网络」。支持本地应用和数据集管理的版本可逐项选择应用版本和个人云端数据集。应用升级后需重新授权。数据集默认只读。可对允许编辑的存储型数据集开启写入或报告审阅，每次操作都需确认。审阅报告不会发布内容。更换账号前请移除旧账号的授权。'),
        t('The mobile network sandbox is on by default. Add an exact domain or a wildcard such as *.example.org. The wildcard excludes example.org itself. BotResources reads public HTTPS pages without following redirects. Shell, Git and general web tools are unavailable while the sandbox is on. Model connections, MCP servers and explicitly approved apps have their own network settings. Save the Bot and start a new chat to use the new policy.', '手机端默认开启网络沙箱。可以添加完整域名或 *.example.org 一类的通配域名，后者不包含 example.org 本身。BotResources 仅读取允许的公网 HTTPS 页面，不跟随重定向。沙箱开启时停用 Shell、Git 和通用网页工具。模型连接、MCP 服务和已授权应用使用各自的网络设置。保存 Bot 后请新建会话，使新策略生效。'),
        t('In Authorized folders, select a folder and choose Start a chat in this workspace. Review or change the draft before sending. This Code chat can list and read supported text files throughout that folder. The model receives the file names and content it reads. Check the original and proposed text before approving a write. If the file changes, read it again. Reopen the chat in Bot history to continue. Revoking or replacing the grant disconnects the folder from that chat.', '在「授权工作区」选择一个目录，点「在此工作区开始完整会话」。发送前可修改草稿。这个 Code 会话能列出目录内支持的文本文件并按需读取，模型会收到文件名和所读正文。写回前请核对原文和新内容。文件有变化时需重新读取。可从 Bot 历史继续该会话。撤销或替换授权后，原会话无法再访问该目录。'),
        t('In a local Bot chat, the Bot can suggest a folder or another Bot for a task. Choose Review in Bots on the card. You can decline, select an actual folder with the system picker or review a delegation before sending. A write request can be granted read-only access. Pending requests expire after 24 hours or an app restart. Declining blocks the same request for ten minutes.', '在本机 Bot 对话中，Bot 可以提出目录申请或建议委派任务。点击卡片上的「前往 Bot 审核」，可以拒绝、用系统选择器指定实际目录，或复核委派后再发送。读写申请也可以只授予读取权限。待审核申请在 24 小时后或应用重启后失效，拒绝后 10 分钟内不能重复提交同一申请。'),
        t('Open Auto-memory files on the Bot to review, edit or delete Markdown notes in its default project memory folder. If a note changed while open, reopen it before saving. Check the links in MEMORY.md after deleting a note. You can still edit long-term memory separately in the Bot editor.', '在 Bot 详情页打开「自动记忆文件」，查看、编辑或删除项目默认记忆目录中的 Markdown 笔记。如果笔记在编辑期间有更新，请重新打开后再保存。删除笔记后请检查 MEMORY.md 中的链接。手动填写的长期记忆仍可在 Bot 编辑页单独修改。'),
        t('Each Bot on this device has its own Code project. Open the Bot to start or resume a conversation. Choose Scheduled Tasks to review and edit this Bot’s tasks, or create a new one. Changes take effect when the engine starts again. Deleting the Bot removes its profile and saved instructions. The project, files and past conversations stay in Code. Check Scheduled Tasks separately for any tasks you want to stop.', '每个本机 Bot 都有自己的 Code 项目。打开 Bot 可以新建或继续对话。点「定时任务」查看并编辑此 Bot 的已有任务，或点「新建定时任务」。编辑后的配置在引擎下次启动时生效。删除 Bot 会移除它的配置、角色设定和手动填写的记忆，Code 中的项目、文件和历史对话仍会保留。如需停用已有任务，请在「定时任务」中单独处理。'),
        t('Local Bots stay on this device and use your configured model providers. To use a Bot hosted on a paired computer, switch to Bots → Remote Controllers.', '本机 Bot 保存在当前设备上，使用你配置的模型服务。要使用已配对电脑上的 Bot，请切换到「Bots → 远程控制器」。'),
      ] },
      { id: 'mobile-host', title: t('Host a team Bot on a phone', '用手机托管团队 Bot'), paragraphs: [
        t('Select a specific model in the local Bot editor. Open Team sharing, choose a team and write a separate role for the team. Review the name and description, select who may use the Bot, set daily limits and confirm model use. Your model account may incur charges.', '先在本机 Bot 的编辑页指定模型。进入「团队共享」，选择团队，单独填写团队角色。核对名称和简介，选择使用成员，设置每日限额并确认模型授权。使用你的模型账号处理请求可能产生费用。'),
        t('Stay signed in to handle team text requests. The team role cannot read your personal memory, conversations, workspace files, package skills or bound resources. After editing the local Bot, review and republish the team configuration. Pause or revoke sharing before deleting the Bot.', '保持登录即可处理团队文字请求。团队角色无法读取私人记忆、个人对话、项目文件、包内技能和绑定资料。修改本机 Bot 后，核对团队设置并重新发布。删除 Bot 前请先暂停或撤销共享。'),
        t('To answer without a direct request, enable automatic replies in Team sharing, set a daily UTC limit and publish. Enable the Bot in each team conversation too. Direct calls take priority over quiet hours, cooldown and keywords. Group replies must win the service selection. Friend sharing does not offer automatic replies.', '如需主动回复，请在「团队共享」中开启自主回复，设置 UTC 每日上限并发布。还需在相应的团队会话中开启此 Bot。点名优先于静默时段、冷却和关键词。群聊回复要经服务端选中。好友共享不提供这项设置。'),
        t('For rules only, leave the decision instructions blank and the Decision service unset. To score messages that did not match a rule, choose OpenAI Decisions or Jev · TypeSafe, save the key on this device and republish. The service receives the current message, conversation type and up to 1,000 UTF-16 units of instructions. Removing the key stops new calls immediately. If scoring fails, groups stay silent and direct messages can still receive a reply.', '只按规则处理时，请把判断说明留空，并保持独立判断服务未配置。要对未命中规则的消息评分，可选择 OpenAI Decisions 或 Jev · TypeSafe，在本机保存密钥后重新发布。判断服务接收当前消息、会话类型和最多 1,000 个 UTF-16 码元的判断说明。移除本机密钥后立即停止新的调用。评分失败时群聊保持静默，私聊仍可回复。'),
        t('Without a separate service, filling in the instructions uses the hosted model for scoring. By default, scores below 0.30 skip the reply and scores from 0.30 to below 0.75 count as uncertain. You can require review for uncertain replies or all replies, including direct requests.', '未配置独立服务时，填写判断说明会调用托管模型评分。默认概率低于 0.30 时跳过，达到 0.30 且低于 0.75 时视为不确定。可要求仅审核不确定的回复，或审核所有回复，包括直接提问。'),
        t('To attach speech to team replies, save a system or offline voice in Bot voice, enable Generate voice messages for team replies in Team sharing and publish. Follow settings covers supported voice turns. Read aloud also covers text. The host uses the final published text in channels and Bot DMs after any review. Replies with unsupported attachments stay text only. Unavailable voices, generation errors and audio over 60 seconds leave the text intact.', '要在团队回复中附加语音，请在「Bot 语音」中选择本机系统或离线音色并保存，在「团队共享」中开启「为团队回复生成语音」后发布。「跟随设置」只响应支持的语音输入，「自动朗读」也响应文字。托管设备只为频道和 Bot 私聊中正式发布的最终文本合成语音，审核时的修改也会生效。遇到不支持的附件、音色不可用、合成失败或音频超过 60 秒时，保留文字回复。'),
        t('To allow replies while you use other apps, enable Background hosting in Team sharing for this publication. It is off by default and needs fresh approval after republishing. It uses battery, data and your model account. Android and iOS decide when the app may run. If the device is locked or a reply is late, unlock it and open the app.', '如需切换应用后继续处理请求，在「团队共享」中为本次发布开启「后台托管」。默认关闭，重新发布后需再次授权。后台运行会消耗电量、流量和模型额度。Android 和 iOS 由系统安排运行时间。锁屏或回复延迟时，可解锁并打开应用继续处理。'),
        t('On iPhone you can turn off background hosting for this Bot across all teams from Team sharing, even when offline. If a publication request is interrupted, refresh that team to check its status before trying again.', '在 iPhone 的「团队共享」中，离线时也可以关闭此 Bot 在所有团队的后台托管。发布中断时，先刷新对应团队，确认状态再重试。'),
        t('In Team sharing or while sharing with a friend, open Shared references and skills. Supply each required package reference separately. Type the text or load a UTF-8 file and review its contents. Personal references and private skills are never filled in automatically.', '在「团队共享」或好友共享页面找到「共享资料与技能」。市场包有必需资料时，请为当前受众单独填写。可以直接输入，也可以从 UTF-8 文件填入并核对正文。个人绑定资料和私有技能不会自动填入。'),
        t('Add references to provide read-only context. Shared skills become instructions for the model. Replies may reveal either to the selected audience. Each item can be up to 16 KiB, with a maximum of 49 items and 64 KiB in total. The role and skill instructions together must fit in 64 KiB. Edit or remove a copy and republish to change access. Previously sent messages remain.', '点「添加资料」提供只读参考，或点「添加共享技能」提供模型指令。回复可能向所选成员透露这些内容。最多 49 项，每项最多 16 KiB，合计最多 64 KiB。角色与技能指令合计也需控制在 64 KiB 以内。修改或删除副本后重新发布即可更新授权，之前的消息仍会保留。'),
        t('To investigate a reply or a silence, open the team where this device published the Bot. Choose Auto-reply log in Team sharing. Refresh or load older decisions to check the outcome, reason and any score. Access ends if you lose the maintainer role.', '排查自动回复时，打开本机 Bot 的「团队共享」，选择本机发布过的团队。点「自主回复记录」，可以刷新或加载更早的记录，核对回复或静默的原因、结果和可用的评分。失去维护权限后将无法继续查看。'),
      ] },
      { id: 'mobile-market', title: t('Publish and install Bots', '发布和安装市场 Bot'), paragraphs: [
        t('In Publish to Bot Market, review the name, summary, public persona, version and license. You can export the reviewed package or sign in and submit it. New listings start private. Check the publication status and use Manage publications to set the audience. Deleting a local Bot leaves its listing in place.', '在「发布到 Bot 市场」中核对名称、简介、公开角色、版本和许可证。可以导出审核过的包，也可以登录后确认提交。新条目默认仅自己可见。查看发布状态，在「管理发布」里调整可见范围。删除本机 Bot 会保留市场条目。'),
        t('You can add plain-text skills, required resource IDs and example prompts. Enter one ID or prompt per line. Review each skill before publishing. The package lists resource IDs only. Each person who installs it chooses what data to provide.', '可以手动添加纯文本技能、必需的资源 ID 和示例提示词。资源 ID 和示例分别每行填写一项。发布前请逐一核对技能原文。包中只列出资源 ID，具体资料由安装者自行提供。'),
        t('When you change the name or summary of an existing listing, check the current and proposed values before confirming. Confirmed listing changes take effect immediately and remain if the version upload fails. If another device changed the listing, review its latest values first.', '修改已发布条目的名称或简介时，请先核对原值和新值。确认后条目信息立即更新，后续版本上传失败也会保留修改。如果其他设备已更新条目，请先核对最新内容。'),
        t('Open a Bot Market link and choose Install on this device. Check the license, role, skills, resource requirements and examples. The phone verifies the release and its files. Choose your own model and permissions, then save to install a local copy.', '打开 Bot 市场链接，选择「安装到本机」。手机会校验发布版本和包内文件。核对许可证、角色、技能、资源需求和示例，选择自己的模型和权限，保存后安装为本机副本。'),
        t('Review each included skill before allowing automatic use. No package skill is enabled automatically. You can invoke it yourself with /market: followed by the skill name. Examples are for you to try and never run on installation.', '包内技能默认不允许自动调用。核对技能正文后，可逐个勾选授权，也可以手动输入 /market: 加技能名来使用。安装时不会执行示例。'),
        t('A resource requirement names data you can provide. Enter read-only text in the Bot editor to let this local Bot and its scheduled tasks use it with your model provider. Leave it blank to withhold access, or clear it and save to revoke access at the next engine start. Prior messages are preserved. Each item accepts up to 16 KiB, with 64 KiB in total.', '资源需求列出 Bot 需要哪些资料。可在编辑页填写只读文本，供本机 Bot 和它的定时任务调用模型时使用。留空表示不授权，清空后保存可在引擎下次启动时撤销，已有消息会保留。每项最多 16 KiB，合计最多 64 KiB。'),
        t('To update an installed Bot, choose Check for updates on its details page. Review the skills, license and resource changes. If the roles differ, choose which one to keep. Confirm the permissions before applying the update. New and changed skills need approval for automatic use. Your project, chats, memory and model settings stay in place.', '在已安装 Bot 的详情页点「检查市场更新」。核对技能、许可证和资源变更，角色不同时选择保留本机角色或使用新版角色。确认权限后再更新。新增或改动过的技能需要重新授权才能自动调用。原项目、对话、记忆和模型设置都会保留。'),
      ] },
      { id: 'audience', title: t('Choose who uses the Bot', '选择 Bot 的使用对象'), bullets: [
        t('Your own second device: enable remote access for the personal Bot on the Mac and open it from a paired device.', '自己的另一台设备：在 Mac 上为个人 Bot 开启远程访问，从已配对设备打开。'),
        t('Open Shared Bots in a friend chat on mobile or Desktop. On your phone, choose a local Bot, enter a separate role, add up to three examples and confirm the daily limits. Your device handles the requests. Pause sharing to stop access. Removing the friendship ends the share.', '在手机或桌面端的好友对话中打开「共享的 Bot」。手机上选择本机 Bot，单独填写共享角色，按需添加最多三条例子，核对每日限额后确认。本机负责处理请求。可以随时暂停共享，解除好友关系后共享失效。'),
        t('For people using a hosted service, set its audience in Bot services. For someone who wants their own copy and model, share the Bot Market listing.', '希望别人使用你托管的服务，可以在 Bot 服务里选受众。希望对方安装副本、使用自己的模型，可以分享 Bot 市场条目。'),
      ], links: [{ label: t('View shared team Bots', '查看团队共享 Bot'), href: '/docs/teams#share-bot' }, { label: t('Open Bot services', '打开 Bot 服务'), href: '/services' }] },
      { id: 'delegation', title: t('Let Bots ask each other', '让 Bot 互相请求帮忙'), paragraphs: [
        t('On a phone, open a local Bot and choose Delegate to another Bot. Select a second local Bot and review the task and both models. The receiving Bot answers first and the requesting Bot summarizes the result. You can cancel either step. If the summary fails, retry just that step. Confirm each follow-up to include earlier questions and replies from this task. Summaries stay private.', '手机上打开本机 Bot，点「委派给其他 Bot」，选择接收方并核对任务和双方模型。接收方先回答，发起方再汇总结果，两步均可取消。如果汇总失败，可只重试汇总。继续追问时，先核对再确认，双方模型将收到本次任务此前的问题和接收方回复。发起方的汇总不会转发。'),
        t('In the receiving Bot editor, choose Accept requests from to allow specific local Bots. An empty selection declines all requests. On the requesting Bot, enter the task and choose Suggest a Bot to match names and descriptions locally. Review the suggested recipient before confirming.', '在接收方的编辑页中设置「允许接收谁的委派」。关闭「所有本机 Bot」并留空即可拒绝所有请求。在发起方输入任务后，可按名称和简介在本机推荐接收方，核对后再确认。'),
        t('Before confirming a new task, attach files, select a folder on the device or select individual files from the requesting workspace. Remove anything the receiving Bot should not see. Sending authorizes a copy in the receiving workspace under inbox. The original folder stays private. You can send up to 16 files, 32 MiB each and 64 MiB total. The recipient model sees UTF-8 text up to 64 KiB per file and the paths and sizes of other files. The request must fit in 256 KiB. The reply may quote that text. Copies remain even if you cancel the model call.', '确认新任务前，可添加附件、选择设备上的文件夹，或逐个选择发起方工作区内的文件。请先移除不希望接收方查看的文件。发送即授权将所选副本写入接收方工作区的 inbox，原目录保持私有。最多 16 个文件，单个 32 MiB，共 64 MiB。接收方模型能读取单个不超过 64 KiB 的 UTF-8 文本，其他文件仅提供路径和大小。整个请求限 256 KiB。回复可能引用原文，取消模型调用也会保留已复制的文件。'),
        t('After a reply, choose Return files to review a separate one-time write. Keep or remove reply.md and choose any other files from the receiving Bot’s workspace. Approving creates a new inbox folder in the requesting Bot’s workspace. No originals change and no model runs again.', '收到回复后，点「回传文件到发起方工作区」单独审核本次写入。可保留或移除 reply.md，再从接收方工作区选择其他文件。确认后，会在发起方工作区的 inbox 下新增目录，不覆盖原文件，也不会再次调用模型。'),
        t('Save questions, replies and summaries on this device to continue later. Open Saved delegations to read or delete a record. You can resume if both Bot versions and access still match. New turns require another save. Closing the panel clears unsaved turns.', '如需稍后继续，可把问答和汇总保存在本机。在「已保存的委派」中可查看或删除记录。双方 Bot 版本和授权仍匹配时可继续追问。新问答需要再次保存，关闭面板会清除未保存的内容。'),
        t('Choose Confirm and run in task list to continue browsing Bots during a delegation. Open Delegated tasks on either Bot to see sent and received requests, attachments, progress and replies, or stop a running task. Only the sender can reopen the reply to retry a missing summary, return files or save the conversation.', '选择「确认并在任务列表中运行」后，可以在委派期间继续浏览 Bots。打开任一方的「委派任务」查看发出和接收的任务、附件、进度及回复，也可停止运行中的任务。只有发起方能重新打开回复，重试未完成的摘要、回传文件或保存对话。'),
        t('The task list holds the latest 32 entries in memory for this account. Keep the app in the foreground. Each task has five minutes and a Bot can participate in only one listed task at a time. A changed Bot or revoked access invalidates its entries. Canceling a task leaves any files already copied in place.', '任务列表在内存中保留当前账号最近 32 条记录。请保持应用在前台。每个任务限时 5 分钟，同一 Bot 一次只能参与一个列表任务。Bot 发生更改或权限被撤销后，对应记录失效。取消任务会保留已复制的文件。'),
        t('For team delegation, put both Bots in the same conversation. Publish the outgoing list and daily limit on the requesting Bot and allow that Bot on the receiving side. The requester must have access to both. A phone host can ask for a direct reply in the conversation or wait for a result before answering. Republish older hosts to enable waiting.', '团队委派需要两个 Bot 同在一个对话。发起方发布可委派名单和每日上限，接收方发布允许的来源。请求人必须有权使用两个 Bot。手机托管的 Bot 可以请对方直接在原对话回复，也可以等对方返回结果再回答。旧版本重新发布后即可使用等待功能。'),
        t('Waiting releases the model. The phone checks the task again when it can run, including after a restart. The wait lasts up to ten minutes and the final response can be delayed by background scheduling. If the other Bot cannot share its answer, the requesting Bot receives only the status.', '等待期间不占用模型。手机下次运行时会检查任务状态，应用重启后也能恢复。等待期限为十分钟，后台调度可能让最终回复更晚送达。对方无法分享回答时，发起方只会收到状态。'),
        t('If you lose connectivity after an answer is ready, the host can retry delivery without asking the model again. If the model call was interrupted before a result could be saved, the task may show a failure to prevent a duplicate charge. Review the task card before submitting a new request.', '如果生成回答后断网，托管设备可以补交已保存的结果。若模型已收到请求但结果尚未保存，任务中断后可能显示失败，以免重复扣费。请先查看任务卡，再决定是否重新发起请求。'),
        t('A Bot can ask another Bot on the same team when both published configurations allow it. Select the Bot in the team’s Bots settings to see which Bots it can ask and which Bots it takes requests from.', '同一团队里的两个 Bot 在各自已发布的配置中都允许时，就可以互相请求。在团队的 Bot 设置中选择一个 Bot，查看它可以请求哪些 Bot，以及它接受哪些 Bot 的请求。'),
      ], links: [{ label: t('Let a Bot ask another Bot for help', '让 Bot 请另一个 Bot 帮忙'), href: '/docs/teams#bot-delegation' }, { label: t('View shared team Bots', '查看团队共享 Bot'), href: '/docs/teams#share-bot' }] },
      { id: 'bot-tables', title: t('Use a Bot to keep records', '让 Bot 维护记录'), paragraphs: [
        t('When a shared Bot can work with cloud tables, a DM table belongs to the person who requested it. A channel table belongs to the team. The Bot maintainer cannot approve for either owner. Confirm each proposed Bot write, or use Save in an editable card form.', '共享 Bot 支持云端表时，私聊表归申请人个人，频道表归团队。Bot 维护者不能代替所有者审批。通过 Bot 写入时逐次确认，直接编辑卡片时在表单中点一次「保存」。'),
      ], links: [{ label: t('Review a Bot write or save a card', '确认 Bot 写入或保存卡片'), href: '/docs/datasets#conversation-data' }] },
      { id: 'no-reply', title: t('When a Bot does not reply', 'Bot 不回消息时'), paragraphs: [
        t('Check the conversation first. In a team, check the published Bot’s availability, your access, remaining quota and any waiting task card. For an unaddressed group message, check this Bot’s auto-reply publication option and then the conversation switch. Even with both enabled it may choose silence. For a personal Bot opened remotely, check the Mac and the Bot’s remote access.', '先确认是哪种对话。团队里先看 Bot 的发布状态、宿主是否在线、自己的权限和剩余额度，再看任务卡是否在等人回答。若发的是未点名的群消息，先查这个 Bot 的自主回复发布选项，再查本对话的开关。两者都开启时它仍可能选择沉默。远程打开个人 Bot 时则检查 Mac 和该 Bot 的远程访问开关。'),
        t('In a group or channel a reply can also be late for these reasons. If the device hosting the Bot is offline, the message still posts and the task card says the Bot will reply when it is back online; after a day it expires. A message that @mentions only people reaches no Bot unless the chat’s “Let Bots also judge messages that @mention only people” is on, and an edit never asks a Bot, so send a new message.', '在群聊或频道里，回复也可能因为下面的原因来得晚。托管 Bot 的设备离线时，消息照常发出，任务卡会写明它上线后会回复，超过一天则过期。只 @ 了成员的消息不会找到 Bot，除非本对话开启了「让 Bot 也判断只 @ 了成员的消息」；编辑消息也不会让 Bot 回复，请另发一条消息。'),
        t('A task card that says “Waiting for Travel” means the Bot asked another Bot and goes on when that Bot answers, or after ten minutes. To see whether the other Bot is working or its host is offline, look at that Bot’s own task card.', '任务卡上显示「等待 Travel 回复」，表示这个 Bot 请求了另一个 Bot，会在对方回复后继续，最多等十分钟。想知道对方正在处理还是托管设备已离线，请看对方 Bot 自己的任务卡。'),
      ], links: [{ label: t('Auto-reply settings', '自主回复设置'), href: '/docs/teams#auto-reply' }, { label: t('Which messages ask a Bot', '哪些消息会让 Bot 回复'), href: '/docs/teams#bot-mentions' }, { label: t('Let a Bot ask another Bot for help', '让 Bot 请另一个 Bot 帮忙'), href: '/docs/teams#bot-delegation' }, { label: t('Remote connection checks', '检查远控连接'), href: '/docs/remote-control#direct' }] },
    ],
  },
  {
    id: 'friends', group: 'product', sourceUrl,
    title: t('Friends', '好友'),
    description: t('Add a friend, chat one-to-one, share a Bot with a friend or invite a friend to a team.', '添加好友，一对一聊天，把 Bot 分享给好友，或邀请好友加入团队。'),
    sources: [
      { repo: 'lingxi-app', path: 'packages/teams/AddFriendView.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/FriendsMain.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/FriendProfileSettings.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/FriendBotsPanel.tsx' },
      { repo: 'lingxi-app', path: 'apps/firebase/src/friends.mjs' },
    ],
    sections: [
      { id: 'add-friend', title: t('Add a friend', '添加好友'), steps: [
        t('Open Friends → Profile settings, set a display name and an optional username, and choose whether people may find you by username or by email.', '打开「好友 → 个人资料设置」，设置显示名称和可选的用户名，并选择是否允许别人通过用户名或邮箱找到你。'),
        t('Choose Add friend, enter an exact @username, an email address or a friend link and choose Look up. Add an optional note and send the request. To add someone from a shared team, open the team details → Members and choose Add friend on that member.', '点「添加好友」，输入准确的 @用户名、邮箱地址或好友链接后查找。可附上备注再发送请求。添加同一团队的成员时，在团队详情的「成员」里对该成员选择「添加好友」。'),
      ], note: t('Only an exact username or a verified email finds you, and your email address is never shown. Every miss looks the same.', '只有准确的用户名或已验证的邮箱才能找到你，邮箱地址不会显示给对方。找不到时的提示都一样。'), links: [{ label: t('Open Friends', '打开好友'), href: '/friends' }] },
      { id: 'friend-link', title: t('Share your friend link', '分享好友链接'), paragraphs: [
        t('Under Add friend → My friend link choose Copy link or Share link. Anyone who opens it and confirms becomes your friend right away, without your approval. Reset link stops the old link immediately; Turn off link disables it until you create a new one.', '在「添加好友 → 我的好友链接」里复制或分享链接。任何人打开并确认后会立即成为你的好友，无需你批准。「重置链接」会让旧链接立即失效；「关闭链接」后，在重新创建之前没人能用它添加你。'),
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
    title: t('Cloud tables in conversations', '会话中的云端数据表'),
    description: t('Keep a record with a shared Bot, approve a table in a team channel and edit a Visualize card. Access follows the conversation and the table.', '用共享 Bot 记一笔账，在团队频道审批建表，或在 Visualize 卡片中编辑记录。每张表的权限都与所在会话关联。'),
    sources: [
      { repo: 'lingxi-app', path: 'packages/teams/ConversationData.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/VisualizationMessage.tsx' },
      { repo: 'lingxi-app', path: 'packages/teams/releaseFeatures.ts' },
      { repo: 'lingxi-app', path: 'apps/firebase/src/conversation-data.mjs' },
      { repo: 'lingxi-app', path: 'apps/firebase/src/shared-bots.mjs' },
      { repo: 'lingxi-app', path: 'resources/team-visualization/guest.js' },
      { repo: 'lingxi-app', path: 'apps/ios/native/Sources/Teams/TeamDataPermissions.swift' },
      { repo: 'lingxi-app', path: 'apps/android/native/app/src/main/java/com/lingxi/code/teams/TeamDataPermissions.kt' },
      { repo: 'harness-runtime', path: 'crates/tools/data/src/team_dataset.rs' },
      { repo: 'harness-runtime', path: 'crates/visualization/assets/skill/SKILL.md' },
    ],
    sections: [
      { id: 'find-tables', title: t('Find existing cloud tables', '查找已有云端数据表'), paragraphs: [
        t('Open the original conversation and look for its table cards. Data permissions in conversation details lists grants for this chat. A shared Bot can list only its authorized tables in this conversation. An empty result tells you nothing about other conversations.', '回到原会话查找已有数据表卡片，在会话详情的「数据权限」中查看本会话的授权。共享 Bot 只能列出本会话中授权给它的表。查询结果为空不代表其他会话也没有表。'),
        t('Public builds have no account-wide Dataset browser. If you know the Bot or team, open that chat with the same account. Ask the current owner to review your access if a card is unavailable.', '正式版没有全账号数据集浏览入口。用原账号打开对应的 Bot 私聊或团队频道。若卡片已不可用，请当前所有者核对授权。'),
      ], links: [{ label: t('Check table access', '检查表格权限'), href: '/docs/datasets#share-data' }] },
      { id: 'default-tables', title: t('Does a new account have default tables?', '新账号有哪些默认数据集？'), paragraphs: [
        t('A new personal account has no default cloud tables. Your team may already have shared tables. Check the original channel and your access before asking a Bot to create anything.', '新个人账号没有预设的云端数据表。团队里可能已有共享表。先到原频道检查已有卡片和你的权限，查表无需新建。'),
      ], links: [{ label: t('Find existing tables', '查找已有表'), href: '/docs/datasets#find-tables' }] },
      { id: 'personal-data', title: t('Start a personal table in a Bot DM', '在 Bot 私聊里建个人表'), steps: [
        t('Open a private conversation with a shared Bot that has conversation data enabled. Try “Track lunch expenses here. Start with noodles, 32.”', '打开与共享 Bot 的私聊。会话支持数据工具时，可以说“在这里记午餐费，第一笔是面条 32 元”。'),
        t('Review the table name, fields and optional first row. Approve only if they match your request. The table belongs to you, even when someone else runs the Bot.', '核对表名、字段和可选的首条记录，确认无误再批准。即使 Bot 由他人运行，这张表也归你个人所有。'),
        t('Wait for the table card to appear. Ask the same Bot in this conversation to read the total. A pending request means the save is still unconfirmed.', '等数据表卡片出现后，再在同一会话请这个 Bot 查询合计。请求仍待处理时，保存结果还没有确认。'),
      ], note: t('This workflow requires an enabled shared Bot DM or team channel. An ordinary group, a chat with a friend or a paired device alone does not grant table access.', '这项功能需要已启用的共享 Bot 私聊或团队频道。普通群聊、好友私聊和设备配对本身都不会授予表格访问权。'),
      links: [{ label: t('Find a shared Bot', '找到共享 Bot'), href: '/docs/bots#audience' }] },
      { id: 'team-approval', title: t('Approve each table in a team channel', '在团队频道逐表审批'), steps: [
        t('A channel member asks a participating Bot to create a table. State the purpose, columns and any first record in the request.', '频道成员向已加入频道的 Bot 发起建表请求，说明用途、列名和需要记录的第一笔数据。'),
        t('The current team owner reviews each proposal. The owner must be in the target channel and able to post. A channel admin or Bot maintainer cannot approve on the owner’s behalf.', '当前团队所有者逐表审核。所有者需要在目标频道中并能发消息。频道管理员或 Bot 维护者不能代为批准。'),
        t('Choose View only (the default) or Edit together for this table, then approve. The team owns the table. Shared editing lets authorized members add records and change one another’s rows.', '所有者为这张表选择「仅查看」（默认）或「共同编辑」，再批准。表归团队所有。共同编辑允许获授权的成员新增记录，也能修改其他成员填写的行。'),
      ], links: [{ label: t('Manage access', '管理数据权限'), href: '/docs/datasets#share-data' }] },
      { id: 'conversation-data', title: t('Add or change a record', '新增或修改记录'), steps: [
        t('On the card, select Add record and enter Coffee, 18. Review the form and choose Save once. The total becomes 50 after the change is confirmed. Typing alone never writes a record.', '在卡片上选择「新增记录」，填入咖啡 18 元。核对表单，只点一次「保存」。保存成功后合计为 50 元。输入内容本身不会写入数据。'),
        t('Ask the Bot to change lunch from 32 to 35. Check the proposed row and amount, then confirm. Bot writes always need the requesting editor’s approval, even on an editable table. The new total is 53.', '请 Bot 把午餐从 32 元改成 35 元。核对它提出的记录和金额后确认。即使有编辑权限，每次通过 Bot 写入仍需发起人确认。合计变为 53 元。'),
        t('On the card, choose Edit record for coffee, change 18 to 20 and save. Reopen the card. The two records now total 55.', '在卡片中修改咖啡这条记录，把 18 元改为 20 元并保存。重新打开卡片，两条记录合计 55 元。'),
      ], note: t('If a save is unconfirmed, retry that submission. If someone changed the row, compare the latest value with your draft before saving again. Do not ask the Bot to create a duplicate row.', '保存结果未确认时，重试原提交。若其他人已修改该行，先对比最新值与草稿，再决定如何保存。不要让 Bot 重复新增一行。') },
      { id: 'share-data', title: t('Review or stop sharing a table', '查看数据权限或停止共享'), bullets: [
        t('After the Bot replies, the designated reviewer can approve or decline in the conversation. Open Data permissions in conversation details for pending requests and active grants. The card menu shows only that binding.', '等 Bot 回复后，指定审批人可直接在会话中批准或拒绝。也可从会话详情打开「数据权限」查看待审批请求和有效授权。卡片菜单只显示当前卡片对应的授权。'),
        t('If a permission change is interrupted, retry that change or stop sharing. If the audience or owner has changed, the current owner must confirm access for the current participants again or stop sharing. A failed change alone does not confirm revocation.', '权限变更中断后，可重试原操作或停止共享。若成员或所有者已变动，由当前所有者重新核对成员并明确授权，或停止共享。操作失败时不能假定原授权已撤销。'),
        t('The owner can change this table’s access or choose Stop sharing. The affected card loses access. Records and independent grants are retained. Use the newly authorized card after a change.', '所有者可以更改本表的权限或选择「停止共享」。受影响的卡片将无法继续访问，原始记录和独立授权会保留。变更后请使用新授权的卡片。'),
        t('Leaving removes access for that person. Other authorized members keep the team table. New and returning members do not automatically gain access. After a membership change or ownership transfer, the current owner checks the audience before reauthorizing current channel participants.', '成员离开后失去访问权，其他获授权成员仍可使用团队表。新成员和重新加入的成员不会自动获得访问权。成员变动或团队转交后，由当前所有者核对范围，再为当前频道成员重新授权。'),
      ] },
      { id: 'bindings', title: t('Use a table in Visualize', '在 Visualize 中使用数据表'), paragraphs: [
        t('The first approved table card is linked to the cloud table. A personal chart preview has no shared binding. A card sent to another audience needs permission in that destination.', '首次建表获批后，发布的表格卡片绑定云端表。个人图表预览没有共享绑定。转到其他会话时，需要目标会话自己的授权。'),
        t('A fixed snapshot stays fixed. View only can follow current records. Editing needs an active edit grant, and adding a row also requires insert permission. When access ends, close the stale view and check Data permissions.', '固定快照保持不变。「仅查看」可以跟随最新记录。修改记录需要当前编辑授权，新增行还需要新增权限。访问权失效后，请关闭失效视图并检查「数据权限」。'),
      ], links: [{ label: t('Card API and Save behavior', '卡片接口与保存方式'), href: '/docs/runtime-visualization#conversation-cards' }] },
      { id: 'agent-data', title: t('What a shared Bot can do', '共享 Bot 可以做什么'), paragraphs: [
        t('When the task offers TeamDataset, the Bot can list and query only tables bound to it in this conversation. It can propose a table, an insert or a change to a specific record. Approval is separate for each proposal. Requests normally expire after 24 hours.', '任务提供 TeamDataset 时，Bot 只能列出和查询本会话中明确授权给它的表。它可以提议建表、新增记录或修改指定记录。每项提案单独确认，通常在 24 小时后过期。'),
        t('A Bot can have access to a report or scheduled task without access to the underlying table. If no proposal appears, check the Bot, the conversation and whether the service has enabled data tools there.', 'Bot 获得报告或定时任务的权限，不代表能访问底层表。若没有出现提案，请检查当前 Bot、会话以及服务是否已为该会话启用数据工具。'),
      ] },
      { id: 'dataset-workspace', title: t('Where is the Datasets tab?', '找不到数据集入口？'), paragraphs: [
        t('Public builds on Desktop, Web, iOS and Android hide the standalone Dataset manager. Reopen the conversation that contains your card. The permissions panel lists that conversation’s grants, not an account-wide catalog.', '桌面、Web、iOS 和 Android 正式版均隐藏独立数据集管理页。请回到包含卡片的会话。「数据权限」只显示该会话的授权范围。'),
      ] },
      { id: 'data-providers', title: t('Local sources and read-only cards', '本地数据源与只读卡片'), paragraphs: [
        t('Public builds disable local connections and keep their configuration and data. A live external table or fixed snapshot cannot accept a new row from a card. A card requiring a Local App action remains view-only. Pairing another device cannot change that restriction.', '正式版停用本地数据源，原配置和数据保留。外部实时表和固定快照不支持从卡片新增记录。需要本地应用处理的卡片仅供查看，配对其他设备也不会开放写入。'),
      ], links: [{ label: t('Local App availability', '本地应用可用范围'), href: '/docs/local-apps#publish-local' }] },
    ],
  },
  {
    id: 'local-apps', group: 'product', sourceUrl,
    title: t('Local App availability', '本地应用可用范围'),
    description: t('Public builds keep Local Apps disabled. Existing projects and data stay on the original host. Use a shared Bot and a cloud table to collect records in a conversation.', '正式版停用本地应用，原有项目和数据保留在原设备。需要在会话中收集记录时，可使用共享 Bot 和云端数据表。'),
    sources: [
      { repo: 'lingxi-app', path: 'packages/teams/releaseFeatures.ts' },
      { repo: 'lingxi-app', path: 'apps/web/src/teams/release.ts' },
      { repo: 'lingxi-app', path: 'apps/electron/src/shared/releaseFeatures.ts' },
      { repo: 'harness-runtime', path: 'crates/skill/src/builtin/lingxi-api/references/local-app.md' },
    ],
    sections: [
      { id: 'publish-local', title: t('Why the Apps entry is missing', '为什么找不到应用入口'), paragraphs: [
        t('Desktop, Web, iOS and Android public builds do not offer Local App creation, launch, updates or background execution. Switching modes, using an app link or pairing a device cannot enable these actions.', '桌面、Web、iOS 和 Android 正式版均停用本地应用的创建、启动、更新和后台运行。切换模式、打开应用链接或配对设备都不会开启这些功能。'),
        t('Keep the original project and data on the device. Disabling the feature does not delete them or convert them into cloud records.', '请保留原设备上的项目和数据。停用功能不会删除这些内容，也不会自动把本地记录转成云端数据。'),
      ] },
      { id: 'share-options', title: t('Share a result in a conversation', '在会话里分享结果'), bullets: [
        t('For a chart, request a Visualize card in a supported conversation. To collect or update records, ask a shared Bot for a cloud table and review its proposal.', '需要图表时，可以在支持的会话中请求 Visualize 卡片。需要收集或更新记录时，请共享 Bot 创建云端数据表，再审核它的提案。'),
        t('If an existing card requires an action run by a Local App, it remains view-only. A cloud table cannot run that local action.', '如果卡片的操作依赖本地应用，该卡片将保持只读。云端表无法代替本地应用执行业务操作。'),
      ], links: [{ label: t('Cloud tables and permissions', '云端数据表与权限'), href: '/docs/datasets' }] },
      { id: 'market', title: t('Local App listings and Bot Market', '本地应用上架与 Bot 市场'), paragraphs: [
        t('Public builds leave Local App publishing and installation disabled. This includes market actions on Desktop, iOS and Android. Bot Market remains a separate way to discover Bots.', '正式版停用本地应用发布与安装，包括桌面、iOS 和 Android 上的应用市场操作。Bot 市场仍可用于发现 Bot。'),
      ], links: [{ label: t('Personal and shared Bots', '个人与共享 Bot'), href: '/docs/bots' }] },
      { id: 'source-zip', title: t('Source archives', '源码压缩包'), paragraphs: [
        t('Public builds do not import, export or launch Local Apps from a source ZIP. Keep any existing archive. Sharing a file does not give its recipient access to a cloud table or the original device.', '正式版不提供本地应用源码 ZIP 的导入、导出或启动。已有压缩包请妥善保留。发送文件不会授予接收人云端表或原设备的访问权。'),
      ] },
      { id: 'paired-devices', title: t('Paired devices and existing records', '已配对设备与原有记录'), paragraphs: [
        t('Remote control still opens authorized sessions and Bots. A paired browser cannot launch a Local App or connect to a local data source in a public build. Pairing does not move backend records, localStorage or IndexedDB to another device.', '远控仍可打开已授权的会话和 Bot。正式版中，配对浏览器无法启动本地应用或连接本地数据源。配对不会把后端记录、localStorage 或 IndexedDB 迁往另一台设备。'),
      ], links: [{ label: t('Pair a device', '配对设备'), href: '/docs/remote-control#same-account' }] },
    ],
  },
];
