//! Identity-fenced weekly and monthly reports using the native credential authority.
use crate::codex::{self, Grant, LimitsError};
use lingxi_core::host::provider_accounts::{
    AccountAuthKind, AccountHealthStatus, AccountMetadata, AccountSnapshot,
};
use lingxi_llm_client::Transport;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    sync::Arc,
    time::{Duration, SystemTime},
};

/// Human names for the protocol of an exact profile in the live SDK catalog.
pub fn backend(snapshot: &lingxi_llm_client::ClientSnapshot, profile: &str) -> Option<String> {
    use lingxi_llm_client::protocol::ProtocolFamily::*;
    let name = match snapshot.profile(profile)?.protocol {
        AnthropicMessages => "Anthropic Messages",
        OpenAiChat => "Chat Completions",
        OpenAiResponses => "Responses",
        GeminiGenerateContent => "Gemini GenerateContent",
        GeminiInteractions => "Gemini Interactions",
        VertexClaude => "Vertex Claude",
        VertexGemini => "Vertex Gemini",
        BedrockClaude => "Bedrock Claude",
        AzureOpenAi => "Azure OpenAI",
        FoundryClaude => "Foundry Claude",
    };
    Some(name.to_owned())
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Selection {
    pub account_id: String,
    pub identity_generation: u64,
    pub store_scope: String,
}

pub fn selected(
    snapshot: &AccountSnapshot,
    request: &Selection,
) -> Result<AccountMetadata, &'static str> {
    if snapshot.store_scope != request.store_scope {
        return Err("Account changed");
    }
    snapshot
        .accounts
        .iter()
        .find(|row| {
            row.account_id == request.account_id
                && row.enabled
                && row.credential_ref.store_scope == request.store_scope
                && row.identity_generation == request.identity_generation
                && row.auth_kind == AccountAuthKind::OAuth
                && row.execution_binding_id == "openai-chatgpt"
                && !snapshot.health.iter().any(|h| {
                    h.account_id == row.account_id
                        && h.identity_generation == row.identity_generation
                        && (matches!(
                            h.status,
                            AccountHealthStatus::Disabled | AccountHealthStatus::StorageUnavailable
                        ) || matches!(
                            h.reason.as_deref(),
                            Some(
                                "credential_commit_pending"
                                    | "credential_update_pending"
                                    | "credential_missing"
                                    | "account_inactive"
                                    | "inactive"
                            )
                        ))
                })
        })
        .cloned()
        .ok_or("Account changed")
}

pub async fn read_limits(
    account: &AccountMetadata,
    credentials: &secret::CredentialManager,
) -> Result<Value, &'static str> {
    read_limits_with_transport(account, credentials, codex::transport().await?).await
}

pub async fn read_limits_with_transport(
    account: &AccountMetadata,
    credentials: &secret::CredentialManager,
    http: Arc<dyn Transport>,
) -> Result<Value, &'static str> {
    if !account.enabled
        || account.auth_kind != AccountAuthKind::OAuth
        || account.execution_binding_id != "openai-chatgpt"
    {
        return Err("Limits unavailable");
    }
    let mut record = credentials
        .get_account_credential(&account.credential_ref)
        .await
        .map_err(|_| "Credential unavailable")?
        .ok_or("Credential unavailable")?;
    if record.identity_generation != account.identity_generation {
        return Err("Account changed");
    }
    if matches!(&record.kind, secret::AccountCredentialKind::OAuth { expires_at, .. } if *expires_at <= SystemTime::now() + Duration::from_secs(15))
    {
        // The same rejection can happen before the first request or after a 401.
        // Keep transport/storage errors distinct from a terminal refresh rejection.
        record = match credentials
            .refresh_account_credential(account.clone(), record.credential_revision)
            .await
        {
            Ok(Some(next)) if next.identity_generation != account.identity_generation => {
                return Err("Account changed")
            }
            Ok(Some(next)) if next.credential_revision > record.credential_revision => next,
            Ok(_) | Err(secret::CredentialError::RefreshFailed(_)) => {
                return Ok(json!({ "status": "needs_auth" }))
            }
            Err(_) => return Err("Credential unavailable"),
        };
    }
    let rejected_revision = record.credential_revision;
    match codex::limits(grant(record, account)?, Arc::clone(&http)).await {
        Ok(windows) => return Ok(windows),
        Err(LimitsError::Unavailable(reason)) => return Err(reason),
        Err(LimitsError::Unauthorized) => {}
    }

    let replacement = match credentials
        .refresh_account_credential(account.clone(), rejected_revision)
        .await
    {
        Ok(Some(replacement)) => replacement,
        Ok(None) | Err(secret::CredentialError::RefreshFailed(_)) => {
            return Ok(json!({ "status": "needs_auth" }))
        }
        Err(_) => return Err("Credential unavailable"),
    };
    let revision = replacement.credential_revision;
    let replacement_grant = grant(replacement, account)?;
    if revision <= rejected_revision {
        return Ok(json!({ "status": "needs_auth" }));
    }
    match codex::limits(replacement_grant, http).await {
        Ok(windows) => Ok(windows),
        Err(LimitsError::Unauthorized) => Ok(json!({ "status": "needs_auth" })),
        Err(LimitsError::Unavailable(reason)) => Err(reason),
    }
}

fn grant(
    record: secret::AccountCredential,
    account: &AccountMetadata,
) -> Result<Grant, &'static str> {
    if record.identity_generation != account.identity_generation {
        return Err("Account changed");
    }
    let secret::AccountCredentialKind::OAuth {
        access_token,
        organization_id,
        fedramp,
        ..
    } = record.kind
    else {
        return Err("Account changed");
    };
    Ok(Grant {
        access_token: access_token.expose_secret().clone(),
        organization_id,
        fedramp,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use lingxi_core::host::{
        http::SseStream, Clock, HttpError, HttpTransport, InMemorySecureStorage,
    };
    use lingxi_core::types::{HttpRequest, HttpResponse};
    use lingxi_llm_client::{
        protocol::LlmError, HttpRequest as SdkRequest, HttpResponse as SdkResponse, StreamResponse,
    };
    use secret::{
        AccountCredential, AccountCredentialRefresher, CredentialError, CredentialManager,
    };
    use std::{collections::VecDeque, sync::Mutex};

    const ACCOUNT_ID: &str = "00000000-0000-4000-8000-000000000001";

    fn snapshot() -> AccountSnapshot {
        serde_json::from_value(json!({
            "storeScope":"native","configRevision":1,
            "accounts":[{"accountId":ACCOUNT_ID,"providerId":"openai","executionBindingId":"openai-chatgpt","displayName":"test","authKind":"oauth","enabled":true,"configRevision":1,"identityGeneration":1,"userPriority":0,"credentialRef":{"storeScope":"native","secretRef":format!("acct.{ACCOUNT_ID}")}}],
            "health":[],"modelAvailability":[],"modelEntitlements":[],"scopedHealth":[],"providerPolicies":{}
        })).unwrap()
    }

    #[test]
    fn selected_native_account_requires_current_identity_and_no_pending_commit() {
        let mut snapshot = snapshot();
        let request = Selection {
            account_id: ACCOUNT_ID.into(),
            identity_generation: 1,
            store_scope: "native".into(),
        };
        assert!(selected(&snapshot, &request).is_ok());
        snapshot.health.push(serde_json::from_value(json!({"accountId":ACCOUNT_ID,"identityGeneration":1,"status":"storage_unavailable","healthRevision":1,"reason":"credential_commit_pending"})).unwrap());
        assert!(selected(&snapshot, &request).is_err());
        snapshot.health[0].identity_generation = 2;
        assert!(selected(&snapshot, &request).is_ok());
        snapshot.health[0].identity_generation = 1;
        snapshot.health[0].status = AccountHealthStatus::Disabled;
        snapshot.health[0].reason = Some("execution_binding_unavailable".into());
        assert!(selected(&snapshot, &request).is_err());
        snapshot.health.clear();
        snapshot.accounts[0].identity_generation += 1;
        assert!(selected(&snapshot, &request).is_err());
    }

    struct OfflineHost;

    impl Clock for OfflineHost {
        fn now(&self) -> SystemTime {
            SystemTime::now()
        }
    }

    #[async_trait]
    impl HttpTransport for OfflineHost {
        async fn request(&self, _: HttpRequest) -> Result<HttpResponse, HttpError> {
            panic!("test credentials must remain in memory")
        }
        async fn stream_sse(&self, _: HttpRequest) -> Result<SseStream, HttpError> {
            panic!("test credentials must remain in memory")
        }
    }

    fn record(revision: u64, generation: u64) -> AccountCredential {
        serde_json::from_value(json!({
            "credential_revision": revision, "identity_generation": generation,
            "kind": { "kind": "oauth", "access_token": format!("fixture-{revision}"),
                "expires_at": SystemTime::now() + Duration::from_secs(3600), "scopes": [], "issuer": "test" }
        })).unwrap()
    }

    struct Refresh(Mutex<Option<Result<Option<AccountCredential>, CredentialError>>>);

    #[async_trait]
    impl AccountCredentialRefresher for Refresh {
        async fn refresh(
            &self,
            account: AccountMetadata,
            rejected_revision: u64,
        ) -> Result<Option<AccountCredential>, CredentialError> {
            assert_eq!(
                (
                    account.account_id.as_str(),
                    account.identity_generation,
                    rejected_revision
                ),
                (ACCOUNT_ID, 1, 4)
            );
            self.0
                .lock()
                .unwrap()
                .take()
                .expect("unexpected additional refresh")
        }
    }

    struct Quota(Mutex<VecDeque<(u16, u64)>>);

    #[async_trait]
    impl Transport for Quota {
        async fn send(&self, request: SdkRequest) -> Result<StreamResponse, LlmError> {
            let (status, revision) = self
                .0
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected quota request");
            assert!(request
                .headers
                .contains(&("authorization".into(), format!("Bearer fixture-{revision}"))));
            let body = json!({"rate_limit":{"secondary_window":{"limit_window_seconds":604800,"used_percent":17}}});
            Ok(SdkResponse {
                status,
                headers: vec![],
                body: body.to_string().into(),
            }
            .into())
        }
    }

    async fn check_lookup(
        steps: &[(u16, u64)],
        refresh: Option<Result<Option<AccountCredential>, CredentialError>>,
        expected: Result<Value, &'static str>,
    ) {
        check_record(record(4, 1), steps, refresh, expected).await;
    }

    async fn check_record(
        initial: AccountCredential,
        steps: &[(u16, u64)],
        refresh: Option<Result<Option<AccountCredential>, CredentialError>>,
        expected: Result<Value, &'static str>,
    ) {
        let account = &snapshot().accounts[0];
        let credentials = CredentialManager::new(
            Arc::new(InMemorySecureStorage::new()),
            Arc::new(OfflineHost),
            Arc::new(OfflineHost),
        );
        credentials
            .set_account_credential_ephemeral(&account.credential_ref, Some(initial))
            .await
            .unwrap();
        let refresh = Arc::new(Refresh(Mutex::new(refresh)));
        credentials.set_account_credential_refresher(refresh.clone());
        let quota = Arc::new(Quota(Mutex::new(steps.iter().copied().collect())));
        assert_eq!(
            read_limits_with_transport(account, &credentials, quota.clone()).await,
            expected
        );
        assert!(quota.0.lock().unwrap().is_empty());
        assert!(refresh.0.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn expired_grant_distinguishes_reconnection_from_unavailable_storage() {
        let expired = || {
            let mut value = record(4, 1);
            if let secret::AccountCredentialKind::OAuth { expires_at, .. } = &mut value.kind {
                *expires_at = SystemTime::now() - Duration::from_secs(1);
            }
            value
        };
        check_record(
            expired(),
            &[],
            Some(Err(CredentialError::RefreshFailed("revoked".into()))),
            Ok(json!({"status":"needs_auth"})),
        )
        .await;
        check_record(
            expired(),
            &[],
            Some(Err(CredentialError::Unavailable)),
            Err("Credential unavailable"),
        )
        .await;
        check_record(
            expired(),
            &[(200, 5)],
            Some(Ok(Some(record(5, 1)))),
            Ok(json!({"week":{"usedPercent":17.0,"resetsAt":null},"month":null})),
        )
        .await;
    }

    #[tokio::test]
    async fn native_limits_refresh_one_rejected_revision_and_surface_reconnect() {
        let week = json!({"week":{"usedPercent":17.0,"resetsAt":null},"month":null});
        check_lookup(
            &[(401, 4), (200, 5)],
            Some(Ok(Some(record(5, 1)))),
            Ok(week),
        )
        .await;
        let reconnect = || Ok(json!({"status":"needs_auth"}));
        check_lookup(
            &[(401, 4), (401, 5)],
            Some(Ok(Some(record(5, 1)))),
            reconnect(),
        )
        .await;
        check_lookup(&[(401, 4)], Some(Ok(None)), reconnect()).await;
        check_lookup(&[(401, 4)], Some(Ok(Some(record(4, 1)))), reconnect()).await;
        check_lookup(
            &[(401, 4)],
            Some(Err(CredentialError::RefreshFailed("reconnect".into()))),
            reconnect(),
        )
        .await;
    }

    #[tokio::test]
    async fn native_limits_preserve_changed_accounts_and_unrelated_failures() {
        check_lookup(
            &[(401, 4)],
            Some(Ok(Some(record(5, 2)))),
            Err("Account changed"),
        )
        .await;
        check_lookup(
            &[(401, 4)],
            Some(Err(CredentialError::Unavailable)),
            Err("Credential unavailable"),
        )
        .await;
        check_lookup(
            &[(401, 4), (503, 5)],
            Some(Ok(Some(record(5, 1)))),
            Err("Limits unavailable"),
        )
        .await;
        for status in [403, 429, 500] {
            check_lookup(&[(status, 4)], None, Err("Limits unavailable")).await;
        }
    }
}
