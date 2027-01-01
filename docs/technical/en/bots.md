# Personal and shared Bots

Create a persistent assistant, choose who can use it and check a missing reply.

<a id="create"></a>

## Create a personal Bot

On iPhone or Android, open Bots → This device → New Bot. Give it a name, describe its role, and add anything it should remember across conversations. Choose a model and permission mode, then save.

You can also enter /create-bot in Chat or Code and describe the assistant you want. On Desktop or mobile, choose Review and create Bot on the proposal. Check its name, description and persona, then choose the model and permissions yourself. Saving the form creates the Bot.

You can select which skills the Bot can invoke automatically. Leave the selection empty to disable automatic calls. You can still use slash commands yourself.

In the Bot editor, open Private skills. Write a prompt, copy one from your local skills or choose a SKILL.md file. Only the text is copied. Review it before saving the Bot. Use /private:name to run it manually. For automatic use, select the exact private command under Skills. Editing a skill clears its approval.

Open Auto-memory files on the Bot to review, edit or delete Markdown notes in its default project memory folder. If a note changed while open, reopen it before saving. Check the links in MEMORY.md after deleting a note. You can still edit long-term memory separately in the Bot editor.

Each Bot on this device has its own Code project. Open the Bot to start or resume a conversation. Choose Scheduled Tasks to review and edit this Bot’s tasks, or create a new one. Changes take effect when the engine starts again. Deleting the Bot removes its profile and saved instructions. The project, files and past conversations stay in Code. Check Scheduled Tasks separately for any tasks you want to stop.

Local Bots stay on this device and use your configured model providers. To use a Bot hosted on a paired computer, switch to Bots → Remote Controllers.

<a id="mobile-host"></a>

## Host a team Bot on a phone

Select a specific model in the local Bot editor. Open Team sharing, choose a team and write a separate role for the team. Review the name and description, select who may use the Bot, set daily limits and confirm model use. Your model account may incur charges.

Stay signed in to handle team text requests. The team role cannot read your personal memory, conversations, workspace files, package skills or bound resources. After editing the local Bot, review and republish the team configuration. Pause or revoke sharing before deleting the Bot.

To allow replies while you use other apps, enable Background hosting in Team sharing for this publication. It is off by default and needs fresh approval after republishing. It uses battery, data and your model account. Android and iOS decide when the app may run. If the device is locked or a reply is late, unlock it and open the app.

On iPhone you can turn off background hosting for this Bot across all teams from Team sharing, even when offline. If a publication request is interrupted, refresh that team to check its status before trying again.

A Bot with required package resources needs separate team bindings. Use Desktop to configure those bindings before sharing the package. Personal resource access never authorizes team use.

<a id="mobile-market"></a>

## Publish and install Bots

In Publish to Bot Market, review the name, summary, public persona, version and license. You can export the reviewed package or sign in and submit it. New listings start private. Check the publication status and use Manage publications to set the audience. Deleting a local Bot leaves its listing in place.

You can add plain-text skills, required resource IDs and example prompts. Enter one ID or prompt per line. Review each skill before publishing. The package lists resource IDs only. Each person who installs it chooses what data to provide.

When you change the name or summary of an existing listing, check the current and proposed values before confirming. Confirmed listing changes take effect immediately and remain if the version upload fails. If another device changed the listing, review its latest values first.

Open a Bot Market link and choose Install on this device. Check the license, role, skills, resource requirements and examples. The phone verifies the release and its files. Choose your own model and permissions, then save to install a local copy.

Review each included skill before allowing automatic use. No package skill is enabled automatically. You can invoke it yourself with /market: followed by the skill name. Examples are for you to try and never run on installation.

A resource requirement names data you can provide. Enter read-only text in the Bot editor to let this local Bot and its scheduled tasks use it with your model provider. Leave it blank to withhold access, or clear it and save to revoke access at the next engine start. Prior messages are preserved. Each item accepts up to 16 KiB, with 64 KiB in total.

To update an installed Bot, choose Check for updates on its details page. Review the skills, license and resource changes. If the roles differ, choose which one to keep. Confirm the permissions before applying the update. New and changed skills need approval for automatic use. Your project, chats, memory and model settings stay in place.

<a id="audience"></a>

## Choose who uses the Bot

- Your own second device: enable remote access for the personal Bot on the Mac and open it from a paired device.
- Open Shared Bots in a friend chat on mobile or Desktop. On your phone, choose a local Bot, enter a separate role, add up to three examples and confirm the daily limits. Your device handles the requests. Pause sharing to stop access. Removing the friendship ends the share.
- For people using a hosted service, set its audience in Bot services. For someone who wants their own copy and model, share the Bot Market listing.

- [View shared team Bots](teams.md#share-bot)
- [Open Bot services](https://lingxios.net/services)

<a id="delegation"></a>

## Let Bots ask each other

On a phone, open a local Bot and choose Delegate to another Bot. Select a second local Bot and review the task and both models. The receiving Bot answers first and the requesting Bot summarizes the result. You can cancel either step. If the summary fails, retry just that step. Confirm each follow-up to include earlier questions and replies from this task. Summaries stay private.

In the receiving Bot editor, choose Accept requests from to allow specific local Bots. An empty selection declines all requests. On the requesting Bot, enter the task and choose Suggest a Bot to match names and descriptions locally. Review the suggested recipient before confirming.

Save questions, replies and summaries on this device to continue later. Open Saved delegations to read or delete a record. You can resume if both Bot versions and access still match. New turns require another save. Closing the panel clears unsaved turns.

For team delegation, put both Bots in the same conversation. Publish the outgoing list and daily limit on the requesting Bot and allow that Bot on the receiving side. The requester must have access to both. A phone host can ask for a direct reply in the conversation or wait for a result before answering. Republish older hosts to enable waiting.

Waiting releases the model. The phone checks the task again when it can run, including after a restart. The wait lasts up to ten minutes and the final response can be delayed by background scheduling. If the other Bot cannot share its answer, the requesting Bot receives only the status.

If you lose connectivity after an answer is ready, the host can retry delivery without asking the model again. If the model call was interrupted before a result could be saved, the task may show a failure to prevent a duplicate charge. Review the task card before submitting a new request.

A Bot can ask another Bot on the same team when both published configurations allow it. Select the Bot in the team’s Bots settings to see which Bots it can ask and which Bots it takes requests from.

- [Let a Bot ask another Bot for help](teams.md#bot-delegation)
- [View shared team Bots](teams.md#share-bot)

<a id="bot-tables"></a>

## Use a Bot to keep records

When a shared Bot can work with cloud tables, a DM table belongs to the person who requested it. A channel table belongs to the team. The Bot maintainer cannot approve for either owner. Confirm each proposed Bot write, or use Save in an editable card form.

- [Review a Bot write or save a card](datasets.md#conversation-data)

<a id="no-reply"></a>

## When a Bot does not reply

Check the conversation first. In a team, check the published Bot’s availability, your access, remaining quota and any waiting task card. For an unaddressed group message, check this Bot’s auto-reply publication option and then the conversation switch. Even with both enabled it may choose silence. For a personal Bot opened remotely, check the Mac and the Bot’s remote access.

In a group or channel a reply can also be late for these reasons. If the device hosting the Bot is offline, the message still posts and the task card says the Bot will reply when it is back online; after a day it expires. A message that @mentions only people reaches no Bot unless the chat’s “Let Bots also judge messages that @mention only people” is on, and an edit never asks a Bot, so send a new message.

A task card that says “Waiting for Travel” means the Bot asked another Bot and goes on when that Bot answers, or after ten minutes. To see whether the other Bot is working or its host is offline, look at that Bot’s own task card.

- [Auto-reply settings](teams.md#auto-reply)
- [Which messages ask a Bot](teams.md#bot-mentions)
- [Let a Bot ask another Bot for help](teams.md#bot-delegation)
- [Remote connection checks](remote-control.md#direct)

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/apps/electron/src/renderer/bridge/botCreation.ts](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/electron/src/renderer/bridge/botCreation.ts) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/packages/teams/FriendBotsPanel.tsx](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/packages/teams/FriendBotsPanel.tsx) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/packages/teams/HostedServices.tsx](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/packages/teams/HostedServices.tsx) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/electron/src/main/bots/marketHost.ts](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/electron/src/main/bots/marketHost.ts) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)

- lingxi-app: HEAD cbdc6314301a1bbfeb6a3198c8043b5849144216; Referenced input fingerprint sha256:bd3c78f949462a5adbd025ee1dbd941db4f28bfee5404eedd925a6d53897a607

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
