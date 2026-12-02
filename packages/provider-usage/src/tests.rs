use super::*;
use async_trait::async_trait;
use lingxi_llm_client::{protocol::LlmError, HttpRequest, HttpResponse, StreamResponse};
use std::{collections::VecDeque, sync::Mutex};

struct Replies(Mutex<VecDeque<(&'static str, u16, Value)>>);
#[async_trait]
impl Transport for Replies {
    async fn send(&self, req: HttpRequest) -> Result<StreamResponse, LlmError> {
        let (endpoint, status, body) = self
            .0
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected provider request");
        assert!(req.url.starts_with(endpoint));
        assert!(req
            .headers
            .iter()
            .any(|(k, v)| (k == "authorization" && v == "Bearer fixture")
                || (k == "x-api-key" && v == "fixture")));
        if req.url.contains("/wham/") {
            assert!(req
                .headers
                .contains(&("ChatGPT-Account-Id".into(), "selected".into())));
            assert!(req
                .headers
                .contains(&("X-OpenAI-Fedramp".into(), "true".into())));
        }
        Ok(HttpResponse {
            status,
            headers: vec![],
            body: body.to_string().into(),
        }
        .into())
    }
}
fn http(replies: Vec<(&'static str, u16, Value)>) -> Arc<dyn Transport> {
    Arc::new(Replies(Mutex::new(replies.into())))
}
const NOW: u64 = 1735776000;
fn request(provider: &str) -> Request {
    Request {
        provider: provider.into(),
        management_credential: "fixture".into(),
        api_key_id: None,
        project_id: None,
    }
}

#[tokio::test]
async fn official_openai_report_groups_models_once_and_preserves_absent_writes() {
    let response = json!({"data":[{"start_time":NOW-DAY,"end_time":NOW,"results":[
        {"model":"a","input_tokens":100,"output_tokens":20,"input_cached_tokens":40},
        {"model":"b","input_tokens":25,"output_tokens":2,"input_cached_tokens":0}]}],"has_more":false});
    let mut req = request("openai");
    req.api_key_id = Some("key_123".into());
    let value = query(
        req,
        NOW,
        http(vec![
            (
                "https://api.openai.com/v1/organization/usage/completions?",
                200,
                response,
            ),
            (
                "https://api.openai.com/v1/organization/costs?",
                200,
                json!({"data":[],"has_more":false}),
            ),
        ]),
    )
    .await
    .unwrap();
    assert_eq!(value["scope"], "api_key");
    assert_eq!(value["scopeId"], "key_123");
    assert_eq!(
        value["days"],
        json!([{"provider":"openai","day":"2025-01-01","input":125,"output":22,"cacheRead":40,"cacheWrite":null}])
    );
}

#[tokio::test]
async fn official_anthropic_counts_reported_cache_creation_and_reads_inside_input() {
    let response = json!({"data":[{"starting_at":"2025-01-01T00:00:00Z","ending_at":"2025-01-02T00:00:00Z","results":[
        {"uncached_input_tokens":100,"cache_read_input_tokens":30,"cache_creation":{"ephemeral_5m_input_tokens":12,"ephemeral_1h_input_tokens":8},"output_tokens":10}]}],"has_more":false});
    let value = query(
        request("anthropic"),
        NOW,
        http(vec![
            (
                "https://api.anthropic.com/v1/organizations/usage_report/messages?",
                200,
                response,
            ),
            (
                "https://api.anthropic.com/v1/organizations/cost_report?",
                200,
                json!({"data":[],"has_more":false}),
            ),
        ]),
    )
    .await
    .unwrap();
    assert_eq!(value["scope"], "organization");
    assert_eq!(
        value["days"],
        json!([{"provider":"anthropic","day":"2025-01-01","input":150,"output":10,"cacheRead":30,"cacheWrite":20}])
    );
}

#[tokio::test]
async fn official_gemini_reports_only_project_output_and_permission_failures() {
    let endpoint = "https://monitoring.googleapis.com/v3/projects/project-1/timeSeries?";
    let response = json!({"timeSeries":[{"metric":{"type":"generativelanguage.googleapis.com/generate_content_usage_output_token_count"},
        "resource":{"type":"generativelanguage.googleapis.com/Location","labels":{"resource_container":"project-1"}},
        "points":[{"interval":{"startTime":"2025-01-01T00:00:00Z","endTime":"2025-01-01T01:00:00Z"},"value":{"int64Value":"42"}}]}]});
    for (status, body) in [(200, response), (403, json!({}))] {
        let mut req = request("gemini");
        req.project_id = Some("project-1".into());
        let value = query(req, NOW, http(vec![(endpoint, status, body)]))
            .await
            .unwrap();
        if status == 403 {
            assert_eq!(value["state"], "access_denied");
        } else {
            assert_eq!(value["scope"], "project");
            assert_eq!(
                value["days"],
                json!([{"provider":"gemini","day":"2025-01-01","input":null,"output":42,"cacheRead":null,"cacheWrite":null}])
            );
        }
    }
}

#[tokio::test]
async fn current_account_windows_use_provider_durations_and_reset_instants() {
    let endpoint = "https://chatgpt.com/backend-api/wham/usage";
    for (duration, expected) in [
        (30 * DAY, json!({"usedPercent":0.0,"resetsAt":null})),
        (5 * 3600, Value::Null),
    ] {
        let grant = serde_json::from_value(
            json!({"accessToken":"fixture","organizationId":"selected","fedramp":true}),
        )
        .unwrap();
        let response = json!({"rate_limit":{"primary_window":{"limit_window_seconds":duration,"used_percent":0},
            "secondary_window":{"limit_window_seconds":7*DAY,"used_percent":68,"reset_at":NOW}}});
        let value = codex::limits(grant, http(vec![(endpoint, 200, response)]))
            .await
            .unwrap();
        assert_eq!(
            value["week"],
            json!({"usedPercent":68.0,"resetsAt":NOW*1000})
        );
        assert_eq!(value["month"], expected);
    }
}

#[tokio::test]
async fn vertex_uses_its_own_project_metric_and_keeps_cache_unknown() {
    let endpoint = "https://monitoring.googleapis.com/v3/projects/project-1/timeSeries?";
    let start = "2025-01-01T00:00:00Z";
    let end = "2025-01-01T01:00:00Z";
    let series = [("input", "61"),("output", "17")].map(|(direction, count)| json!({
        "metric":{"type":"aiplatform.googleapis.com/publisher/online_serving/token_count","labels":{"type":direction}},
        "resource":{"type":"aiplatform.googleapis.com/PublisherModel","labels":{"model_user_id":"gemini"}},
        "points":[{"interval":{"startTime":start,"endTime":end},"value":{"int64Value":count}}]
    }));
    let mut req = request("vertex-gemini");
    req.project_id = Some("project-1".into());
    let value = query(
        req,
        NOW,
        http(vec![(endpoint, 200, json!({"timeSeries":series}))]),
    )
    .await
    .unwrap();
    assert_eq!(value["scope"], "project");
    assert_eq!(
        value["days"],
        json!([{"provider":"vertex-gemini","day":"2025-01-01","input":61,"output":17,"cacheRead":null,"cacheWrite":null}])
    );
}

#[tokio::test]
async fn monthly_workspace_credit_limit_is_visible_alongside_rolling_quota() {
    for rolling in [
        Value::Null,
        json!({"primary_window":{"limit_window_seconds":30*DAY,"used_percent":10}}),
    ] {
        let grant = serde_json::from_value(
            json!({"accessToken":"fixture","organizationId":"selected","fedramp":true}),
        )
        .unwrap();
        let result=codex::limits(grant,http(vec![("https://chatgpt.com/backend-api/wham/usage",200,
          json!({"plan_type":"enterprise","rate_limit":rolling,"spend_control":{"individual_limit":{"used_percent":32,"reset_at":NOW}}}))])).await.unwrap();
        let key = if rolling.is_null() {
            "month"
        } else {
            "monthlyCredits"
        };
        assert_eq!(
            result[key],
            json!({"unit":"credits","usedPercent":32.0,"resetsAt":NOW*1000})
        );
        if !rolling.is_null() {
            assert_eq!(result["month"]["usedPercent"], 10.0);
        }
    }
}

#[tokio::test]
async fn openrouter_returns_official_cache_reads_with_exact_coverage() {
    let mut req = request("openrouter");
    req.api_key_id = Some("a".repeat(64));
    let report=query(req,NOW,http(vec![("https://openrouter.ai/api/v1/activity?api_key_hash=",200,
        json!({"data":[{"date":"2025-01-01","prompt_tokens":61,"completion_tokens":17,"cached_tokens":31}]}))])).await.unwrap();
    assert_eq!(report["scope"], "api_key");
    assert_eq!(report["coveredUntil"], NOW * 1000);
    assert_eq!(
        report["days"][0],
        json!({"day":"2025-01-01","provider":"openrouter","input":61,"output":17,"cacheRead":31,"cacheWrite":null})
    );
}
