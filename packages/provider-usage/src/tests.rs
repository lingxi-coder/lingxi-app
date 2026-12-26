use crate::codex;
use async_trait::async_trait;
use lingxi_llm_client::{protocol::LlmError, HttpRequest, HttpResponse, StreamResponse, Transport};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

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
pub(super) fn http(replies: Vec<(&'static str, u16, Value)>) -> Arc<dyn Transport> {
    Arc::new(Replies(Mutex::new(replies.into())))
}
const DAY: u64 = 86_400;
pub(super) const NOW: u64 = 1735776000;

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
        if duration == 5 * 3600 {
            assert_eq!(
                value["shortWindow"],
                json!({"durationMins":300,"usedPercent":0.0,"resetsAt":null})
            );
        } else {
            assert!(value.get("shortWindow").is_none());
        }
    }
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
