# Datasets

Create a Dataset, share it into a conversation with fixed, latest or editable access, connect a data source and bind data to apps, pages, Bots and tasks.

<a id="personal-data"></a>

## Create a Dataset and add records

1. On Desktop open Datasets in the Apps rail, or choose Datasets in the Chat top bar. Your datasets are listed under LingXi Cloud. Choose New dataset and enter a Name.
2. Create from Fields: add up to 64 fields, each with a name, a Type and Required. Or create from a CSV file: the first line holds the field names, the types are guessed from the rows and can be changed before you choose Create dataset, which then imports up to 5,000 rows at a time. If the import stops, retry to finish it.
3. Use the schema from the latest reply: when the latest assistant reply in Chat contains one JSON Schema block, opening Datasets from the Chat top bar offers this choice in New dataset and fills in the fields. Properties that are not simple text, number, yes-or-no or date fields are kept as Custom fields.
4. Open the Records tab to Add record or to edit a row; saving sends only the fields you changed. In Web Chat turn on Dataset beside the composer, or attach one of My datasets; the assistant’s create, write and read requests wait for your approval.

<a id="dataset-workspace"></a>

## Work with a Dataset

- Records: browse records page by page, add, edit or Archive them. An archived record leaves the list and keeps its history.
- Structure: rename fields, add fields and change which are Required, then Apply. A change that only widens the structure is applied as a new structure version. A change that rewrites stored records, such as removing a field, first needs Check records, then Update structure; if any record does not fit, nothing is changed, and an unfinished update can be continued or dismissed.
- Activity: Show activity lists record changes from the last 30 days, newest first. Older changes expire.
- Share: pick a Team and a conversation, then Share data as below.
- Pages: publish an interactive page that shows this Dataset to a conversation the Dataset was shared to.
- Delete removes the Dataset and its records from your account and from every conversation it was shared in.

<a id="share-data"></a>

## Share data into a conversation

1. In the team conversation choose Add data and pick a Data location: My datasets, Team datasets or Shared in this conversation. Or open the Dataset’s Share tab and choose the Team and conversation.
2. Choose Access: Use fixed version shares one immutable snapshot, See latest shares read-only current records, and Edit together lets the audience read and write. Narrow Visible fields and optional Partitions.
3. Check Share with … and choose Share data.

Revoking access or leaving the team affects later reads only. What people already saw or exported stays with them. A record card shared before Datasets moved to the new service is now a pinned share of that one record: it opens exactly that record, not the whole Dataset.

<a id="conversation-data"></a>

## Open shared data in a conversation

A shared Dataset appears in the conversation as a card. Choose Open latest data or Open fixed data, move between Next page and Previous page, Refresh, and Show activity to read its recent changes. With Edit together, Edit record changes the editable fields and Save record stores them; if a save reports that the record changed, load the latest revision and save again.

<a id="data-sources"></a>

## Connect a database or file

On Desktop open Datasets → Data sources (or New dataset → Databases or Files → Set up data source), choose the host configuration and Test and preview. Set Private preview permissions for who may request a preview and which fields, then Prepare report to publish a reviewed, versioned report into a conversation. MySQL, PostgreSQL, SQLite, MongoDB, Redis, CSV and JSON are read on the owner’s Mac with read-only credentials from Keychain; raw rows and connection details stay there. Disable and revoke ends later reads.

<a id="bindings"></a>

## Use a Dataset in apps, pages, Bots and tasks

- Local App: the app declares a data binding. On Desktop open Apps → the app’s details panel → Data bindings and enter the Dataset ID, the share grant and, for read access, an optional fixed snapshot.
- Interactive page: from a visualization choose Publish interactive page, pick the conversation and its Dataset share, then review the code, assets and permitted actions before publishing.
- Shared Bot: the maintainer opens Bot Dataset permission in the conversation, enters the Dataset ID and task plan and chooses Review plan. It applies to the current published Bot in that conversation and can be revoked there.
- Scheduled task: open the task in Scheduled, choose Bind Dataset, enter the Dataset ID and task plan and review it.

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app)

- lingxi-app/packages/teams/DatasetsWorkspace.tsx — Unpublished source (4bc8d642fcc2deaa66c762b4163d063b0896b09c)
- lingxi-app/packages/teams/dataset-workspace-model.ts — Unpublished source (4bc8d642fcc2deaa66c762b4163d063b0896b09c)
- lingxi-app/packages/teams/DatasetActivity.tsx — Unpublished source (4bc8d642fcc2deaa66c762b4163d063b0896b09c)
- lingxi-app/packages/teams/DatasetConversation.tsx — Unpublished source (4bc8d642fcc2deaa66c762b4163d063b0896b09c)
- [lingxi-app/packages/teams/DatasetPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/f782f22fab0f137e1206ef8314a2b25e3a225a34/packages/teams/DatasetPage.tsx) — Committed source (f782f22fab0f137e1206ef8314a2b25e3a225a34)
- [lingxi-app/packages/teams/BotDatasetTaskSettings.tsx](https://github.com/lingxi-coder/lingxi-app/blob/7fecdf10d044c94cbebbcbb4511ebede0c3c97ed/packages/teams/BotDatasetTaskSettings.tsx) — Committed source (7fecdf10d044c94cbebbcbb4511ebede0c3c97ed)
- lingxi-app/apps/electron/src/renderer/components/LocalAppDatasets.tsx — Unpublished source (4bc8d642fcc2deaa66c762b4163d063b0896b09c)
- [lingxi-app/apps/electron/src/renderer/components/DesktopDataSources.tsx](https://github.com/lingxi-coder/lingxi-app/blob/0cc2502e48437c626d912745c5d913976fd42eea/apps/electron/src/renderer/components/DesktopDataSources.tsx) — Committed source (0cc2502e48437c626d912745c5d913976fd42eea)
- [lingxi-app/apps/electron/src/renderer/components/LocalAppDataSettings.tsx](https://github.com/lingxi-coder/lingxi-app/blob/7fecdf10d044c94cbebbcbb4511ebede0c3c97ed/apps/electron/src/renderer/components/LocalAppDataSettings.tsx) — Committed source (7fecdf10d044c94cbebbcbb4511ebede0c3c97ed)

- lingxi-app: HEAD 4bc8d642fcc2deaa66c762b4163d063b0896b09c; Referenced input fingerprint sha256:8712b07fbe3f49f3c345222696c9652f0839a9af34f5f4b48fc36619138b8fcf

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
