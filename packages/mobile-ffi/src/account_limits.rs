//! Local account limits. Only redacted windows cross the native boundary.
use harness_runtime::mobile::{MobileEngineError, MobileEngineHandle};
use provider_usage::native_accounts::{read_limits, selected, Selection};
use std::sync::Arc;

#[uniffi::export(async_runtime = "tokio")]
pub async fn provider_account_limits(
    engine: Arc<MobileEngineHandle>,
    store_scope: String,
    account_id: String,
    identity_generation: u64,
) -> Result<String, MobileEngineError> {
    let selection = Selection {
        store_scope,
        account_id,
        identity_generation,
    };
    let unavailable = || MobileEngineError::Internal("Account limits unavailable".into());
    let current = || async {
        let json = engine.provider_accounts_snapshot().await?;
        let snapshot = serde_json::from_str(&json).map_err(|_| unavailable())?;
        selected(&snapshot, &selection).map_err(|_| unavailable())
    };
    let account = current().await?;
    let (_, _, credentials) = engine.audio_provider_services();
    let report = read_limits(&account, &credentials)
        .await
        .map_err(|_| unavailable())?;
    current().await?;
    Ok(report.to_string())
}
