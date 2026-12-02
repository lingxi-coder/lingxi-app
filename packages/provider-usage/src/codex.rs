//! Bind the SDK's Codex account source to the current Desktop OAuth grant.
use super::*;
use async_trait::async_trait;
use lingxi_llm_client::{
    providers::openai::account_local::CodexAccountSource, AccountRpc, HttpExecutor, HttpRequest,
    HttpTransport, Transport,
};
use std::{sync::Arc, time::Duration};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Grant {
    access_token: String,
    organization_id: Option<String>,
    fedramp: bool,
}

struct CodexHost {
    grant: Grant,
    http: Arc<dyn Transport>,
}

#[async_trait]
impl AccountRpc for CodexHost {
    async fn call(&self, method: &str, _params: &Value) -> Result<Value, AccountFailure> {
        if method != "account/rateLimits/read" {
            return Err(AccountFailure::ProviderError);
        }
        let mut headers = vec![
            (
                "authorization".into(),
                format!("Bearer {}", self.grant.access_token),
            ),
            ("accept".into(), "application/json".into()),
        ];
        if let Some(id) = &self.grant.organization_id {
            headers.push(("ChatGPT-Account-Id".into(), id.clone()));
        }
        if self.grant.fedramp {
            headers.push(("X-OpenAI-Fedramp".into(), "true".into()));
        }
        let response = HttpExecutor::new(self.http.as_ref())
            .execute_bounded(
                HttpRequest {
                    method: "GET".into(),
                    url: "https://chatgpt.com/backend-api/wham/usage".into(),
                    headers,
                    http1_header_layout: None,
                    body: Default::default(),
                    timeout: Some(Duration::from_secs(10)),
                },
                256 * 1024,
            )
            .await
            .map_err(|_| AccountFailure::Transport)?;
        if !(200..300).contains(&response.status) {
            return Err(AccountFailure::ProviderError);
        }
        let value: Value =
            serde_json::from_slice(&response.body).map_err(|_| AccountFailure::InvalidResponse)?;
        let limits = value.get("rate_limit");
        if !value.is_object()
            || (limits.is_none() && value.get("plan_type").is_none())
            || limits.is_some_and(|v| !v.is_object() && !v.is_null())
        {
            return Err(AccountFailure::InvalidResponse);
        }
        // The upstream HTTP field names differ from the official app-server RPC contract.
        let window = |key: &str| {
            limits?.get(key).filter(|w| !w.is_null()).map(|w| {
                json!({"usedPercent": w.get("used_percent"), "resetsAt": w.get("reset_at"),
                "windowDurationMins": w.get("limit_window_seconds").and_then(Value::as_u64)
                    .filter(|s| s % 60 == 0).map(|s| s / 60)})
            })
        };
        Ok(
            json!({"rateLimits":{"primary":window("primary_window"),"secondary":window("secondary_window")}}),
        )
    }
}

pub(super) async fn limits(grant: Grant, http: Arc<dyn Transport>) -> Result<Value, &'static str> {
    let profile = builtin_providers()
        .map_err(|_| "Profile unavailable")?
        .into_iter()
        .find(|p| {
            p.provider_id.as_str() == "openai" && p.protocol == ProtocolFamily::OpenAiResponses
        })
        .ok_or("Profile unavailable")?;
    let name = profile.profile_name.clone();
    let mut builder = LlmClientBuilder::with_transport(http.clone(), &[profile])
        .with_region(Region::International);
    builder.register_profile_account_source(
        &name,
        AccountIdentity::AuthUser,
        Arc::new(CodexAccountSource::new(Arc::new(CodexHost { grant, http }))),
    );
    let client = builder.build().map_err(|_| "Profile unavailable")?;
    let report = client
        .account_usage(&name, &AccountQuery::new(AccountIdentity::AuthUser))
        .await
        .map_err(|_| "Limits unavailable")?;
    let AccountMetric::Available { value, .. } = report.quota_windows else {
        return Err("Limits unavailable");
    };
    let mut result = json!({"week":null, "month":null});
    for window in value {
        let key = match window.duration_mins {
            Some(10_080) => "week",
            Some(m) if m % 1440 == 0 && (28..=31).contains(&(m / 1440)) => "month",
            _ => continue,
        };
        if let Some(percent) = window.used_percent {
            result[key] = json!({"usedPercent": percent, "resetsAt":window.resets_at_unix
                .filter(|n| *n > 0 && *n <= 8_640_000_000_000).map(|n| n * 1000)});
        }
    }
    Ok(result)
}

/// OAuth credentials are accepted only by the Desktop bridge's private stdin command.
pub async fn run() -> Result<(), &'static str> {
    let report = limits(
        super::read_request()?,
        Arc::new(HttpTransport::new().map_err(|_| "Transport unavailable")?),
    )
    .await?;
    println!("{report}");
    Ok(())
}
