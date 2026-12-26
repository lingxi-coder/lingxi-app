# LingXi Data API: Dataset protocol 5 on Cloud Run

The Data API is the `lingxi-data` Core binary, running alone on Cloud Run as `lingxi-data dataset-service`. It listens on `$PORT` behind managed TLS, verifies each caller's Firebase ID token itself and reads and writes the default Firestore database with the attached workload identity. There is no Node adapter, no private TLS loopback and no actor file. `teamsApi` forwards to it; nothing else is in the image.

## What `teamsApi` forwards

`POST /v1/teams/datasets` (`src/dataset-product.mjs`) forwards every command except `share`, `page` and `render` to Core's `POST /v2/datasets` at protocol 5, with the caller's own bearer token. Core authenticates and authorizes; the gateway adds no permission and drops no field. `src/dataset-resource.mjs` (generated) pins the protocol and the contract hash, and each replica is checked against `GET /v2/contract` before it is used.

| Commands | Request shape | Timeout to Core |
|---|---|---|
| `registerProvider`, `updateProvider`, `removeProvider` | `dataset: ""`, no `via`, request `operation` required; `registerProvider` names its `plane` | 30 s |
| `listProviders` | `dataset: ""`, no `via`; Core answers only the caller's providers (a cloud provider's view adds `connection`, `secretSet`, `hint`) | 30 s |
| `checkProvider`, `discoverProvider`, `describeTable` | `dataset: ""`; owner only, cloud plane only | 30 s |
| `openLive` | `dataset`, `via`; Core checks the requester's read access and the provider's heartbeat; desktop plane | 30 s |
| `queryLive` | `dataset`, `via?`, no `operation`; any reader of a cloud live dataset | 30 s |
| `captureReport` | `dataset`, `operation`; owner of a cloud live dataset | 30 s |
| `liveHost` | `dataset: ""`; the host long-polls up to 20 s | **25 s** (only this command) |
| `liveAnswer`, `liveStatus`, `liveClose` | `dataset: ""` | 30 s |
| `create` with `backing` and `mode` | as any dataset command | 30 s |
| `query`, `put`, `patch`, `queryLive` with `agent` | the request's optional `agent: {kind, id}` (`session`, `app`, `task`, `bot`, `chat`) labels an Agent call; Core records it in `datasetV2/{dataset}/agentAudit` | 30 s |
| `agentAudit` | `dataset`, `agent`, `{digest, rows}`; the owner's Desktop records a query its own host answered for a desktop-plane live dataset | 30 s |
| `agentActivity` | `dataset`, `{after?, limit?}` (1 to 50); owner only, newest first | 30 s |

Core's refusals keep their own code and status in the answer; every other refusal maps by status as before (`403` is `DATA_ACCESS_REQUIRED`, `429` is `DATA_QUOTA`, `503` is `DATA_UNAVAILABLE`). The kept codes are `PROVIDER_OFFLINE` 503, `LIVE_GRANT_CHANGED`, `PROVIDER_IN_USE`, `LIVE_DATASET`, `NOT_LIVE_DATASET`, `LIVE_PARTITION_UNAVAILABLE`, `PROVIDER_ADDRESS` 422, `PROVIDER_CREDENTIAL` 422, `PROVIDER_DISABLED` 409, `PROVIDER_BUSY` 429, `PROVIDER_PLANE` 400, `USE_OPEN_LIVE`, `USE_QUERY_LIVE`, `USE_PREPARE_CAPTURE`, `USE_CAPTURE_REPORT`, the lowercase query codes (`invalid_query`, `limit_exceeded`, `projection_exceeds_grant`, `unsupported_by_provider`, `partition_empty`, `scan_budget_exceeded`, all 422) and `provider_unavailable` 502. `teamsApi` allows a request 60 s, above both budgets.

A `registerProvider` or `updateProvider` of a cloud provider carries the credential in clear text, once. The request limit for `/v1/teams/datasets` is 128 KiB, and Core's is the same; the largest secret (a Mongo URI with several hosts, or an objects key pair) is a few KiB. The gateway forwards the body as it is and never logs it: neither it nor Core's reply is put in a log line or an error (`test/dataset-providers.test.mjs` captures every console and stdout write while a failing `registerProvider` runs). An unhandled error logs only its class, its gRPC status and the path (`teams.unhandled`). Do not turn on request-body logging for `teamsApi` or `product-data`.

`dataProviders/**`, `dataProviderSecrets/**` and `datasetV2LiveSessions/**` are written only by Core. The default database rules deny clients every read and write on all three, and name `dataProviderSecrets/{id}` and `dataProviders/{p}/dataProviderAudit/{id}` on their own (`infra/firebase/firestore.default.rules`, tested in `apps/firebase/test/teams.rules.emulator.test.mjs`).

## Bot report review

A running Team Bot task reads a report through the same gateway: `POST /v1/teams/datasets` with `{ "action": "botDataOffers" | "botDataOperation", ... }` (`src/bot-report-data.mjs`). The product checks the running task (host, deployment, permit, Bot scope and Chat narrowing), then calls Core with the host user's token: `discover` for the task's conversation finds the report shares, and `openReport` reads one through its share. A report shared with a different projection per reader is never offered. `openReportReview` first checks that the report holds the group, then records an idempotent case under `teams/{team}/dataBotOperations`. There are no Bot dataset grants.

## Build and deploy

`deploy/core-revision.txt` holds the Core commit to ship. It must be the commit whose `/v2/contract` hash equals `DATA_CONTRACT_SHA256` in `src/dataset-resource.mjs`.

```sh
sh apps/firebase/deploy/prepare-product-data-build.sh /path/to/lingxi-data /path/to/new-context
gcloud builds submit /path/to/new-context --project "$project" --region us-central1 \
  --config apps/firebase/deploy/product-data.cloudbuild.yaml --substitutions "_IMAGE=$image" --timeout=35m
```

Use a tagged Artifact Registry image in the build project. Only the trusted release builder should have write access to that repository. The first successful build also pushes a private `<image-name>-deps:linux-amd64-<hash>` image containing the pinned Rust toolchain and compiled dependencies. The cache key covers the Dockerfile and both Cargo manifests. Subsequent builds import those layers through BuildKit and compile the archived Core source offline. Check the plain build log for a cached dependency step and a new Core compilation after a source change. Never deploy the dependency image.

Deploy the verified image digest to a private Cloud Run service in the Firebase project's region. The image command is `lingxi-data dataset-service` and the environment is:

| Variable | Value |
|---|---|
| `LINGXI_DATA_PROJECT` | the Firebase project ID |
| `LINGXI_FIREBASE_WEB_KEY` | that project's Firebase web API key |
| `LINGXI_DATA_VAULT_KEYRING` | `/vault/keyring`, the mounted keyring file (next section); the service does not start without it |
| `PORT` | set by Cloud Run |

The runtime identity needs Firestore read/write on the default database and Firebase Authentication Viewer (revoked and disabled accounts). Grant Cloud Run Invoker to the Teams API runtime identity. Remove the old variables `LINGXI_DATA_FIREBASE_API_KEY`, `LINGXI_DATA_PREVIEW_KEY` and `LINGXI_DATA_RULES` from the service.

## Vault keyring for cloud providers

Cloud providers keep their credential sealed in `dataProviderSecrets/{id}` (AES-256-GCM, one data key per credential, itself sealed under a master key). The master keys live in their own Secret Manager secret, `lingxi-data-vault-keyring`, apart from the LLM key vault's `provider-vault-key`, and are mounted as a file into `product-data` only. The file is `{"current":"k1","keys":{"k1":"<base64 of 32 bytes>"}}`.

Create it with one random 32-byte key. The key goes from the generator into `gcloud` through a pipe and is never printed or written to disk (do not add `set -x`):

```sh
project=...                       # the Firebase project ID
python3 -I - <<'PY' | gcloud secrets create lingxi-data-vault-keyring --project "$project" --replication-policy=automatic --data-file=-
import base64, json, os
print(json.dumps({"current": "k1", "keys": {"k1": base64.b64encode(os.urandom(32)).decode()}}))
PY
```

Grant the runtime service account of `product-data` access to this secret and nothing wider:

```sh
gcloud secrets add-iam-policy-binding lingxi-data-vault-keyring --project "$project" \
  --member "serviceAccount:$PRODUCT_DATA_RUNTIME_SA" --role roles/secretmanager.secretAccessor
```

Mount it as a file and point the service at it when deploying the image:

```sh
gcloud run deploy product-data --project "$project" --region us-central1 --image "$image" \
  --set-secrets=/vault/keyring=lingxi-data-vault-keyring:latest \
  --update-env-vars LINGXI_DATA_VAULT_KEYRING=/vault/keyring
```

Core reads the file once at start. It refuses a symbolic link, a file over 8 KiB and a file that group or others can write; the Secret Manager mode (0444) is accepted.

**Rotation.** Add a key, never replace one: read the latest version, add `"k2"` with a new random 32-byte key under `keys`, set `current` to `"k2"`, and add the result as a new secret version (again through pipes, nothing printed). Then deploy a new `product-data` revision, because the file is read at start. New credentials are sealed under `k2`; the old kids stay in the file so every credential sealed under them still opens. Remove a kid only after no `dataProviderSecrets` document names it. Losing the secret makes every cloud provider's credential unreadable (`PROVIDER_CREDENTIAL`); the owners must enter them again.

`teamsApi` environment (`.env.<project>` and `src/index.mjs`):

| Name | Needed for |
|---|---|
| `LINGXI_DATASET_ORIGIN` | the Data API origin; without it `/v1/teams/datasets`, pages, captures, runs, Bot report review and the Web agent are off |
| `LINGXI_DATASET_PRIVATE_RUN=1` | calls the Cloud Run service with the workload identity (`dataset-cloud-run.mjs`); the origin must be a `*.run.app` HTTPS origin without port |
| `LINGXI_DATASET_PAGES_BUCKET` | dataset pages and Team visualizations |
| `LINGXI_DATASET_BROWSER_ORIGIN` | the dataset browser bridge; unset keeps it off |
| `LINGXI_DATASET_RENDER_ORIGIN` and secret `LINGXI_DATASET_RENDER_KEY` | page rendering; the secret is declared only when the origin is set, so create it first |
| `LINGXI_TEAM_VISUALIZATION_CHANNELS` | Comma-separated approved `teamId/conversationId` pairs, including Bot DMs. Use `*` only for an intentional rollout to all conversations. |
| `LINGXI_CONVERSATION_DATA` | Shared Bot data proposals and queries require an origin, a pages bucket and an approved conversation. Set to `0` to stop new calls and approvals. Revocation remains available. |
| `LINGXI_DATASET_WEB_AGENT` (`llmApi`) | Enabled with the Data API origin. Set to `0` to disable the personal Web chat agent. Uses `provider-vault-key`. |
| `LINGXI_INTERNAL_BUILD` | Keep unset for public releases. Local App visualization actions require an internal deployment or emulator and a matching pinned policy. |

`LINGXI_DATA_PRODUCT_ORIGIN` and `LINGXI_DATA_PRODUCT_PRIVATE_RUN` are no longer read: remove them. `POST /v1/teams/data` no longer exists.

## Firestore

- The [conversation data release checklist](../../../docs/CONVERSATION_DATA_RELEASE.md) covers the deployment order. Configure TTL on `expiresAt` for the `datasetV2BotReads`, `datasetBotProposals` and `datasetAccessChanges` collection groups. The API validates deadlines itself. Only completed access changes receive an expiry. Conversation bindings remain until revoked.

- TTL on the collection-group field `datasetV2LiveSessions.expiresAt` (a session lasts 300 s). The existing TTL on `datasetV2Operations.expiresAt` also reclaims provider receipts.
- TTL on the collection-group field `dataProviderAudit.expiresAt`: every register, credential replacement, connection change, check and remove of a cloud provider writes `dataProviders/{p}/dataProviderAudit/{id}` for 90 days. Create it before the new image serves, with `gcloud firestore fields ttls update expiresAt --collection-group=dataProviderAudit --enable-ttl --project "$project"`, and wait for it to be `ACTIVE`.
- TTL on the collection-group field `agentAudit.expiresAt`: every Agent query or write writes `datasetV2/{dataset}/agentAudit/{id}` for 90 days. Create it before the protocol 5 image serves, with `gcloud firestore fields ttls update expiresAt --collection-group=agentAudit --enable-ttl --project "$project"`, and wait for it to be `ACTIVE`. No composite index: the activity page is ordered by document name.
- New collections `dataProviderSecrets/{provider}` (the sealed credential: `owner`, `kid`, `dek`, `data`, `hint`, `updatedAt`) and `dataProviderAudit`; no composite index.
- No new composite index: provider and session queries are equality filters ordered by document name, served by the automatic single-field indexes. The two v2 composite indexes (`heads`, `datasetRenderPending`) are in `infra/firebase/firestore.teams.indexes.json`. Create indexes one at a time with gcloud and wait for `READY`. Never run `firebase deploy --only firestore:indexes --force`.
- The collections of the removed v1 sources and receipts (`lingxiManagedDataSources`, `lingxiDataSourceBindings`, `lingxiDataPersonalSessions`, `lingxiDataPreviewSessions`, `lingxiDataPreviewLeases`, `lingxiDataReceipts`, `lingxiReportSeries`, `lingxiDataBindings`) are empty in production and nothing reads them.

## Order and rollback

Every production step needs the owner's explicit approval.

1. Rehearse on the staging project `lingxi-dataset-v2-stg-261119`.
2. **Secret.** Create `lingxi-data-vault-keyring`, grant the `product-data` runtime account `secretAccessor` on it, and create the `dataProviderAudit` TTL (sections above).
3. **Cutover data.** Core (contract v4) rejects a `dataProviders` document that has no `plane`, so every provider written before D2 needs `plane: "desktop"` before the new image serves. Count them with the read-only script, then back-fill (both scripts live in the Data-provider worktree directory, outside this repository, and use Application Default Credentials):
   ```sh
   node ../count-d2-providers.mjs --project "$project"            # "with no plane" is the number to back-fill
   node ../backfill-d2-provider-plane.mjs --project "$project"    # dry run: lists what it would set, writes nothing
   node ../backfill-d2-provider-plane.mjs --project "$project" --apply   # only with explicit approval
   ```
   The script sets only `plane: "desktop"` (every earlier provider has a `hostKey`), guards each write with the document's last update time, leaves `version` alone, and skips and reports any document that does not look like a desktop provider. The image still running (protocol 3) ignores the extra field, so the back-fill can come first and a rollback needs nothing undone for desktop providers. Run the count again: it must show 0.
4. **product-data.** Deploy the Data API image (contract v4, keyring mounted), then check `GET /v2/contract` through the public path.
5. **teamsApi.** Deploy it (protocol 4 and the new contract hash). Deploy the Firestore rules that name the two new denials only after confirming no other session's unpublished rule change would go out with them; `firebase deploy --only firestore:rules` publishes the whole file.
6. **Hosting, and the signed Desktop package at the same time.** Protocol 4 changes every client: an older Desktop's providers stop working at once, and a Desktop that registers a provider must send `plane: "desktop"`.

### Protocol 5 (Agent data tools)

Protocol 5 adds `query`, the `agent` label, `agentAudit` and `agentActivity`; Core refuses protocol 4. It changes no stored document shape and adds only the `agentAudit` subcollections.

1. Rehearse on staging (`lingxi-data` `tests/staging_agent.py`, then `staging_live.py` and `staging_v2.py`).
2. Create the `agentAudit` TTL and wait for `ACTIVE`.
3. Deploy `product-data` from `core-revision.txt` on a tag with no traffic, check `GET /v2/contract` (protocol 5 and `DATA_CONTRACT_SHA256`), then move traffic and deploy `teamsApi` straight after: a protocol 4 `teamsApi` cannot use a protocol 5 Data API (`DATA_CONTRACT_MISMATCH`).
4. Deploy Hosting and release the signed Desktop package, Android and iOS. Every client sends protocol 5; an installed build that sends 4 is refused until it is updated.

Roll back by moving `teamsApi` and the Data API back to their prior Cloud Run revisions and rolling Hosting back. The v4 release only adds collections, commands and the `plane` field; it changes no other `datasetV2*` or provider document shape. A cloud provider registered while v4 ran has no `hostKey`, which the older image cannot read: roll back only before anyone has registered one, or remove those providers first.
