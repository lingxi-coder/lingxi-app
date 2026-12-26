//! The app library/runtime is independent of MobileEngineHandle and account login.
#[cfg(feature = "uniffi")]
pub use harness_runtime::mobile::unified_local_apps::{
    MobileLocalAppError, MobileLocalAppServiceHandle,
};
#[cfg(feature = "uniffi")]
#[uniffi::export]
pub fn build_ios_local_app_service(
    config_home: String,
    runtime: Option<std::sync::Arc<super::linux_runtime::IosMobileLinuxRuntimeHandle>>,
) -> Result<std::sync::Arc<MobileLocalAppServiceHandle>, MobileLocalAppError> {
    if !super::distribution::local_apps_enabled() {
        return Err(MobileLocalAppError::Initialization {
            message: "Local apps are disabled in this build.".into(),
        });
    }
    MobileLocalAppServiceHandle::new(
        config_home.into(),
        runtime.map(|handle| handle.runtime.clone()),
        "ios".into(),
    )
}

use harness_runtime::mobile::unified_local_apps::ServiceError;
use serde_json::{json, Value};
use std::future::Future;

/// Keep history on the Rust side of the bridge. Read-only operations go through
/// the same cancellation-aware service executor as request_json.
#[uniffi::export]
pub async fn ios_local_app_summaries(
    service: std::sync::Arc<MobileLocalAppServiceHandle>,
) -> String {
    match app_summaries(|query| service.clone().request_for_tool(query)).await {
        Ok(rows) => json!({"ok": true, "value": rows}).to_string(),
        Err(error) => json!({"ok": false, "error": {"code": error.code, "message": error.message}})
            .to_string(),
    }
}

fn malformed_summary() -> ServiceError {
    ServiceError {
        code: "INVALID_RESPONSE".into(),
        message: "The app service returned an invalid summary.".into(),
    }
}

async fn app_summaries<F, Fut>(request: F) -> Result<Vec<Value>, ServiceError>
where
    F: Fn(Value) -> Fut,
    Fut: Future<Output = Result<Value, ServiceError>>,
{
    let list = request(json!({"op": "list"})).await?;
    let records = list.as_array().ok_or_else(malformed_summary)?;
    let mut visible = records.iter().filter(|row| row["removed"] != true);
    let mut summaries = Vec::with_capacity(records.len());
    // Bound concurrent filesystem work and preserve the service's row order.
    while let Some(first) = visible.next() {
        if let Some(second) = visible.next() {
            let (left, right) =
                tokio::try_join!(app_summary(first, &request), app_summary(second, &request))?;
            summaries.extend([left, right]);
        } else {
            summaries.push(app_summary(first, &request).await?);
        }
    }
    Ok(summaries)
}

async fn app_summary<F, Fut>(record: &Value, request: &F) -> Result<Value, ServiceError>
where
    F: Fn(Value) -> Fut,
    Fut: Future<Output = Result<Value, ServiceError>>,
{
    let id = record["appId"].as_str().ok_or_else(malformed_summary)?;
    let status = request(json!({"op": "status", "appId": id})).await?;
    let current = status.get("run").ok_or_else(malformed_summary)?;
    let history;
    let mut latest = None;
    if current.is_null() {
        history = request(json!({"op": "runs", "appId": id})).await?;
        let mut started = None;
        for run in history.as_array().ok_or_else(malformed_summary)? {
            let time = run["startedAtMs"].as_u64().ok_or_else(malformed_summary)?;
            // Swift's max(by:) preserves the first record on equal timestamps.
            if started.is_none_or(|previous| time > previous) {
                latest = Some(run);
                started = Some(time);
            }
        }
    }
    Ok(json!({"record": record, "current": current, "latest": latest}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn refresh_only_returns_serving_or_latest_history_and_skips_removed_apps() {
        let rows = app_summaries(|query| async move {
            Ok(match (query["op"].as_str(), query["appId"].as_str()) {
                (Some("list"), _) => json!([
                    {"appId":"live","removed":false}, {"appId":"idle","removed":false},
                    {"appId":"gone","removed":true}, {"appId":"empty","removed":false}
                ]),
                (Some("status"), Some("live")) => {
                    json!({"run":{"runId":"owner"},"preparingRun":{"runId":"next"}})
                }
                (Some("status"), Some("idle" | "empty")) => json!({"run":null}),
                (Some("runs"), Some("idle")) => json!([
                    {"runId":"first","startedAtMs":9}, {"runId":"tie","startedAtMs":9},
                    {"runId":"old","startedAtMs":3}
                ]),
                (Some("runs"), Some("empty")) => json!([]),
                _ => panic!("unexpected service read {query}"),
            })
        })
        .await
        .unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["current"]["runId"], "owner");
        assert!(rows[0]["latest"].is_null());
        assert!(rows[1]["current"].is_null());
        assert_eq!(rows[1]["latest"]["runId"], "first");
        assert!(rows[2]["current"].is_null() && rows[2]["latest"].is_null());
    }
}
