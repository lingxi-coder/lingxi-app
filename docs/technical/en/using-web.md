# Web workspace

Chat with an Agent, find a friend or team conversation, and check notifications in the browser. Pair a computer when you want to work in a desktop session.

<a id="sign-in"></a>

## Sign in to the workspace

1. Choose Start chatting on the home page, or open the team invitation, friend link or Bot service link you received.
2. Continue with Google or enter your email and password. To create an account, switch to registration on the sign-in form.
3. Check the account at the bottom of the conversation list. If needed, sign out and reopen the invitation with the intended account.

- [Open Web Chat](https://lingxios.net/chat)
- [Create or join a team](teams.md)

The separate /login page previews the developer console. It sends no verification code and creates no account. For workspace access, open /chat.

<a id="web-chat"></a>

## Set up a model and start a chat

1. Choose New chat, then Set up a model. To manage existing connections, open Model providers from the account menu.
2. Choose a provider and enter the API key in the settings form. For a custom service, also enter the base URL, protocol and model IDs. Save and check the connection result.
3. Return to the message box, select a model and send a question. You can find previous Agent chats in the same browser under Agent.

- [Open model settings](https://lingxios.net/chat/settings/providers)
- [Work with a Dataset](datasets.md#agent-data)

Web Agent history stays in the browser where the chat started. A link alone cannot restore that history in a different browser. Model services saved to your account are managed separately.

<a id="inbox"></a>

## Find a conversation or private chat

Open Private chats for direct conversations with friends. Search by the start of the conversation title. For a team, Bot or computer, use its section in the conversation list.

- Open the menu above the list to filter by Unread or Attention. Check Archived if a conversation is missing. Clear the search and switch back to All when you finish.
- Use a conversation’s menu to pin it, archive it or mark it unread. To bring an archived conversation back, open Archived and toggle Archive off for that conversation.
- Mark listed conversations read affects the loaded list. Mark all read also covers matches beyond the loaded page and requires a connection. Check the active filters first.

- [Open private chats](https://lingxios.net/inbox)
- [Continue a desktop session](remote-control.md#same-account)

<a id="notifications"></a>

## Notifications and read receipts

- Choose Notifications in the sidebar to review notices. In a conversation’s menu, choose all notifications or mentions, or use Mute to silence that conversation.
- Open Conversation settings in the Private chats menu to change read receipts. Both people must enable sharing before either can see a receipt.

- [Open notifications](https://lingxios.net/notifications)

<a id="friends"></a>

## Choose between Friends and Teams

For a one-to-one chat outside a team, open Friends and send a request. To message someone already in your team, start a team DM. For a group discussion, use a group chat or channel.

- [Open Friends](https://lingxios.net/friends)
- [Add a friend or share your link](friends.md)
- [Send a DM to a teammate](teams.md#direct-message)

<a id="services"></a>

## Open a Bot service

1. Open the service link or paste it into Bot services. Sign in to review the publisher, request limits and retention statement.
2. The publisher pays for model calls and can read the conversation. If you agree, choose Agree and open, then New session. You can use the Bot without joining the publisher’s team.
3. If a request fails, check the remaining daily allowance and whether the publisher’s computer is online. If access has changed, open the link again with the account it was shared with.

- [Open Bot services](https://lingxios.net/services)
- [Choose who can use your Bot](bots.md#audience)

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/apps/web/src/layouts/WorkspaceLayout.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/layouts/WorkspaceLayout.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/teams/SignInCard.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/teams/SignInCard.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/LoginPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/LoginPage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/ChatPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/ChatPage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/ChatSidebar.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/ChatSidebar.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/ChatWorkspace.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/ChatWorkspace.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/agent/AgentPane.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/agent/AgentPane.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/agent/ProviderSettings.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/agent/ProviderSettings.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/agent/history.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/agent/history.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/inbox/NotificationCenter.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/inbox/NotificationCenter.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/inbox/contracts.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/inbox/contracts.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/InboxPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/InboxPage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/inbox/InboxList.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/inbox/InboxList.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/inbox/controller.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/inbox/controller.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/FriendsPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/FriendsPage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/ServicesPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/ServicesPage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/packages/teams/HostedServices.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/packages/teams/HostedServices.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)

- lingxi-app: HEAD ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d; Referenced input fingerprint sha256:ba8fc2376a02120c5ddbdb705eeab6d7b527b5bbccaf76e76150dc7d58aed9d8

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
