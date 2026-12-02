//! Read-only, provider-reported daily usage shared by Desktop and the API console.
#![forbid(unsafe_code)]

use chrono::DateTime;
use lingxi_llm_client::protocol::{ProtocolFamily, Region, Secret};
use lingxi_llm_client::{
    builtin_providers, AccountFailure, AccountIdentity, AccountMetric, AccountQuery,
    AccountTokenBucket, AccountTokenUsage, LlmClientBuilder,
};
use lingxi_llm_client::{HttpExecutor, HttpRequest, HttpTransport, Transport};
use lingxi_provider_reports::{self as daily, GoogleApi};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use std::{
    collections::BTreeMap,
    io::Read,
    time::{SystemTime, UNIX_EPOCH},
};

pub mod codex;
#[cfg(feature = "native-accounts")]
pub mod native_accounts;

const DAY: u64 = 86_400;
const MAX_INPUT: u64 = 16_384;

#[cfg(test)]
mod tests;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    provider: String,
    management_credential: String,
    api_key_id: Option<String>,
    project_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Day {
    day: String,
    provider: String,
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
}

// An unreported metric remains unknown even if another model reported it.
fn add(left: Option<u64>, right: Option<u64>) -> Result<Option<u64>, AccountFailure> {
    match (left, right) {
        (Some(a), Some(b)) => a
            .checked_add(b)
            .filter(|n| *n < (1 << 53))
            .map(Some)
            .ok_or(AccountFailure::InvalidResponse),
        _ => Ok(None),
    }
}

fn days(
    provider: &str,
    buckets: Vec<AccountTokenBucket>,
    since: u64,
    until: u64,
) -> Result<Vec<Day>, AccountFailure> {
    let mut result: BTreeMap<u64, Day> = BTreeMap::new();
    for b in buckets {
        if b.end_unix <= since || b.start_unix >= until {
            continue;
        }
        let date = b.start_unix / DAY;
        if b.end_unix <= b.start_unix || (b.end_unix - 1) / DAY != date {
            return Err(AccountFailure::InvalidResponse);
        }
        let row = result.entry(date).or_insert_with(|| Day {
            day: DateTime::from_timestamp(b.start_unix as i64, 0)
                .unwrap_or_default()
                .format("%Y-%m-%d")
                .to_string(),
            provider: provider.to_owned(),
            input: Some(0),
            output: Some(0),
            cache_read: Some(0),
            cache_write: Some(0),
        });
        row.input = add(row.input, b.input_tokens)?;
        row.output = add(row.output, b.output_tokens)?;
        row.cache_read = add(row.cache_read, b.cached_input_tokens)?;
        row.cache_write = add(row.cache_write, b.cache_write_tokens)?;
    }
    Ok(result.into_values().collect())
}

fn present(
    provider: &str,
    metric: AccountMetric<AccountTokenUsage>,
    since: u64,
    until: u64,
    now: u64,
) -> Value {
    let status = match metric {
        AccountMetric::Available { scope, value, .. } => {
            match days(provider, value.buckets, since, until) {
                Ok(days) => {
                    return json!({"state":"available","scope":scope.kind,"scopeId":scope.id,"observedAt":now * 1000,"coveredFrom":since*1000,"coveredUntil":until*1000,"days":days})
                }
                Err(_) => "failed",
            }
        }
        AccountMetric::CredentialRequired => "credential_required",
        AccountMetric::NotReported => "not_reported",
        AccountMetric::Unsupported => "unsupported",
        AccountMetric::Failed {
            reason: AccountFailure::Unauthorized | AccountFailure::PermissionDenied,
        } => "access_denied",
        AccountMetric::Failed { .. } => "failed",
    };
    json!({"state":status,"observedAt":now * 1000,"days":[]})
}

async fn query(
    request: Request,
    now: u64,
    http: Arc<dyn Transport>,
) -> Result<Value, &'static str> {
    // Profile and endpoints come only from the pinned SDK catalog.
    let google = matches!(request.provider.as_str(), "gemini" | "vertex-gemini");
    let valid_id = |id: &String| {
        !id.is_empty()
            && id.len() <= 200
            && id != &request.management_credential
            && !id.starts_with("sk-")
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    };
    if request.management_credential.trim().is_empty()
        || request.management_credential.len() > 8192
        || request.management_credential.chars().any(char::is_control)
        || ![&request.api_key_id, &request.project_id]
            .into_iter()
            .flatten()
            .all(valid_id)
        || (google && (request.project_id.is_none() || request.api_key_id.is_some()))
        || (!google && request.project_id.is_some())
    {
        return Err("Invalid reporting query");
    }

    if google || request.provider == "openrouter" {
        return Ok(daily_report(&request, now, http.as_ref()).await);
    }
    let (id, protocol) = match request.provider.as_str() {
        "anthropic" => ("anthropic", ProtocolFamily::AnthropicMessages),
        "openai" => ("openai", ProtocolFamily::OpenAiResponses),
        _ => return Err("Unsupported reporting provider"),
    };
    let profile = builtin_providers()
        .map_err(|_| "Provider configuration unavailable")?
        .into_iter()
        .find(|p| p.provider_id.as_str() == id && p.protocol == protocol)
        .ok_or("Reporting profile unavailable")?;
    let name = profile.profile_name.clone();
    let client = LlmClientBuilder::with_transport(http, &[profile])
        .with_region(Region::International)
        .build()
        .map_err(|_| "Provider configuration unavailable")?;
    let since = (now / DAY).saturating_sub(29) * DAY;
    let mut query = AccountQuery::new(AccountIdentity::ApiKey);
    query.management_credential = Some(Secret::new(request.management_credential));
    query.selector.api_key_id = request.api_key_id;
    query.selector.project_id = request.project_id;
    query.since_unix = Some(since);
    query.until_unix = Some(now);
    let report = client
        .account_usage(&name, &query)
        .await
        .map_err(|_| "Provider report unavailable")?;
    Ok(present(
        &request.provider,
        report.token_usage,
        since,
        now,
        report.fetched_at_unix,
    ))
}

async fn daily_report(request: &Request, now: u64, http: &dyn Transport) -> Value {
    let get = |url: url::Url| async move {
        let response = HttpExecutor::new(http)
            .execute_bounded(
                HttpRequest {
                    method: "GET".into(),
                    url: url.into(),
                    headers: vec![(
                        "authorization".into(),
                        format!("Bearer {}", request.management_credential),
                    )],
                    http1_header_layout: None,
                    body: Default::default(),
                    timeout: Some(Duration::from_secs(20)),
                },
                2 * 1024 * 1024,
            )
            .await
            .map_err(|_| daily::Error::Unavailable)?;
        match response.status {
            200..=299 => {
                serde_json::from_slice(&response.body).map_err(|_| daily::Error::InvalidReport)
            }
            401 | 403 => Err(daily::Error::AccessDenied),
            _ => Err(daily::Error::Unavailable),
        }
    };
    let query = async {
        if request.provider == "openrouter" {
            daily::openrouter(request.api_key_id.as_deref(), now, get).await
        } else {
            let api = if request.provider == "gemini" {
                GoogleApi::Gemini
            } else {
                GoogleApi::Vertex
            };
            daily::google(
                api,
                request.project_id.as_deref().unwrap_or_default(),
                now,
                get,
            )
            .await
        }
    };
    match tokio::time::timeout(Duration::from_secs(60), query).await {
        Ok(Ok(report)) => {
            let scope = if request.project_id.is_some() {
                "project"
            } else if request.api_key_id.is_some() {
                "api_key"
            } else {
                "account"
            };
            let days: Vec<_> = report.days.into_iter().map(|d| json!({"day":d.day,"provider":request.provider,"input":d.input,"output":d.output,"cacheRead":d.cache_read,"cacheWrite":d.cache_write})).collect();
            json!({"state":"available","scope":scope,"scopeId":request.project_id.as_ref().or(request.api_key_id.as_ref()),"observedAt":now*1000,"coveredFrom":report.from*1000,"coveredUntil":report.until*1000,"days":days})
        }
        Ok(Err(daily::Error::AccessDenied)) => {
            json!({"state":"access_denied","observedAt":now*1000,"days":[]})
        }
        _ => json!({"state":"failed","observedAt":now*1000,"days":[]}),
    }
}

/// Single private stdin request. Stdout contains only the public report.
fn read_request<T: serde::de::DeserializeOwned>() -> Result<T, &'static str> {
    let mut input = Vec::new();
    std::io::stdin()
        .lock()
        .take(MAX_INPUT + 1)
        .read_to_end(&mut input)
        .map_err(|_| "Reporting input unavailable")?;
    if input.len() as u64 > MAX_INPUT {
        return Err("Reporting input too large");
    }
    serde_json::from_slice(&input).map_err(|_| "Invalid reporting query")
}

pub async fn run() -> Result<(), &'static str> {
    let request = read_request()?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "Invalid clock")?
        .as_secs();
    let http = HttpTransport::new().map_err(|_| "Transport unavailable")?;
    println!("{}", query(request, now, Arc::new(http)).await?);
    Ok(())
}
