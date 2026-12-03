use super::*;
use crate::tests::{http, NOW};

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
