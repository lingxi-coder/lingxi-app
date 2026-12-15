# Web · Workspace, remote control and docs

Trace browser routes to the collaboration services, paired desktop host, public documentation and console preview.

<a id="web-current-boundary"></a>

## What runs where

The React/Vite app serves public documentation and a signed-in workspace. Web Chat calls the model service and stores Agent conversations in the browser. Collaboration pages use the signed-in account to request data and subscribe to changes. Remote control sends actions to a paired desktop, where project commands execute.

The developer console uses a separate preview flow. Submitting /login changes local UI state and navigates to /console without sending a verification code. Usage, balances and API keys on the preview pages come from mockData.

- [Web workspace guide](using-web.md)
- [Pair a desktop](remote-control.md#same-account)

<a id="web-route-and-state"></a>

## Routes and data sources

The router normalizes fixed paths and preserves the case of identifiers in remote and service links. Moving between the public site, collaboration, remote sign-in and the remote workspace loads a new document so the destination receives its own response headers.

Keep page IDs in src/app/docRoutes.ts in sync with src/data/docs. The lightweight route list lets the home page load before the handbook. The documentation page renders the same bilingual records used for search, copying and Markdown export. Only the API reference loads /api-index.json.

| Route | Handler and data |
| --- | --- |
| /docs and /docs/<id> | Public handbook, section anchors and generated API index. |
| /chat, /chat/settings/providers | Web Agent chat, team and friend conversations, and model services. |
| /inbox, /notifications | Private chats with friends and the notification center. /projects resolves to /inbox. |
| /teams, /teams/join | Team workspace and invitation confirmation. |
| /friends, /friends/add | Friend chats, requests and friend links. |
| /services, /services/<id> | Hosted Bot services and access terms. |
| /remote, /login/remote | Computer selection, pairing and dedicated remote sign-in. Host and session IDs identify a shared session. |
| /login, /console/* | Console preview with local form state and sample records. |
| /download, /pricing | Platform availability and sample plans. |

<a id="web-build-and-hosting"></a>

## Build and hosting

Vite builds dist. The root firebase.json routes API calls before falling back to index.html for page requests. Model administration is at /admin/models.

Firebase Hosting sends /v1/inbox and /v1/llm requests to inboxApi and llmApi respectively. The visualization watch endpoint /v1/teams/visualization-watch uses teamsWatchApi. Team, friend, service and dataset routes use teamsApi. Remaining /v1/** requests go to catalogApi.

Use Python 3.11 or newer for the documentation scripts. From a standalone product checkout, run docs:check:content against the saved sources. Run docs:sync and docs:check with the three SDK repositories alongside the product checkout to refresh and verify source versions.

### Website development from product root

```bash
npm --prefix apps/web ci
npm --prefix apps/web run docs:check:content
npm --prefix apps/web run typecheck
npm --prefix apps/web test
npm --prefix apps/web run build
npm --prefix apps/web run dev -- --host 127.0.0.1
```

Verification method: Environment validation

<a id="web-verification"></a>

## Verify the site and workspace

- Open /docs/using-web#friends directly, change language, search for a section and copy a page. Check the navigation and tables at phone width.
- After building, open a nested documentation route and reload it to check the hosting fallback. Check sign-in, invitations and message delivery with the corresponding services. Remote execution requires a paired desktop.

- [Local Node Bridge](bridge-client.md)
- [Desktop runtime host](desktop-host.md)
- [Documentation checks](validation-evidence.md#docs)

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app/tree/main/apps/web/src/app/App.tsx)

- [lingxi-app/apps/web/src/app/App.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/app/App.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/app/router.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/app/router.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/app/docRoutes.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/app/docRoutes.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/layouts/WorkspaceLayout.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/layouts/WorkspaceLayout.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/InboxPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/InboxPage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/ChatPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/ChatPage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/ChatWorkspace.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/ChatWorkspace.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/agent/client.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/agent/client.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/chat/agent/history.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/chat/agent/history.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/RemotePage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/RemotePage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/RemoteSignInPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/RemoteSignInPage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/remote/viewerConnection.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/remote/viewerConnection.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/teams/SignInCard.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/teams/SignInCard.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/vite.config.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/vite.config.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/app/usePersistentState.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/app/usePersistentState.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/DocsPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/DocsPage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/LoginPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/LoginPage.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/pages/ConsolePages.tsx](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/pages/ConsolePages.tsx) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/data/mockData.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/data/mockData.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/src/utils/apiKeys.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/src/utils/apiKeys.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/package.json](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/package.json) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/firebase.json](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/firebase.json) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)

- lingxi-app: HEAD ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d; Referenced input fingerprint sha256:ba8fc2376a02120c5ddbdb705eeab6d7b527b5bbccaf76e76150dc7d58aed9d8

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
