//! Identity-fenced weekly and monthly reports using the native credential authority.
use lingxi_core::host::provider_accounts::{AccountAuthKind, AccountMetadata, AccountSnapshot};
use serde::Deserialize;
use std::time::SystemTime;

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

#[derive(Deserialize)]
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
                        && matches!(
                            h.reason.as_deref(),
                            Some("credential_commit_pending" | "credential_update_pending")
                        )
                })
        })
        .cloned()
        .ok_or("Account changed")
}

pub async fn read_limits(
    account: &AccountMetadata,
    credentials: &secret::CredentialManager,
) -> Result<serde_json::Value, &'static str> {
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
    if matches!(&record.kind, secret::AccountCredentialKind::OAuth { expires_at, .. } if *expires_at <= SystemTime::now() + std::time::Duration::from_secs(15))
    {
        record = credentials
            .refresh_account_credential(account.clone(), record.credential_revision)
            .await
            .map_err(|_| "Credential unavailable")?
            .ok_or("Credential unavailable")?;
    }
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
    crate::codex::read_limits(crate::codex::Grant {
        access_token: access_token.expose_secret().clone(),
        organization_id,
        fedramp,
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn selected_native_account_requires_current_identity_and_no_pending_commit() {
        let mut snapshot: AccountSnapshot = serde_json::from_value(json!({
            "storeScope":"native","configRevision":1,
            "accounts":[{"accountId":"a","providerId":"openai","executionBindingId":"openai-chatgpt","displayName":"test","authKind":"oauth","enabled":true,"configRevision":1,"identityGeneration":1,"userPriority":0,"credentialRef":{"storeScope":"native","secretRef":"acct.a"}}],
            "health":[],"modelAvailability":[],"modelEntitlements":[],"scopedHealth":[],"providerPolicies":{}
        })).unwrap();
        let request = Selection {
            account_id: "a".into(),
            identity_generation: 1,
            store_scope: "native".into(),
        };
        assert!(selected(&snapshot, &request).is_ok());
        snapshot.health.push(serde_json::from_value(json!({"accountId":"a","identityGeneration":1,"status":"storage_unavailable","healthRevision":1,"reason":"credential_commit_pending"})).unwrap());
        assert!(selected(&snapshot, &request).is_err());
        snapshot.health.clear();
        snapshot.accounts[0].identity_generation += 1;
        assert!(selected(&snapshot, &request).is_err());
    }
}
