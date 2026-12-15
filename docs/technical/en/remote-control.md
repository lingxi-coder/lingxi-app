# Remote control

Open a session on your own computer from a signed-in browser. The computer has to approve the browser first.

<a id="same-account"></a>

## Use the desktop account

1. On the computer, sign in to a Desktop build that supports Remote control. Turn it on in settings, then enable remote access for the session or Bot you want to use.
2. On the phone or another computer, open the remote page and sign in with that same account.
3. Choose the computer. The first time, compare the pairing code in the browser with the code on that computer, and choose Allow on the computer only if they match.

- [Open remote control](https://lingxios.net/remote)

<a id="session"></a>

## Continue a shared session

1. Keep LingXi running on the computer. Select the computer in Remote control and open the conversation under Shared sessions. For a personal Bot, choose it under Bots.
2. Check the current session’s model and permissions before sending a message. If the model has no usable account, check the provider on the computer or choose another available model.
3. Answer questions in the conversation. For a tool request, review the operation and choose Allow once or Deny. Computer access and switching to bypass mode require approval on the computer.

- [Open a desktop Local App](local-apps.md#paired-devices)
- [Understand permission modes](permissions.md#modes)

<a id="files"></a>

## Upload and download files

On a WebRTC connection, open the + menu beside the message box and choose Upload file. A successful upload attaches the file to your draft. Check the file name, add your request and send. A message can include up to four files.

If the transfer stops, choose Retry / resume when it appears. For a file already in the list, choose Attach to use it again or Download to save a copy. The original-file controls appear only on WebRTC connections.

<a id="settings"></a>

## Configure Decision on the computer

In Decision, add or select a provider, review its endpoint, model and account, then save. Choose Set active to use it. The shared Bot and the conversation also have their own automatic reply switches.

- [Set up Bot auto-replies](teams.md#auto-reply)
- [Manage session context](sessions.md#context)

<a id="direct"></a>

## Missing computer, session or Bot

If the computer is missing, check that both devices use the same account. Keep the computer awake, online and running LingXi with Remote control on. If only one session or Bot is missing, check its own remote access switch on the computer.

- If the sign-in window is blocked, allow the pop-up for this site and try again. A private browsing window may lose its pairing when closed.
- Disconnect ends the current connection. Forget pairing removes the pairing from this browser. To revoke the device on the computer, also remove it from Desktop settings.
- Pair again gives this browser a new identity. Other computers you used with this browser will also ask for confirmation.

Use the web Remote control page for this workflow. The CLI’s remote-control subcommand is unavailable and --remote-control does not open this page.

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/apps/web/src/remote/strings.ts](https://github.com/lingxi-coder/lingxi-app/blob/13da0383fdfa534467872d5ccf274191dd9aae0b/apps/web/src/remote/strings.ts) — Committed source (13da0383fdfa534467872d5ccf274191dd9aae0b)
- [lingxi-app/apps/web/src/pages/RemotePage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/13da0383fdfa534467872d5ccf274191dd9aae0b/apps/web/src/pages/RemotePage.tsx) — Committed source (13da0383fdfa534467872d5ccf274191dd9aae0b)
- [lingxi-app/apps/web/src/pages/RemoteSignInPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/13da0383fdfa534467872d5ccf274191dd9aae0b/apps/web/src/pages/RemoteSignInPage.tsx) — Committed source (13da0383fdfa534467872d5ccf274191dd9aae0b)
- [lingxi-app/apps/web/src/remote/SessionView.tsx](https://github.com/lingxi-coder/lingxi-app/blob/13da0383fdfa534467872d5ccf274191dd9aae0b/apps/web/src/remote/SessionView.tsx) — Committed source (13da0383fdfa534467872d5ccf274191dd9aae0b)
- [lingxi-app/apps/web/src/remote/Controls.tsx](https://github.com/lingxi-coder/lingxi-app/blob/13da0383fdfa534467872d5ccf274191dd9aae0b/apps/web/src/remote/Controls.tsx) — Committed source (13da0383fdfa534467872d5ccf274191dd9aae0b)
- [lingxi-app/apps/web/src/remote/Files.tsx](https://github.com/lingxi-coder/lingxi-app/blob/13da0383fdfa534467872d5ccf274191dd9aae0b/apps/web/src/remote/Files.tsx) — Committed source (13da0383fdfa534467872d5ccf274191dd9aae0b)
- [lingxi-app/apps/web/src/remote/Prompts.tsx](https://github.com/lingxi-coder/lingxi-app/blob/13da0383fdfa534467872d5ccf274191dd9aae0b/apps/web/src/remote/Prompts.tsx) — Committed source (13da0383fdfa534467872d5ccf274191dd9aae0b)
- [lingxi-app/apps/web/src/remote/DecisionSettings.tsx](https://github.com/lingxi-coder/lingxi-app/blob/13da0383fdfa534467872d5ccf274191dd9aae0b/apps/web/src/remote/DecisionSettings.tsx) — Committed source (13da0383fdfa534467872d5ccf274191dd9aae0b)
- [lingxi-app/apps/cli/host/src/commands/remote_control.rs](https://github.com/lingxi-coder/lingxi-app/blob/13da0383fdfa534467872d5ccf274191dd9aae0b/apps/cli/host/src/commands/remote_control.rs) — Committed source (13da0383fdfa534467872d5ccf274191dd9aae0b)

- lingxi-app: HEAD 13da0383fdfa534467872d5ccf274191dd9aae0b; Referenced input fingerprint sha256:ba8fc2376a02120c5ddbdb705eeab6d7b527b5bbccaf76e76150dc7d58aed9d8

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
