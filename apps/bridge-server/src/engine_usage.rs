//! Read usage in the shared engine credential domain used by Windows and Linux.
use harness_runtime::provider_accounts::{
    account_store_scope, load_account_snapshot, AccountOAuthCoordinator, ProviderAccountStore,
};
use lingxi_core::host::provider_accounts::{AccountAuthKind, AccountMetadata, AccountSnapshot};
use serde::Deserialize;
use std::{io::Read, path::Path, sync::Arc, time::SystemTime};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    account_id: String,
    identity_generation: u64,
    store_scope: String,
}

fn selected(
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

pub async fn run(
    home: &Path,
    limits: bool,
    packaged: bool,
) -> Result<serde_json::Value, &'static str> {
    use lingxi_core::host::CredentialStoragePolicy;
    let policy = if packaged {
        CredentialStoragePolicy::NativeOrMemory
    } else {
        CredentialStoragePolicy::NativePreferred
    };
    let stack =
        harness_runtime::desktop::build_shared_credential_stack_with_policy(home, false, policy)
            .await
            .map_err(|_| "Credential store unavailable")?;
    let credentials = stack.credentials;
    let scope = account_store_scope(
        home,
        &format!("{:?}", credentials.account_storage_backend()),
    );
    let directory =
        || load_account_snapshot(home, &scope).map_err(|_| "Account directory unavailable");
    let snapshot = directory()?;
    if !limits {
        return serde_json::to_value(snapshot).map_err(|_| "Account directory unavailable");
    }
    let mut bytes = Vec::new();
    std::io::stdin()
        .lock()
        .take(2049)
        .read_to_end(&mut bytes)
        .map_err(|_| "Invalid account selection")?;
    if bytes.len() > 2048 {
        return Err("Invalid account selection");
    }
    let request: Selection =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid account selection")?;
    let account = selected(&snapshot, &request)?;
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
        let store = Arc::new(ProviderAccountStore::new(
            home.to_path_buf(),
            scope.clone(),
            credentials.clone(),
        ));
        let oauth = llm_runtime::auth::openai::AccountOAuthClient::new(
            Default::default(),
            Arc::new(http_client::provider_transport().map_err(|_| "Transport unavailable")?),
        );
        let authority = Arc::new(AccountOAuthCoordinator::new(store.clone(), Arc::new(oauth)));
        credentials.set_account_credential_refresher(authority);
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
    let report = provider_usage::codex::read_limits(provider_usage::codex::Grant {
        access_token: access_token.expose_secret().clone(),
        organization_id,
        fedramp,
    })
    .await?;
    selected(&directory()?, &request)?;
    Ok(report)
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
