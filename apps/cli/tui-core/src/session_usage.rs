//! The session report shared by the chat and terminal /usage views.
use lingxi_core::host::{
    provider_accounts::{AccountAuthKind, AccountMetadata, AccountSnapshot},
    ContextUsageCategory, ContextUsageSnapshot, CostSnapshot, ModelListing, OrchestratorHandle,
    StatusSnapshot,
};
use lingxi_core::{types::ConversationMessage, SessionState};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    hash::{BuildHasher, Hash, Hasher, RandomState},
    path::{Path, PathBuf},
    pin::Pin,
    sync::OnceLock,
};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSelection {
    pub id: String,
    pub generation: u64,
    pub scope: String,
    pub name: String,
    pub auth_kind: AccountAuthKind,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub used: u64,
    pub capacity: u64,
    pub categories: Vec<ContextUsageCategory>,
}

/// Session-owned fields that the generic orchestrator status does not export.
pub struct LiveSession {
    pub state: std::sync::Arc<tokio::sync::Mutex<SessionState>>,
    pub cwd: Box<dyn Fn() -> PathBuf + Send + Sync>,
    pub backend: Box<dyn Fn(&str) -> Option<String> + Send + Sync>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRevision {
    pub session_id: String,
    pub model: String,
    pub profile: Option<String>,
    pub content_revision: String,
}

// A revision covers the ordered, retained content, including rewrites that keep
// a row's UUID. Feed owned text and media to the hash by reference. Structured
// projections can write directly to the same sink without allocating a transcript.
struct ContentHash(std::hash::DefaultHasher);

impl std::io::Write for ContentHash {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.write(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl ContentHash {
    fn serialized(&mut self, value: &impl Serialize) -> Option<()> {
        serde_json::to_writer(self, value).ok()
    }

    fn source(
        &mut self,
        source: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    ) -> Option<()> {
        if let Some(units) = source.at_pointer("").and_then(|value| value.code_units()) {
            self.0.write_u8(0);
            units.hash(&mut self.0);
        } else {
            self.0.write_u8(1);
            source.write_json_to(self).ok()?;
        }
        Some(())
    }

    fn optional_source(
        &mut self,
        value: Option<&lingxi_core::types::utf16_json::Utf16JsonProjection>,
    ) -> Option<()> {
        value.is_some().hash(&mut self.0);
        if let Some(value) = value {
            self.source(value)?;
        }
        Some(())
    }

    fn block(&mut self, block: &lingxi_core::types::ContentBlock) -> Option<()> {
        use lingxi_core::types::{ContentBlock as Block, DocumentSource, ImageSource};
        std::mem::discriminant(block).hash(&mut self.0);
        match block {
            Block::Text { text, citations } => {
                text.hash(&mut self.0);
                citations.is_some().hash(&mut self.0);
                self.optional_source(citations.as_ref().and_then(Option::as_ref))?;
            }
            Block::TextJsUtf16 {
                utf16_code_units,
                citations,
                ..
            } => {
                utf16_code_units.hash(&mut self.0);
                citations.is_some().hash(&mut self.0);
                self.optional_source(citations.as_ref().and_then(Option::as_ref))?;
            }
            Block::ToolUse {
                id,
                name,
                input,
                provider_id,
            } => {
                (id, name, provider_id).hash(&mut self.0);
                self.source(input)?;
            }
            Block::ToolResult {
                tool_use_id,
                content,
                is_error,
                provider_tool_use_id,
                content_blocks,
            } => {
                (tool_use_id, is_error, provider_tool_use_id).hash(&mut self.0);
                self.source(content)?;
                self.optional_source(content_blocks.as_ref())?;
            }
            Block::ProviderContent { protocol, value } => {
                protocol.hash(&mut self.0);
                self.source(value)?;
            }
            Block::Image {
                source: ImageSource::Base64 { media_type, data },
            }
            | Block::Document {
                source: DocumentSource::Base64 { media_type, data },
            } => {
                (media_type, data).hash(&mut self.0);
            }
            Block::Image {
                source: ImageSource::Url { url },
            } => url.hash(&mut self.0),
            Block::Thinking {
                thinking,
                signature,
            } => (thinking, signature).hash(&mut self.0),
            Block::RedactedThinking { data } => data.hash(&mut self.0),
            Block::ConnectorText {
                connector_text,
                signature,
            } => (connector_text, signature).hash(&mut self.0),
            Block::ServerToolUse { id, name, input } => {
                (id, name).hash(&mut self.0);
                self.source(input)?;
            }
            Block::AdvisorToolResult {
                tool_use_id,
                content,
                is_error,
            } => {
                (tool_use_id, is_error).hash(&mut self.0);
                self.source(content)?;
            }
            Block::MediaAnalysis { analysis } => self.serialized(analysis)?,
        }
        Some(())
    }

    fn message(&mut self, row: &ConversationMessage) -> Option<()> {
        std::mem::discriminant(row).hash(&mut self.0);
        row.id().hash(&mut self.0);
        let blocks = match row {
            ConversationMessage::User {
                content,
                is_meta,
                is_compact_summary,
                is_visible_in_transcript_only,
                turn_companion,
                usage_limit_note,
                origin,
                turn_origin,
                interrupted_by_shutdown,
                refused_message_id,
                api_message_override,
                ..
            } => {
                (
                    is_meta,
                    is_compact_summary,
                    is_visible_in_transcript_only,
                    turn_companion,
                    interrupted_by_shutdown,
                    usage_limit_note.is_some(),
                )
                    .hash(&mut self.0);
                usage_limit_note
                    .map(|v| v.map(|n| std::mem::discriminant(&n)))
                    .hash(&mut self.0);
                self.optional_source(origin.as_ref())?;
                self.optional_source(turn_origin.as_ref())?;
                self.optional_source(refused_message_id.as_ref())?;
                api_message_override.is_some().hash(&mut self.0);
                if let Some(api) = api_message_override {
                    self.serialized(api)?;
                }
                content
            }
            ConversationMessage::Assistant {
                content,
                stop_reason,
                resumable,
                per_turn_effort,
                ..
            } => {
                stop_reason.hash(&mut self.0);
                self.optional_source(resumable.as_ref())?;
                self.optional_source(per_turn_effort.as_ref())?;
                content
            }
            ConversationMessage::System {
                content,
                subtype,
                api_system,
                compact_metadata,
                model_fallback,
                refusal_fallback,
                ..
            } => {
                self.source(content)?;
                return self.serialized(&(
                    subtype,
                    api_system,
                    compact_metadata,
                    model_fallback,
                    refusal_fallback,
                ));
            }
        };
        blocks.len().hash(&mut self.0);
        for block in blocks {
            self.block(block)?;
        }
        Some(())
    }
}

impl UsageRevision {
    fn capture(state: &SessionState, cwd: &Path) -> Option<Self> {
        static KEY: OnceLock<RandomState> = OnceLock::new();
        let mut hash = ContentHash(KEY.get_or_init(RandomState::new).build_hasher());
        cwd.hash(&mut hash.0);
        state.compacted_user_turns.hash(&mut hash.0);
        let usage = state.usage.0;
        (
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_input_tokens,
            usage.cache_creation_input_tokens,
        )
            .hash(&mut hash.0);
        for row in &state.history {
            hash.message(row)?;
            // Provider measurements can settle independently of their assistant row.
            hash.optional_source(state.native_request_history.assistant_usage.get(&row.id()))?;
        }
        Some(Self {
            session_id: state.session_id.as_uuid().to_string(),
            model: state.model.clone(),
            profile: state.model_profile.clone(),
            content_revision: format!("{:016x}", hash.0.finish()),
        })
    }

    async fn matches(&self, live: &LiveSession) -> bool {
        let state = live.state.lock().await;
        state.session_id.as_uuid().to_string() == self.session_id
            && state.model == self.model
            && state.model_profile == self.profile
            && Self::capture(&state, &(live.cwd)()).as_ref() == Some(self)
    }
}

const CHANGED: &str = "The active session, model, or context changed. Run /usage again.";

pub async fn read_context(
    handle: &dyn OrchestratorHandle,
    live: Option<&LiveSession>,
    expected: &UsageRevision,
) -> Result<Context, &'static str> {
    scoped_context(live, expected, handle.context_usage_snapshot()).await
}

async fn scoped_context(
    live: Option<&LiveSession>,
    expected: &UsageRevision,
    snapshot: impl Future<Output = Result<ContextUsageSnapshot, lingxi_core::settings::SettingsError>>,
) -> Result<Context, &'static str> {
    let live = live.ok_or("Session context unavailable.")?;
    if !expected.matches(live).await {
        return Err(CHANGED);
    }
    let snapshot = snapshot.await;
    if !expected.matches(live).await {
        return Err(CHANGED);
    }
    let snapshot = snapshot.map_err(|_| "Session context unavailable.")?;
    if snapshot.cumulative_cost.session_id.as_uuid().to_string() != expected.session_id {
        return Err(CHANGED);
    }
    Ok(Context {
        used: snapshot.live_context_tokens,
        capacity: snapshot.max_context_tokens,
        categories: snapshot.breakdown,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsage {
    pub schema: &'static str,
    pub session_id: String,
    pub model: String,
    pub profile: Option<String>,
    pub cwd: String,
    pub messages: u32,
    pub turns: Option<u64>,
    pub backend: Option<String>,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub reasoning: u64,
    pub calls: u32,
    pub api_seconds: f64,
    pub cost_usd: f64,
    pub incomplete_pricing: bool,
    pub context: Option<Context>,
    pub context_revision: Option<UsageRevision>,
    pub account: Option<AccountSelection>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Week {
    pub used_percent: f64,
    pub resets_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentRoute {
    pub model: String,
    pub selected_account_id: Option<String>,
    pub identity_generation: Option<u64>,
}

fn unique<T>(mut rows: impl Iterator<Item = T>) -> Option<T> {
    let row = rows.next()?;
    rows.next().is_none().then_some(row)
}

// AccountUsageAttribution::from_account records the logical provider even for
// legacy ChatGPT rows whose provider ID was the execution binding.
fn logical_provider(id: &str) -> &str {
    if id == "openai-chatgpt" {
        "openai"
    } else {
        id
    }
}

type EligibilitySnapshot<'a> = Pin<Box<dyn Future<Output = Option<AccountSnapshot>> + Send + 'a>>;

fn available_accounts(directory: &AccountSnapshot) -> impl Iterator<Item = &AccountMetadata> {
    directory
        .accounts
        .iter()
        .filter(move |a| a.enabled && a.credential_ref.store_scope == directory.store_scope)
}

enum LedgerAccount<'a> {
    NoRows,
    Unknown,
    Identified(&'a AccountMetadata),
}

fn ledger_account<'a>(
    directory: &'a AccountSnapshot,
    rows: &[lingxi_core::host::orchestrator::AccountUsageRow],
    model_matches: impl Fn(&str) -> bool,
    compatible: impl Fn(&AccountMetadata) -> bool,
) -> LedgerAccount<'a> {
    let mut rows = rows.iter().filter(|r| model_matches(&r.model)).peekable();
    if rows.peek().is_none() {
        return LedgerAccount::NoRows;
    }
    let by_id: HashMap<_, _> = available_accounts(directory)
        .map(|a| (a.account_id.as_str(), a))
        .collect();
    let mut selected = None;
    for row in rows {
        let Some(attribution) = &row.attribution else {
            return LedgerAccount::Unknown;
        };
        let Some(&account) = by_id.get(attribution.account_id.as_str()) else {
            return LedgerAccount::Unknown;
        };
        if logical_provider(&account.provider_id) != attribution.provider_id
            || account.identity_generation != attribution.identity_generation
            || account.credential_ref.secret_ref != attribution.credential_slot
            || account.auth_kind != attribution.auth_kind
        {
            return LedgerAccount::Unknown;
        }
        if compatible(account) {
            if selected.is_some_and(|a: &AccountMetadata| a.account_id != account.account_id) {
                return LedgerAccount::Unknown;
            }
            selected = Some(account);
        }
    }
    selected.map_or(LedgerAccount::Unknown, LedgerAccount::Identified)
}

async fn session_account(
    status: &StatusSnapshot,
    cost: &CostSnapshot,
    directory: &AccountSnapshot,
    recent: Option<&RecentRoute>,
    listings: impl Future<Output = Vec<ModelListing>>,
    eligibility: Option<EligibilitySnapshot<'_>>,
) -> Option<AccountMetadata> {
    if available_accounts(directory).next().is_none() {
        return None;
    }
    let qualified = status.model.split_once('/').filter(|(prefix, _)| {
        status.model_profile.as_deref().map_or_else(
            || {
                directory.accounts.iter().any(|a| {
                    *prefix == a.execution_binding_id
                        || prefix.strip_prefix("account.") == Some(a.account_id.as_str())
                })
            },
            |p| p == *prefix,
        )
    });
    let model = qualified.map_or(status.model.as_str(), |(_, m)| m);
    let profile = status
        .model_profile
        .as_deref()
        .or_else(|| qualified.map(|(p, _)| p));
    let requested = match profile.and_then(|p| p.strip_prefix("account.")) {
        Some(id) => Some(available_accounts(directory).find(|a| a.account_id == id)?),
        None => None,
    };
    let provider = requested.map(|a| a.provider_id.as_str()).or_else(|| {
        available_accounts(directory)
            .find(|a| Some(a.execution_binding_id.as_str()) == profile)
            .map(|a| a.provider_id.as_str())
    });
    let compatible = |a: &AccountMetadata| {
        profile.is_none_or(|p| {
            p == a.execution_binding_id
                || logical_provider(p) == logical_provider(&a.provider_id)
                || provider
                    .is_some_and(|id| logical_provider(id) == logical_provider(&a.provider_id))
        })
    };
    let serving = |route: &RecentRoute| {
        let id = route.selected_account_id.as_deref()?;
        let generation = route.identity_generation?;
        available_accounts(directory)
            .find(|a| a.account_id == id && a.identity_generation == generation && compatible(a))
            .cloned()
    };
    let exact = |label: &str| label == model || label == status.model;
    if let Some(route) = recent.filter(|r| exact(&r.model)) {
        return serving(route);
    }

    // The ledger and routing events may use provider display names. Resolve
    // these once, only after the authoritative exact route has been ruled out.
    let mut labels: HashMap<&str, (bool, bool)> = cost
        .by_account
        .iter()
        .map(|row| row.model.as_str())
        .chain(cost.by_model.iter().map(|row| row.model.as_str()))
        .chain(recent.map(|route| route.model.as_str()))
        .filter(|label| !exact(label))
        .map(|label| (label, (false, false)))
        .collect();
    if !labels.is_empty() {
        for entry in listings.await {
            if profile.is_none_or(|p| {
                p == entry.provider_id
                    || requested.is_some_and(|a| a.execution_binding_id == entry.provider_id)
            }) {
                if let Some((current, other)) = labels.get_mut(entry.display_model.as_str()) {
                    if entry.request_model == model {
                        *current = true;
                    } else {
                        *other = true;
                    }
                }
            }
        }
    }
    if let Some(route) = recent {
        match labels.get(route.model.as_str()) {
            Some((true, false)) => return serving(route),
            Some((true, true)) => return None,
            _ => {}
        }
    }
    if labels.values().any(|matches| *matches == (true, true)) {
        return None;
    }
    let model_matches = |name: &str| exact(name) || matches!(labels.get(name), Some((true, false)));
    match ledger_account(directory, &cost.by_account, model_matches, compatible) {
        LedgerAccount::Identified(account) => return Some(account.clone()),
        LedgerAccount::Unknown => return None,
        LedgerAccount::NoRows => {}
    }
    // Older ledgers can have model or aggregate totals without account rows.
    // A configured preference cannot establish who served that recorded use.
    if cost.by_model.iter().any(|row| model_matches(&row.model))
        || (cost.by_model.is_empty()
            && cost.by_account.is_empty()
            && (cost.api_calls > 0
                || cost.total_nano_usd > 0
                || cost.total_tokens > 0
                || cost.input_tokens > 0
                || cost.output_tokens > 0
                || cost.current_usage.is_some()))
    {
        return None;
    }
    if let Some(requested) = requested {
        return Some(requested.clone());
    }

    // Computing eligibility can project the entire model catalog. Only the
    // pre-call inference branch needs it, and a newer directory is not evidence
    // for the revision of the account list supplied to this report.
    let projected;
    let evidence = if directory.model_availability.is_empty() {
        if let Some(load) = eligibility {
            projected = load.await?;
            if projected.store_scope != directory.store_scope
                || projected.config_revision != directory.config_revision
            {
                return None;
            }
            &projected
        } else {
            directory
        }
    } else {
        directory
    };
    let mut rules = evidence
        .model_availability
        .iter()
        .filter(|r| r.model_id == model && profile.is_none_or(|p| p == r.execution_binding_id))
        .peekable();
    let eligible = rules.peek().is_some().then(|| {
        rules
            .flat_map(|r| {
                r.eligible_account_ids.iter().map(move |id| {
                    (
                        logical_provider(&r.provider_id),
                        r.execution_binding_id.as_str(),
                        id.as_str(),
                    )
                })
            })
            .collect::<HashSet<_>>()
    });
    let inferred = unique(evidence.accounts.iter().filter(|a| {
        a.enabled
            && a.credential_ref.store_scope == directory.store_scope
            && profile.is_none_or(|p| p == a.execution_binding_id)
            && match &eligible {
                Some(ids) => ids.contains(&(
                    logical_provider(&a.provider_id),
                    a.execution_binding_id.as_str(),
                    a.account_id.as_str(),
                )),
                None => profile.is_some(),
            }
    }))?;
    // A projected entitlement carries account IDs, without credential generations.
    // Only publish an identity still evidenced by the original metadata read.
    available_accounts(directory)
        .find(|a| {
            a.account_id == inferred.account_id
                && a.identity_generation == inferred.identity_generation
                && a.execution_binding_id == inferred.execution_binding_id
                && a.provider_id == inferred.provider_id
                && a.auth_kind == inferred.auth_kind
                && a.credential_ref.secret_ref == inferred.credential_ref.secret_ref
        })
        .cloned()
}

/// Normalized input in the cost ledger excludes cache reads and writes.
pub fn inclusive_input(cost: &CostSnapshot) -> u64 {
    cost.input_tokens
        .saturating_add(cost.cache_read_tokens)
        .saturating_add(cost.cache_creation_tokens)
}

impl SessionUsage {
    pub async fn read(
        handle: &dyn OrchestratorHandle,
        directory: Option<&AccountSnapshot>,
        route: Option<&RecentRoute>,
        live: Option<&LiveSession>,
    ) -> Result<(Self, CostSnapshot), &'static str> {
        let cost = handle.snapshot_cost().await;
        Self::read_from_cost(handle, directory, route, live, cost, None).await
    }

    pub async fn read_from_cost(
        handle: &dyn OrchestratorHandle,
        directory: Option<&AccountSnapshot>,
        route: Option<&RecentRoute>,
        live: Option<&LiveSession>,
        cost: CostSnapshot,
        eligibility: Option<EligibilitySnapshot<'_>>,
    ) -> Result<(Self, CostSnapshot), &'static str> {
        let (status, turns, context_revision) = if let Some(live) = live {
            let state = live.state.lock().await;
            if state.session_id != cost.session_id {
                return Err(CHANGED);
            }
            let cwd = (live.cwd)();
            let revision = UsageRevision::capture(&state, &cwd);
            let status = StatusSnapshot {
                model: state.model.clone(),
                model_profile: state.model_profile.clone(),
                n_messages: u32::try_from(state.history.len()).unwrap_or(u32::MAX),
                cwd,
                ..Default::default()
            };
            (status, Some(state.real_user_turns()), revision)
        } else {
            let status = handle.get_status_snapshot().await;
            if !status.session_id.is_empty()
                && lingxi_core::types::SessionId::parse_prefixed(&status.session_id)
                    != Some(cost.session_id)
            {
                return Err(CHANGED);
            }
            (status, None, None)
        };
        let selected = match directory {
            Some(directory) => {
                session_account(
                    &status,
                    &cost,
                    directory,
                    route,
                    handle.list_model_listings(),
                    eligibility,
                )
                .await
            }
            None => None,
        };
        if let Some(live) = live {
            let state = live.state.lock().await;
            if state.session_id != cost.session_id
                || state.model != status.model
                || state.model_profile != status.model_profile
            {
                return Err(CHANGED);
            }
        }
        let profile = selected
            .as_ref()
            .map(|a| a.execution_binding_id.as_str())
            .or(status.model_profile.as_deref());
        let backend = live.and_then(|live| profile.and_then(&live.backend));
        let account = selected.map(|a| AccountSelection {
            id: a.account_id,
            generation: a.identity_generation,
            scope: a.credential_ref.store_scope,
            name: a.display_name,
            auth_kind: a.auth_kind,
        });
        let report = Self {
            schema: "lingxi.session-usage.v1",
            session_id: cost.session_id.as_uuid().to_string(),
            model: status.model,
            profile: status.model_profile,
            cwd: status.cwd.display().to_string(),
            messages: status.n_messages,
            turns,
            backend,
            input: inclusive_input(&cost),
            output: cost.output_tokens,
            cache_read: cost.cache_read_tokens,
            cache_write: cost.cache_creation_tokens,
            reasoning: cost
                .by_model
                .iter()
                .map(|row| row.reasoning_tokens)
                .fold(0u64, u64::saturating_add),
            calls: cost.api_calls,
            api_seconds: cost.api_duration.as_secs_f64(),
            cost_usd: cost.total_usd,
            incomplete_pricing: cost.unknown_models,
            context: None,
            context_revision,
            account,
        };
        Ok((report, cost))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lingxi_core::{
        host::{
            orchestrator::AccountUsageRow, provider_accounts::AccountUsageAttribution,
            ContextUsageSnapshot,
        },
        types::{MessageId, SessionId},
    };
    use serde_json::json;
    use std::future::ready;

    fn directory() -> AccountSnapshot {
        let accounts: Vec<_> = ["first", "second"].iter().map(|id| json!({
            "accountId": id, "providerId": "openai", "displayName": id, "authKind": "oauth",
            "executionBindingId": "openai-chatgpt", "credentialRef": { "storeScope": "test", "secretRef": id },
            "enabled": true, "userPriority": 0, "configRevision": 5, "identityGeneration": 2
        })).collect();
        serde_json::from_value(
            json!({"accounts": accounts, "storeScope": "test", "configRevision": 5}),
        )
        .unwrap()
    }

    fn status(profile: &str) -> StatusSnapshot {
        StatusSnapshot {
            model: "model".into(),
            model_profile: Some(profile.into()),
            ..Default::default()
        }
    }

    fn cost_row(model: &str, id: Option<&str>) -> AccountUsageRow {
        AccountUsageRow {
            attribution: id.map(|id| AccountUsageAttribution {
                account_id: id.into(),
                provider_id: "openai".into(),
                credential_slot: id.into(),
                auth_kind: AccountAuthKind::OAuth,
                identity_generation: 2,
            }),
            model: model.into(),
            request_count: 1,
            total_nano_usd: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            reasoning_tokens: 0,
            web_search_requests: 0,
        }
    }

    fn no_eligibility() -> Option<EligibilitySnapshot<'static>> {
        Some(Box::pin(async { panic!("unnecessary eligibility read") }))
    }

    #[tokio::test]
    async fn authoritative_recent_route_checks_generation_and_skips_historical_aliases() {
        let directory = directory();
        let cost = CostSnapshot {
            by_account: vec![cost_row("previous-model", Some("first"))],
            ..Default::default()
        };
        let route = RecentRoute {
            model: "model".into(),
            selected_account_id: Some("second".into()),
            identity_generation: Some(2),
        };
        let run = async |status: &StatusSnapshot, route: &RecentRoute| {
            session_account(
                status,
                &cost,
                &directory,
                Some(route),
                async { panic!("unnecessary alias read") },
                no_eligibility(),
            )
            .await
        };
        assert_eq!(
            run(&status("account.first"), &route)
                .await
                .unwrap()
                .account_id,
            "second"
        );
        let stale = RecentRoute {
            identity_generation: Some(1),
            ..route.clone()
        };
        assert!(run(&status("account.first"), &stale).await.is_none());
        assert!(run(&status("another-provider"), &route).await.is_none());
    }

    #[tokio::test]
    async fn empty_directories_skip_alias_and_eligibility_reads() {
        let mut directory = directory();
        directory.accounts.clear();
        let cost = CostSnapshot {
            by_account: vec![cost_row("previous", None)],
            ..Default::default()
        };
        let result = session_account(
            &status("openai-chatgpt"),
            &cost,
            &directory,
            None,
            async { panic!("unnecessary alias read") },
            no_eligibility(),
        )
        .await;
        assert!(result.is_none());
    }

    #[tokio::test]
    async fn display_names_match_the_requested_wire_model_within_its_provider() {
        let directory = directory();
        let route = RecentRoute {
            model: "Display name".into(),
            selected_account_id: Some("second".into()),
            identity_generation: Some(2),
        };
        let listing = ModelListing {
            request_model: "model".into(),
            display_model: "Display name".into(),
            provider_id: "openai-chatgpt".into(),
            ..Default::default()
        };
        let result = session_account(
            &status("account.first"),
            &CostSnapshot::default(),
            &directory,
            Some(&route),
            ready(vec![listing]),
            no_eligibility(),
        )
        .await;
        assert_eq!(result.unwrap().account_id, "second");
    }

    #[tokio::test]
    async fn shared_display_names_do_not_identify_a_preferred_account() {
        let directory = directory();
        let cost = CostSnapshot {
            by_account: vec![cost_row("Shared", Some("second"))],
            ..Default::default()
        };
        let listings = ["model", "other"].map(|model| ModelListing {
            request_model: model.into(),
            display_model: "Shared".into(),
            provider_id: "openai-chatgpt".into(),
            ..Default::default()
        });
        assert!(session_account(
            &status("account.first"),
            &cost,
            &directory,
            None,
            ready(Vec::from(listings)),
            no_eligibility()
        )
        .await
        .is_none());
    }

    #[tokio::test]
    async fn legacy_chatgpt_attribution_uses_the_canonical_provider_and_active_store_scope() {
        let mut directory = directory();
        directory.accounts[1].provider_id = "openai-chatgpt".into();
        let mut row = cost_row("model", None);
        row.attribution = Some(AccountUsageAttribution::from_account(
            &directory.accounts[1],
        ));
        let cost = CostSnapshot {
            by_account: vec![row],
            ..Default::default()
        };
        let status = status("account.first");
        let selected = session_account(
            &status,
            &cost,
            &directory,
            None,
            ready(vec![]),
            no_eligibility(),
        )
        .await;
        assert_eq!(selected.unwrap().account_id, "second");
        directory.accounts[1].credential_ref.store_scope = "other".into();
        assert!(session_account(
            &status,
            &cost,
            &directory,
            None,
            ready(vec![]),
            no_eligibility()
        )
        .await
        .is_none());
    }

    #[tokio::test]
    async fn ledger_proves_the_serving_identity_before_any_account_preference() {
        let directory = directory();
        let status = status("account.first");
        let select = |rows| {
            let status = &status;
            let directory = &directory;
            async move {
                let cost = CostSnapshot {
                    by_account: rows,
                    ..Default::default()
                };
                session_account(
                    status,
                    &cost,
                    directory,
                    None,
                    async { panic!("unnecessary alias read") },
                    no_eligibility(),
                )
                .await
            }
        };
        let serving = cost_row("model", Some("second"));
        assert_eq!(
            select(vec![serving.clone()]).await.unwrap().account_id,
            "second"
        );
        assert!(
            select(vec![serving.clone(), cost_row("model", Some("first"))])
                .await
                .is_none()
        );
        assert!(select(vec![serving.clone(), cost_row("model", None)])
            .await
            .is_none());
        for field in ["generation", "provider", "slot", "kind"] {
            let mut stale = serving.clone();
            let attribution = stale.attribution.as_mut().unwrap();
            match field {
                "generation" => attribution.identity_generation += 1,
                "provider" => attribution.provider_id = "other".into(),
                "slot" => attribution.credential_slot = "replaced".into(),
                _ => attribution.auth_kind = AccountAuthKind::ApiKey,
            }
            assert!(select(vec![stale]).await.is_none(), "{field}");
        }
        assert_eq!(select(Vec::new()).await.unwrap().account_id, "first");
        let legacy = CostSnapshot {
            api_calls: 1,
            input_tokens: 20,
            ..Default::default()
        };
        assert!(session_account(
            &status,
            &legacy,
            &directory,
            None,
            ready(vec![]),
            no_eligibility()
        )
        .await
        .is_none());
    }

    #[tokio::test]
    async fn before_first_call_projection_requires_one_eligible_identity_in_the_same_revision() {
        let directory = directory();
        let status = status("openai-chatgpt");
        let select = |ids: Vec<&'static str>, revision| {
            let directory = &directory;
            let status = &status;
            async move {
                let mut projected = directory.clone();
                projected.config_revision = revision;
                projected.model_availability = vec![serde_json::from_value(json!({
                    "providerId":"openai", "executionBindingId":"openai-chatgpt", "modelId":"model",
                    "eligibleAccountIds":ids, "confirmedAccountIds":[], "unverifiedAccountIds":[], "forbiddenAccountIds":[]
                })).unwrap()];
                session_account(
                    status,
                    &CostSnapshot::default(),
                    directory,
                    None,
                    ready(Vec::new()),
                    Some(Box::pin(ready(Some(projected)))),
                )
                .await
            }
        };
        assert_eq!(
            select(vec!["second"], 5).await.unwrap().account_id,
            "second"
        );
        assert!(select(vec![], 5).await.is_none());
        assert!(select(vec!["first", "second"], 5).await.is_none());
        assert!(select(vec!["second"], 6).await.is_none());
        assert!(session_account(
            &status,
            &CostSnapshot::default(),
            &directory,
            None,
            ready(vec![]),
            None
        )
        .await
        .is_none());
    }

    fn live() -> LiveSession {
        let mut state = SessionState::empty(SessionId::new(), "model".into());
        state
            .history
            .push(ConversationMessage::user(MessageId::new(), "before".into()));
        LiveSession {
            state: std::sync::Arc::new(tokio::sync::Mutex::new(state)),
            cwd: Box::new(|| PathBuf::from("/project")),
            backend: Box::new(|_| None),
        }
    }

    #[tokio::test]
    async fn context_checks_scope_before_start_and_after_a_same_uuid_history_rewrite() {
        let live = live();
        let state = live.state.lock().await;
        let revision = UsageRevision::capture(&state, &(live.cwd)()).unwrap();
        let session_id = state.session_id;
        let restored: SessionState =
            serde_json::from_slice(&serde_json::to_vec(&*state).unwrap()).unwrap();
        assert_eq!(
            UsageRevision::capture(&restored, &(live.cwd)()).unwrap(),
            revision
        );
        drop(state);
        assert!(revision.matches(&live).await);
        let result = || ContextUsageSnapshot {
            live_context_tokens: 12,
            max_context_tokens: 100,
            cumulative_cost: CostSnapshot {
                session_id,
                ..Default::default()
            },
            ..Default::default()
        };
        let context = scoped_context(Some(&live), &revision, async { Ok(result()) })
            .await
            .unwrap();
        assert_eq!((context.used, context.capacity), (12, 100));
        let mut switched_model = revision.clone();
        switched_model.model = "new model".into();
        let wrong_model = scoped_context(Some(&live), &switched_model, async {
            panic!("different model started context accounting")
        })
        .await;
        assert_eq!(wrong_model.unwrap_err(), CHANGED);
        let changed = scoped_context(Some(&live), &revision, async {
            let mut state = live.state.lock().await;
            let ConversationMessage::User { content, .. } = &mut state.history[0] else {
                unreachable!()
            };
            let lingxi_core::types::ContentBlock::Text { text, .. } = &mut content[0] else {
                unreachable!()
            };
            let address = text.as_ptr() as usize;
            text.replace_range(.., "after!");
            assert_eq!(text.as_ptr() as usize, address);
            Ok(result())
        })
        .await;
        assert_eq!(changed.unwrap_err(), CHANGED);
        let unchanged_count = live.state.lock().await.history.len();
        assert_eq!(unchanged_count, 1);
        let stale = scoped_context(Some(&live), &revision, async {
            panic!("stale revision started context accounting")
        })
        .await;
        assert_eq!(stale.unwrap_err(), CHANGED);
    }
}
