//! The session report shared by the chat and terminal /usage views.
use lingxi_core::host::{
    provider_accounts::{AccountAuthKind, AccountMetadata, AccountSnapshot},
    ContextUsageCategory, CostSnapshot, OrchestratorHandle, StatusSnapshot,
};
use serde::{Deserialize, Serialize};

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
    pub state: std::sync::Arc<tokio::sync::Mutex<lingxi_core::SessionState>>,
    pub backend: Box<dyn Fn(&str) -> Option<String> + Send + Sync>,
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

fn session_account<'a>(
    status: &StatusSnapshot,
    cost: &CostSnapshot,
    directory: &'a AccountSnapshot,
    recent: Option<&RecentRoute>,
    listings: &[lingxi_core::host::ModelListing],
) -> Option<&'a AccountMetadata> {
    let qualified = status.model.split_once('/').filter(|(prefix, _)| {
        status.model_profile.as_deref().map_or_else(
            || {
                directory.accounts.iter().any(|a| {
                    prefix == &a.execution_binding_id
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
    let available =
        |a: &&AccountMetadata| a.enabled && a.credential_ref.store_scope == directory.store_scope;
    let accounts = || directory.accounts.iter().filter(available);
    let requested_id = profile.and_then(|p| p.strip_prefix("account."));
    let requested = requested_id.and_then(|id| accounts().find(|a| a.account_id == id));
    if requested_id.is_some() && requested.is_none() {
        return None;
    }
    let binding_matches = |a: &AccountMetadata| profile.is_none_or(|p| p == a.execution_binding_id);
    let model_matches = |label: &str| {
        label == model
            || label == status.model
            || listings.iter().any(|entry| {
                entry.request_model == model
                    && entry.display_model == label
                    && profile.is_none_or(|p| {
                        p == entry.provider_id
                            || requested
                                .is_some_and(|a| a.execution_binding_id == entry.provider_id)
                    })
            })
    };
    if let Some(route) = recent.filter(|r| model_matches(&r.model)) {
        let id = route.selected_account_id.as_deref()?;
        let generation = route.identity_generation?;
        // The requested account is a preference. The serving account can differ after failover.
        return accounts().find(|a| {
            a.account_id == id
                && a.identity_generation == generation
                && (binding_matches(a)
                    || profile == Some(a.provider_id.as_str())
                    || requested.is_some_and(|r| r.provider_id == a.provider_id)
                    || accounts().any(|r| {
                        profile == Some(r.execution_binding_id.as_str())
                            && r.provider_id == a.provider_id
                    }))
        });
    }
    if requested.is_some() {
        return requested;
    }
    let mut used = cost
        .by_account
        .iter()
        .filter(|r| model_matches(&r.model))
        .peekable();
    if used.peek().is_some() {
        let mut selected = None;
        for row in used {
            let attribution = row.attribution.as_ref()?;
            let account = accounts().find(|a| {
                a.account_id == attribution.account_id
                    && a.identity_generation == attribution.identity_generation
                    && a.credential_ref.secret_ref == attribution.credential_slot
                    && a.auth_kind == attribution.auth_kind
            })?;
            if !binding_matches(account) {
                continue;
            }
            if selected.is_some_and(|id| id != account.account_id) {
                return None;
            }
            selected = Some(account.account_id.as_str());
        }
        if let Some(id) = selected {
            return accounts().find(|a| a.account_id == id);
        }
    }
    // Before the first call only an unambiguous configured route identifies an account.
    let matching: Vec<_> = directory
        .model_availability
        .iter()
        .filter(|r| r.model_id == model && profile.is_none_or(|p| p == r.execution_binding_id))
        .collect();
    if !matching.is_empty() {
        return unique(accounts().filter(|a| {
            binding_matches(a)
                && matching.iter().any(|r| {
                    r.execution_binding_id == a.execution_binding_id
                        && r.eligible_account_ids.contains(&a.account_id)
                })
        }));
    }
    let profile = profile?;
    unique(accounts().filter(|a| a.execution_binding_id == profile))
}

impl SessionUsage {
    pub async fn read(
        handle: &dyn OrchestratorHandle,
        directory: Option<&AccountSnapshot>,
        route: Option<&RecentRoute>,
        live: Option<&LiveSession>,
    ) -> Result<(Self, CostSnapshot), &'static str> {
        let status = handle.get_status_snapshot().await;
        let (context, cost) = match handle.context_usage_snapshot().await {
            Ok(snapshot) => (
                Some(Context {
                    used: snapshot.live_context_tokens,
                    capacity: snapshot.max_context_tokens,
                    categories: snapshot.breakdown,
                }),
                snapshot.cumulative_cost,
            ),
            Err(_) => (None, handle.snapshot_cost().await),
        };
        // Routing events can name the display model while the session stores the provider's wire ID.
        let listings = if directory.is_some()
            && (route.is_some_and(|r| r.model != status.model)
                || cost.by_account.iter().any(|r| r.model != status.model))
        {
            handle.list_model_listings().await
        } else {
            Vec::new()
        };
        let selected = directory.and_then(|d| session_account(&status, &cost, d, route, &listings));
        let (turns, backend) = if let Some(live) = live {
            let state = live.state.lock().await;
            if state.session_id != cost.session_id
                || state.session_id.to_string() != status.session_id
                || state.model != status.model
                || state.model_profile != status.model_profile
            {
                return Err("The active session or model changed. Run /usage again.");
            }
            let turns = state.real_user_turns();
            drop(state);
            let profile = selected
                .map(|a| a.execution_binding_id.as_str())
                .or(status.model_profile.as_deref());
            (Some(turns), profile.and_then(&live.backend))
        } else {
            (None, None)
        };
        let account = selected.map(|a| AccountSelection {
            id: a.account_id.clone(),
            generation: a.identity_generation,
            scope: a.credential_ref.store_scope.clone(),
            name: a.display_name.clone(),
            auth_kind: a.auth_kind,
        });
        let report = Self {
            schema: "lingxi.session-usage.v1",
            session_id: status.session_id,
            model: status.model,
            profile: status.model_profile,
            cwd: status.cwd.display().to_string(),
            messages: status.n_messages,
            turns,
            backend,
            input: cost
                .input_tokens
                .saturating_add(cost.cache_read_tokens)
                .saturating_add(cost.cache_creation_tokens),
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
            context,
            account,
        };
        Ok((report, cost))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn weekly_limit_uses_the_serving_identity_and_rejects_stale_or_ambiguous_routes() {
        let rows: Vec<_> = ["first", "second"].iter().map(|id| json!({
            "accountId": id, "providerId": "openai", "displayName": id, "authKind": "oauth",
            "executionBindingId": "openai-chatgpt", "credentialRef": { "storeScope": "test", "secretRef": id },
            "enabled": true, "userPriority": 0, "configRevision": 5, "identityGeneration": 2
        })).collect();
        let directory: AccountSnapshot = serde_json::from_value(
            json!({"accounts":rows, "storeScope":"test","configRevision":5}),
        )
        .unwrap();
        let mut status = StatusSnapshot {
            model: "model".into(),
            model_profile: Some("openai-chatgpt".into()),
            ..Default::default()
        };
        let cost = CostSnapshot::default();
        let route = RecentRoute {
            model: "model".into(),
            selected_account_id: Some("second".into()),
            identity_generation: Some(2),
        };
        assert_eq!(
            session_account(&status, &cost, &directory, Some(&route), &[])
                .unwrap()
                .account_id,
            "second"
        );
        assert!(session_account(&status, &cost, &directory, None, &[]).is_none());
        let stale = RecentRoute {
            identity_generation: Some(1),
            ..route.clone()
        };
        assert!(session_account(&status, &cost, &directory, Some(&stale), &[]).is_none());
        status.model_profile = Some("account.first".into());
        let listing = lingxi_core::host::ModelListing {
            request_model: "model".into(),
            display_model: "Display name".into(),
            provider_id: "openai-chatgpt".into(),
            ..Default::default()
        };
        let fallback = RecentRoute {
            model: "Display name".into(),
            ..route.clone()
        };
        assert_eq!(
            session_account(&status, &cost, &directory, Some(&fallback), &[listing])
                .unwrap()
                .account_id,
            "second"
        );
        status.model_profile = Some("another-provider".into());
        assert!(session_account(&status, &cost, &directory, Some(&route), &[]).is_none());
    }
}
