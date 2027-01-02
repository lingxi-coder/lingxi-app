# Personal and shared Bots

Create a persistent assistant, choose who can use it and check a missing reply.

<a id="create"></a>

## Create a personal Bot

On iPhone or Android, open Bots → This device → New Bot. Give it a name, describe its role, and add anything it should remember across conversations. Choose a model and permission mode, then save.

You can also enter /create-bot in Chat or Code and describe the assistant you want. On Desktop or mobile, choose Review and create Bot on the proposal. Check its name, description and persona, then choose the model and permissions yourself. Saving the form creates the Bot.

You can select which skills the Bot can invoke automatically. Leave the selection empty to disable automatic calls. You can still use slash commands yourself.

On mobile, choose Selected skills only to search by name, source or description and filter the results. Choose Select matching shared skills to add available user, managed, bundled and plugin skills. Approve private and market skills individually. Clear matches removes only the selections in the current results. You can review missing skills without granting them again.

On a saved Bot, open Private skills to import a complete folder from the local skill library or the file picker. Include SKILL.md at the root. Check the file list before confirming. The copy preserves nested resources and binary files, up to 512 files and 16 MiB. Canceling edits or removing the skill keeps its copy in bot-skills. Importing does not run scripts.

You can also write a prompt or import just one Markdown file. Save the Bot and run /private:name. To allow automatic use, select the private command in the skill list. Review access again after changing instructions or replacing the folder.

To rename a private skill, open it, change the command name and save the Bot. Its files stay in place. Select the new name again for automatic use. Existing memory files open in a read-only preview. Choose Edit memory to change the text. Search memory files by name or description.

Open Bot voice to choose automatic read-aloud, text only or the app setting. Choose a system voice, an installed offline model or a provider and account. Search the voice list by name, ID or language. Changing accounts clears the previous model and voice. Choosing a different model clears the voice. You can stop a preview at any time. Cloud speech sends spoken text to the provider and uses normal speed. Save the voice settings and then save the Bot. Other Bots keep their own settings.

In a saved Bot on mobile, open Device control. On a Mac signed in to the same account, enable Remote Control and Computer Use. Keep a Bot chat open with permission to control that Mac and accept remote requests. Select the online Mac on your phone. Check the pairing code on both devices before approving each connection on the Mac. This grant applies only to the selected Bot and Mac.

Review the task and the executing Bot before starting. Observe only is on by default. Screen content may reach the model on the Mac and appear in its chat. Confirm the task and any requested actions on the Mac and check the result there. Stop requests cancellation. Wait for Stopped or check the Mac if the stop is unconfirmed. Revoking access, closing the page or leaving the app withdraws permission and requests a stop.

On mobile, open Authorized folders in a saved Bot. Add a read-only or writable folder with the system picker. This device remembers the grant for your account and this Bot. Choose Make read-only to stop writes, select the folder again with Add writable folder to upgrade, or choose Revoke access to disconnect it.

Select a UTF-8 text file up to 64 KiB. Ask Bot sends its relative path and contents to the selected model. In a writable folder, preview the complete edit and confirm before writing to the original. If the file changes, reopen it and generate a new preview. Team members and other Bots do not receive the folder grant.

Give the folder a label to distinguish directories with the same name. The label is private to this Bot. Search by filename or relative path, then choose Follow up on this file to include earlier questions and answers with your next request. Up to eight exchanges fit within the context limit. Clear the history or close the file to start fresh.

Open the main file and choose Add reference file to compare it with up to seven other UTF-8 text files in the same folder. Each file can be up to 64 KiB, with 128 KiB for all files together. The model receives the selected relative paths and their contents. Only the main file can be changed. If any file changes, reopen the main file and review the references again. Clear follow-up history before changing the selection.

Open Resources and network in a personal Bot. In builds with Local Apps and dataset management, choose individual app versions and personal cloud datasets. An app update requires a new grant. Datasets start read-only. Enable writes or report review on an editable stored dataset, then confirm each action. Reviewing a report does not publish it. Remove old dataset grants before changing accounts.

Open Bot resource access in the mobile Bots list to find saved grants by Bot name or resource ID. In builds that support these resources, you can also check the installed app version on its details page or the dataset you selected for sharing. Confirm the Bot and resource before revoking access. Making a dataset read-only also turns off report review for this Bot.

The mobile network sandbox is on by default. Add an exact domain or a wildcard such as *.example.org. The wildcard excludes example.org itself. BotResources reads public HTTPS pages without following redirects. Shell, Git and general web tools are unavailable while the sandbox is on. Model connections, MCP servers and explicitly approved apps have their own network settings. Save the Bot and start a new chat to use the new policy.

In Authorized folders, select a folder and choose Start a chat in this workspace. Review or change the draft before sending. This Code chat can list and read supported text files throughout that folder. The model receives the file names and content it reads. Check the original and proposed text before approving a write. If the file changes, read it again. Reopen the chat in Bot history to continue. Revoking or replacing the grant disconnects the folder from that chat.

Bot history groups chats by workspace and initially shows the five most recent chats in each active group. Expand the list or search by title or folder name to find older chats. Start another chat from a folder heading. A label change keeps the history together. Revoking or replacing a grant moves the affected chats to a separate group. A new grant for the same folder does not reconnect them.

In a local Bot chat, the Bot can suggest a folder or another Bot for a task. Choose Review in Bots on the card. You can decline, select an actual folder with the system picker or review a delegation before sending. A write request can be granted read-only access. Pending requests expire after 24 hours or an app restart. Declining blocks the same request for ten minutes.

Open Auto-memory files on the Bot to review, edit or delete Markdown notes in its default project memory folder. If a note changed while open, reopen it before saving. Check the links in MEMORY.md after deleting a note. You can still edit long-term memory separately in the Bot editor.

Each Bot on this device has its own Code project. Open the Bot to start or resume a conversation. Choose Scheduled Tasks to review and edit this Bot’s tasks, or create a new one. Changes take effect when the engine starts again. If another edit was saved first, choose Load latest settings and confirm to discard your draft. Deleting the Bot stops its active incoming and outgoing delegations and removes its profile and saved instructions. The project, files and past conversations stay in Code. Check Scheduled Tasks separately for any tasks you want to stop.

Local Bots stay on this device and use your configured model providers. To use a Bot hosted on a paired computer, switch to Bots → Remote Controllers.

<a id="mobile-host"></a>

## Host a team Bot on a phone

Select a specific model in the local Bot editor. Open Team sharing, choose a team and write a separate role for the team. Review the name and description, select who may use the Bot, set daily limits and confirm model use. Your model account may incur charges.

Stay signed in to handle team text requests. The team role cannot read your personal memory, conversations, workspace files, package skills or bound resources. After editing the local Bot, review and republish the team configuration. Pause or revoke sharing before deleting the Bot.

To answer without a direct request, enable automatic replies in Team sharing, set a daily UTC limit and publish. Enable the Bot in each team conversation too. Direct calls take priority over quiet hours, cooldown and keywords. Group replies must win the service selection. Friend sharing does not offer automatic replies.

For rules only, leave the decision instructions blank and the Decision service unset. To score messages that did not match a rule, choose OpenAI Decisions or Jev · TypeSafe, save the key on this device and republish. The service receives the current message, conversation type and up to 1,000 UTF-16 units of instructions. Removing the key stops new calls immediately. If scoring fails, groups stay silent and direct messages can still receive a reply.

Without a separate service, filling in the instructions uses the hosted model for scoring. By default, scores below 0.30 skip the reply and scores from 0.30 to below 0.75 count as uncertain. You can require review for uncertain replies or all replies, including direct requests.

To attach speech to team replies, save a system or offline voice in Bot voice, enable Generate voice messages for team replies in Team sharing and publish. Follow settings covers supported voice turns. Read aloud also covers text. The host uses the final published text in channels and Bot DMs after any review. Replies with unsupported attachments stay text only. Unavailable voices, generation errors and audio over 60 seconds leave the text intact.

To allow replies while you use other apps, enable Background hosting in Team sharing for this publication. It is off by default and needs fresh approval after republishing. It uses battery, data and your model account. Android and iOS decide when the app may run. If the device is locked or a reply is late, unlock it and open the app.

On iPhone you can turn off background hosting for this Bot across all teams from Team sharing, even when offline. If a publication request is interrupted, refresh that team to check its status before trying again.

In Team sharing or while sharing with a friend, open Shared references and skills. Supply each required package reference separately. Type the text or load a UTF-8 file and review its contents. Personal references and private skills are never filled in automatically.

Add references to provide read-only context. Shared skills become instructions for the model. Replies may reveal either to the selected audience. Each item can be up to 16 KiB, with a maximum of 49 items and 64 KiB in total. The role and skill instructions together must fit in 64 KiB. Edit or remove a copy and republish to change access. Previously sent messages remain.

To investigate a reply or a silence, open the team where this device published the Bot. Choose Auto-reply log in Team sharing. Refresh or load older decisions to check the outcome, reason and any score. Access ends if you lose the maintainer role.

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

Before confirming a new task, attach files, select a folder on the device or select individual files from the requesting workspace. Remove anything the receiving Bot should not see. Sending authorizes a copy in the receiving workspace under inbox. The original folder stays private. You can send up to 16 files, 32 MiB each and 64 MiB total. The recipient model sees UTF-8 text up to 64 KiB per file and the paths and sizes of other files. The request must fit in 256 KiB. The reply may quote that text. Copies remain even if you cancel the model call.

After a reply, choose Return files to review a separate one-time write. Keep or remove reply.md and choose any other files from the receiving Bot’s workspace. Approving creates a new inbox folder in the requesting Bot’s workspace. No originals change and no model runs again.

Save questions, replies and summaries on this device to continue later. Open Saved delegations to read or delete a record. You can resume if both Bot versions and access still match. New turns require another save. Closing the panel clears unsaved turns.

Choose Confirm and run in task list to continue browsing Bots during a delegation. Open Delegated tasks on either Bot to see sent and received requests, attachments, progress and replies, or stop a running task. Only the sender can reopen the reply to retry a missing summary, return files or save the conversation.

The task list holds the latest 32 entries in memory for this account. Keep the app in the foreground. Each task has five minutes and a Bot can participate in only one listed task at a time. A changed Bot or revoked access invalidates its entries. Canceling a task leaves any files already copied in place.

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
