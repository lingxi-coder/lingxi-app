//! Read usage in the shared engine credential domain used by Windows and Linux.
use harness_runtime::provider_accounts::{
    account_store_scope, load_account_snapshot, AccountOAuthCoordinator, ProviderAccountStore,
};
use provider_usage::native_accounts::{read_limits_with_transport, selected, Selection};
use std::{io::Read, path::Path, sync::Arc};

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
    let store = Arc::new(ProviderAccountStore::new(
        home.to_path_buf(),
        scope.clone(),
        credentials.clone(),
    ));
    let http = Arc::new(http_client::provider_transport().map_err(|_| "Transport unavailable")?);
    let oauth =
        llm_runtime::auth::openai::AccountOAuthClient::new(Default::default(), http.clone());
    let authority = Arc::new(AccountOAuthCoordinator::new(store, Arc::new(oauth)));
    credentials.set_account_credential_refresher(authority);
    let report = read_limits_with_transport(&account, &credentials, http).await?;
    selected(&directory()?, &request)?;
    Ok(report)
}
