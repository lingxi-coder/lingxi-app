# Datasets

Create a Dataset, share it into a conversation with fixed, latest or editable access, connect a data source and bind data to apps, pages, Bots and tasks.

<a id="personal-data"></a>

## Create a Dataset and add records

1. On Desktop open Datasets in the Apps rail, or choose Datasets in the Chat top bar. Your datasets are listed under LingXi Cloud. Choose New dataset and enter a Name.
2. Create from Fields: add up to 64 fields, each with a name, a Type and Required. Or create from a CSV file: the first line holds the field names, the types are guessed from the rows and can be changed before you choose Create dataset, which then imports up to 5,000 rows at a time. If the import stops, retry to finish it.
3. Use the schema from the latest reply: when the latest assistant reply in Chat contains one JSON Schema block, opening Datasets from the Chat top bar offers this choice in New dataset and fills in the fields. Properties that are not simple text, number, yes-or-no or date fields are kept as Custom fields.
4. Open the Records tab to Add record or to edit a row; saving sends only the fields you changed. In Web Chat turn on Dataset beside the composer, or attach one of My datasets; the assistant looks up and reads your data at once, and each dataset it creates or record it writes waits for your approval.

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

<a id="data-providers"></a>

## Connect a database or folder

Open Datasets → Add provider (on Web and on Desktop). On Desktop first choose where the credential is kept: Only this Mac, or LingXi Cloud (works when your Mac is off); Web offers LingXi Cloud only. Then choose the Type, a Name and the connection fields, and Save. Only this Mac covers PostgreSQL, MySQL, SQLite, MongoDB, Redis, Files and Object storage; the passwords and keys are kept in Keychain on this Mac, and reads work while this Mac is on. On the provider’s page use Test connection, Edit or Remove. Expand the provider in the sidebar to see its tables; a table page shows its columns and a Records preview with Filter and Sort by.

LingXi Cloud runs PostgreSQL, MySQL, MongoDB, Redis and Object storage for you. Object storage is any S3-compatible service, such as S3, R2, Google Cloud Storage with HMAC keys, OSS or COS, and its CSV, JSON, JSONL and Excel files are tables. It connects from the internet over TLS, which is always on, and only to public addresses, so the database must accept connections from any IP address; private, local and cloud-metadata addresses are refused. The credential is sent once and stored encrypted: afterwards the provider’s page shows only where it connects (the host and user, or the bucket) and Credential set, never the credential. Use Replace credential for a new password or key, Change connection to edit the connection and keep the credential, Test connection, Turn off or Turn on, and Remove.

On a table page choose New live dataset, pick Columns to show, Key columns and an optional partition column, then Create live dataset. Rows stay in the database. A dataset of a provider on a Mac is read through the owner’s Mac, which must be awake with LingXi open, and members on Web and phones see Open on LingXi Desktop. A dataset of a LingXi Cloud provider is read by LingXi Cloud itself, so the owner and the members read it on Web, Desktop and phones even when the owner’s Mac is off; a table of a LingXi Cloud provider shows its columns, and its records appear once it is a live dataset. A live dataset is shared for reading only, and a share ends the next time it is read after it is revoked.

To publish a report, the owner opens the live dataset’s Report tab, chooses Group by, the partition column, the metric and the conversation, then Publish report. For a provider on a Mac, do it on the Mac that holds the data source: that Mac computes and signs the aggregate, and raw rows and connection details never leave it. For a LingXi Cloud provider, do it on Web or Desktop: LingXi Cloud computes the aggregate itself, and neither rows nor the credential are in the report.

<a id="agent-data"></a>

## Let the Agent query and update your data

- In a Desktop session, and in its scheduled tasks, the Agent sees your data sources, their tables and columns, and your datasets, and runs structured queries on them: filters, sorting, grouping with totals, and pages of up to 50 rows. It reads with your access and needs no approval, also in Plan mode.
- The Agent can save a record of a LingXi Cloud dataset, replacing it or changing some fields. Each write asks for your approval, unless you allowed writes to that dataset in the permission prompt.
- In Web Chat with Dataset turned on, the assistant has the same tools for data in LingXi Cloud; data sources and live datasets on a Mac are not available there.
- A Team Bot only reads the reports shared into its conversation and, when the share allows it, opens a review case for one group of a report. Local App Agents do not get these tools.
- Every query and write an Agent makes appears in the dataset’s Activity as Agent activity, visible to you for 90 days.

<a id="bindings"></a>

## Use a Dataset in apps, pages, Bots and tasks

- Local App: the app declares a data binding. On Desktop open Apps → the app’s details panel → Data bindings and enter the Dataset ID, the share grant and, for read access, an optional fixed snapshot.
- Interactive page: from a visualization choose Publish interactive page, pick the conversation and its Dataset share, then review the code, assets and permitted actions before publishing.
- Shared Bot: the maintainer opens Bot Dataset permission in the conversation, enters the Dataset ID and task plan and chooses Review plan. It applies to the current published Bot in that conversation and can be revoked there.
- Scheduled task: open the task in Scheduled, choose Bind Dataset, enter the Dataset ID and task plan and review it.

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/packages/teams/DatasetsWorkspace.tsx](https://github.com/lingxi-coder/lingxi-app/blob/8d01e28f18ff59f8e511061606503032ef08cf45/packages/teams/DatasetsWorkspace.tsx) — Committed source (8d01e28f18ff59f8e511061606503032ef08cf45)
- [lingxi-app/packages/teams/dataset-workspace-model.ts](https://github.com/lingxi-coder/lingxi-app/blob/8d01e28f18ff59f8e511061606503032ef08cf45/packages/teams/dataset-workspace-model.ts) — Committed source (8d01e28f18ff59f8e511061606503032ef08cf45)
- [lingxi-app/packages/teams/DatasetActivity.tsx](https://github.com/lingxi-coder/lingxi-app/blob/8d01e28f18ff59f8e511061606503032ef08cf45/packages/teams/DatasetActivity.tsx) — Committed source (8d01e28f18ff59f8e511061606503032ef08cf45)
- [lingxi-app/packages/teams/DatasetConversation.tsx](https://github.com/lingxi-coder/lingxi-app/blob/8d01e28f18ff59f8e511061606503032ef08cf45/packages/teams/DatasetConversation.tsx) — Committed source (8d01e28f18ff59f8e511061606503032ef08cf45)
- [lingxi-app/packages/teams/DatasetPage.tsx](https://github.com/lingxi-coder/lingxi-app/blob/8d01e28f18ff59f8e511061606503032ef08cf45/packages/teams/DatasetPage.tsx) — Committed source (8d01e28f18ff59f8e511061606503032ef08cf45)
- [lingxi-app/packages/teams/BotDatasetTaskSettings.tsx](https://github.com/lingxi-coder/lingxi-app/blob/8d01e28f18ff59f8e511061606503032ef08cf45/packages/teams/BotDatasetTaskSettings.tsx) — Committed source (8d01e28f18ff59f8e511061606503032ef08cf45)
- [lingxi-app/apps/electron/src/renderer/components/LocalAppDatasets.tsx](https://github.com/lingxi-coder/lingxi-app/blob/8d01e28f18ff59f8e511061606503032ef08cf45/apps/electron/src/renderer/components/LocalAppDatasets.tsx) — Committed source (8d01e28f18ff59f8e511061606503032ef08cf45)
- [lingxi-app/apps/electron/src/renderer/components/LocalAppDataSettings.tsx](https://github.com/lingxi-coder/lingxi-app/blob/8d01e28f18ff59f8e511061606503032ef08cf45/apps/electron/src/renderer/components/LocalAppDataSettings.tsx) — Committed source (8d01e28f18ff59f8e511061606503032ef08cf45)

- lingxi-app: HEAD 8d01e28f18ff59f8e511061606503032ef08cf45; Referenced input fingerprint sha256:323278cf65c9b6f73f46b2fe8c01f1f6c844ed0b446afe948231ad54add91bef

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
