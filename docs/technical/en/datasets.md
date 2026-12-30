# Cloud tables in conversations

Keep a record with a shared Bot, approve a table in a team channel and edit a Visualize card. Access follows the conversation and the table.

<a id="find-tables"></a>

## Find existing cloud tables

Open the original conversation and look for its table cards. Data permissions in conversation details lists grants for this chat. A shared Bot can list only its authorized tables in this conversation. An empty result tells you nothing about other conversations.

Public builds have no account-wide Dataset browser. If you know the Bot or team, open that chat with the same account. Ask the current owner to review your access if a card is unavailable.

- [Check table access](datasets.md#share-data)

<a id="default-tables"></a>

## Does a new account have default tables?

A new personal account has no default cloud tables. Your team may already have shared tables. Check the original channel and your access before asking a Bot to create anything.

- [Find existing tables](datasets.md#find-tables)

<a id="personal-data"></a>

## Start a personal table in a Bot DM

1. Open a private conversation with a shared Bot that has conversation data enabled. Try “Track lunch expenses here. Start with noodles, 32.”
2. Review the table name, fields and optional first row. Approve only if they match your request. The table belongs to you, even when someone else runs the Bot.
3. Wait for the table card to appear. Ask the same Bot in this conversation to read the total. A pending request means the save is still unconfirmed.

- [Find a shared Bot](bots.md#audience)

This workflow requires an enabled shared Bot DM or team channel. An ordinary group, a chat with a friend or a paired device alone does not grant table access.

<a id="team-approval"></a>

## Approve each table in a team channel

1. A channel member asks a participating Bot to create a table. State the purpose, columns and any first record in the request.
2. The current team owner reviews each proposal. The owner must be in the target channel and able to post. A channel admin or Bot maintainer cannot approve on the owner’s behalf.
3. Choose View only (the default) or Edit together for this table, then approve. The team owns the table. Shared editing lets authorized members add records and change one another’s rows.

- [Manage access](datasets.md#share-data)

<a id="conversation-data"></a>

## Add or change a record

1. On the card, select Add record and enter Coffee, 18. Review the form and choose Save once. The total becomes 50 after the change is confirmed. Typing alone never writes a record.
2. Ask the Bot to change lunch from 32 to 35. Check the proposed row and amount, then confirm. Bot writes always need the requesting editor’s approval, even on an editable table. The new total is 53.
3. On the card, choose Edit record for coffee, change 18 to 20 and save. Reopen the card. The two records now total 55.

If a save is unconfirmed, retry that submission. If someone changed the row, compare the latest value with your draft before saving again. Do not ask the Bot to create a duplicate row.

<a id="share-data"></a>

## Review or stop sharing a table

- After the Bot replies, the designated reviewer can approve or decline in the conversation. Open Data permissions in conversation details for pending requests and active grants. The card menu shows only that binding.
- If a permission change is interrupted, retry that change or stop sharing. If the audience or owner has changed, the current owner must confirm access for the current participants again or stop sharing. A failed change alone does not confirm revocation.
- The owner can change this table’s access or choose Stop sharing. The affected card loses access. Records and independent grants are retained. Use the newly authorized card after a change.
- Leaving removes access for that person. Other authorized members keep the team table. New and returning members do not automatically gain access. After a membership change or ownership transfer, the current owner checks the audience before reauthorizing current channel participants.

<a id="bindings"></a>

## Use a table in Visualize

The first approved table card is linked to the cloud table. A personal chart preview has no shared binding. A card sent to another audience needs permission in that destination.

A fixed snapshot stays fixed. View only can follow current records. Editing needs an active edit grant, and adding a row also requires insert permission. When access ends, close the stale view and check Data permissions.

- [Card API and Save behavior](runtime-visualization.md#conversation-cards)

<a id="agent-data"></a>

## What a shared Bot can do

When the task offers TeamDataset, the Bot can list and query only tables bound to it in this conversation. It can propose a table, an insert or a change to a specific record. Approval is separate for each proposal. Requests normally expire after 24 hours.

A Bot can have access to a report or scheduled task without access to the underlying table. If no proposal appears, check the Bot, the conversation and whether the service has enabled data tools there.

<a id="dataset-workspace"></a>

## Where is the Datasets tab?

Public builds on Desktop, Web, iOS and Android hide the standalone Dataset manager. Reopen the conversation that contains your card. The permissions panel lists that conversation’s grants, not an account-wide catalog.

<a id="data-providers"></a>

## Local sources and read-only cards

Public builds disable local connections and keep their configuration and data. A live external table or fixed snapshot cannot accept a new row from a card. A card requiring a Local App action remains view-only. Pairing another device cannot change that restriction.

- [Local App availability](local-apps.md#publish-local)

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/packages/teams/ConversationData.tsx](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/packages/teams/ConversationData.tsx) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/packages/teams/VisualizationMessage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/packages/teams/VisualizationMessage.tsx) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/packages/teams/releaseFeatures.ts](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/packages/teams/releaseFeatures.ts) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/firebase/src/conversation-data.mjs](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/firebase/src/conversation-data.mjs) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/firebase/src/shared-bots.mjs](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/firebase/src/shared-bots.mjs) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/resources/team-visualization/guest.js](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/resources/team-visualization/guest.js) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/ios/native/Sources/Teams/TeamDataPermissions.swift](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/ios/native/Sources/Teams/TeamDataPermissions.swift) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [lingxi-app/apps/android/native/app/src/main/java/com/lingxi/code/teams/TeamDataPermissions.kt](https://github.com/lingxi-coder/lingxi-app/blob/cbdc6314301a1bbfeb6a3198c8043b5849144216/apps/android/native/app/src/main/java/com/lingxi/code/teams/TeamDataPermissions.kt) — Committed source (cbdc6314301a1bbfeb6a3198c8043b5849144216)
- [harness-runtime/crates/tools/data/src/team_dataset.rs](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/tools/data/src/team_dataset.rs) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)
- [harness-runtime/crates/visualization/assets/skill/SKILL.md](https://github.com/lingxi-coder/harness-runtime/blob/9ca485d48fd28ce33f31a64bfe6ebf273e814b18/crates/visualization/assets/skill/SKILL.md) — Committed source (9ca485d48fd28ce33f31a64bfe6ebf273e814b18)

- lingxi-app: HEAD cbdc6314301a1bbfeb6a3198c8043b5849144216; Referenced input fingerprint sha256:bd3c78f949462a5adbd025ee1dbd941db4f28bfee5404eedd925a6d53897a607
- harness-runtime: HEAD 9ca485d48fd28ce33f31a64bfe6ebf273e814b18; Referenced input fingerprint sha256:e4b2c853abb2109e8d1b76cf85d94139da192de9a2998aa359bbddb90abf730b; Product pin 9ca485d48fd28ce33f31a64bfe6ebf273e814b18

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
