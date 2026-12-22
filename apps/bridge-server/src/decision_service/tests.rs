//! End-to-end resource contracts with an in-memory SDK transport. No network or credentials.
use super::*;
use adapters::Adapter;
use llm_runtime::services::sdk::{
    protocol::LlmError,
    transport::{HttpRequest, StreamResponse},
};
use std::sync::Mutex;

struct Capture {
    request: Mutex<Option<HttpRequest>>,
    status: u16,
    response: Value,
}

#[async_trait::async_trait]
impl Transport for Capture {
    async fn send(&self, request: HttpRequest) -> Result<StreamResponse, LlmError> {
        assert!(self.request.lock().unwrap().replace(request).is_none());
        Ok(StreamResponse {
            status: self.status,
            headers: vec![],
            body: Box::pin(futures_util::stream::iter([Ok(self
                .response
                .to_string()
                .into())])),
        })
    }
}

fn fixture(protocol: &str, model: &str, endpoint: &str) -> Envelope {
    serde_json::from_value(json!({
        "protocol":protocol, "endpoint":endpoint, "credential":"fixture-key", "request":{
            "model":{"backend":protocol,"account":"a","model":model},
            "state_revision":7,"state":{"status":"delivered"},"images":[{"data_url":"data:image/png;base64,iVBORw=="}],
            "questions":{"done":{"type":"binary","instructions":"Delivered?"},
                "route":{"type":"choice","instructions":"Select","options":{"a":"First","b":"Second"}},
                "rating":{"type":"score","instructions":"Rate","levels":["low","high"]},
                "other":{"type":"binary","instructions":"Another?"}}
        }
    })).unwrap()
}

const GEMINI: &str = "https://generativelanguage.googleapis.com/v1beta/decisions";
const ROUTER: &str = "https://openrouter.ai/api/v1/decisions";
const QWEN: &str = "https://workspace.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1/systemone";
const AZURE: &str = "https://east.openai.azure.com/openai/v1/decisions";
const OPENAI: &str = "https://api.openai.com/v1/decisions";
const TYPESAFE: &str = "https://api.typesafe.ai/v1/systemone";

#[tokio::test]
async fn each_resource_sends_vendor_auth_and_validates_all_answer_types() {
    for (protocol, model, url, auth) in [
        ("openai_decisions", "gpt-6-luna", OPENAI, "authorization"),
        ("azure_decisions", "gpt-6-luna", AZURE, "api-key"),
        (
            "gemini_decisions",
            "gemini-decision-2",
            GEMINI,
            "x-goog-api-key",
        ),
        (
            "openrouter_decisions",
            "typesafe/jev-1.16",
            ROUTER,
            "authorization",
        ),
        (
            "dashscope_systemone",
            "decision-model",
            QWEN,
            "authorization",
        ),
        (
            "typesafe_systemone",
            "jev-1.16.0",
            TYPESAFE,
            "authorization",
        ),
    ] {
        let input = fixture(protocol, model, url);
        let mut response = if matches!(url, OPENAI | AZURE) {
            json!({"answers":[
              {"name":"route","type":"choice","choice":"a","probabilities":[{"value":"a","probability":0.9},{"value":"b","probability":0.1}]},
              {"name":"other","type":"refusal"},
              {"name":"rating","type":"score","score":0.8,"probabilities":[{"value":1,"probability":0.8},{"value":0,"probability":0.2}]},
              {"name":"done","type":"predicate","probability":0.95}
            ]})
        } else {
            json!({"answers":{
              "done":{"type":"noul","noul":0.95},
              "route":{"type":"choice","choice":"a","probabilities":{"a":0.9,"b":0.1}},
              "rating":{"type":"score","score":0.8,"probabilities":{"0":0.2,"1":0.8}},
              "other":{"type":"noul","noul":0.1}
            }})
        };
        if url == GEMINI {
            response["usage"] = json!({"total_input_tokens":12,"total_output_tokens":0});
        } else {
            response["model"] = json!(model);
            response["usage"] = if url == QWEN {
                json!({"input_tokens":12})
            } else {
                json!({"input_tokens":12,"output_tokens":0})
            };
        }
        let transport = Arc::new(Capture {
            request: Mutex::new(None),
            status: 200,
            response,
        });
        let result = input.evaluate(transport.clone()).await.unwrap();
        let wire = transport.request.lock().unwrap().take().unwrap();
        assert_eq!(wire.url, url);
        assert_eq!(wire.method, "POST");
        let find = |key: &str| {
            wire.headers
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case(key))
                .map(|(_, value)| value.as_str())
        };
        assert_eq!(
            find(auth),
            Some(if auth == "authorization" {
                "Bearer fixture-key"
            } else {
                "fixture-key"
            })
        );
        assert_eq!(
            wire.headers
                .iter()
                .filter(|(_, v)| v.contains("fixture-key"))
                .count(),
            1
        );
        assert_eq!(find("content-type"), Some("application/json"));
        let body: Value = serde_json::from_slice(&wire.body).unwrap();
        assert!(!body.to_string().contains("fixture-key"));
        assert!(body.get("messages").is_none());
        assert_eq!(body["model"], model);
        let text = r#"{"status":"delivered"}"#;
        let image = "data:image/png;base64,iVBORw==";
        if matches!(url, OPENAI | AZURE) {
            assert_eq!(body["questions"][0]["type"], "predicate");
            let parts = &body["input"][0]["content"];
            if url == OPENAI {
                assert_eq!(
                    parts[0],
                    json!({"type":"input_json","data":{"status":"delivered"}})
                );
            } else {
                assert_eq!(parts[0], json!({"type":"input_text","text":text}));
            }
            assert_eq!(parts[1], json!({"type":"input_image","image_url":image}));
            assert!(matches!(
                result.answers["other"],
                decision_api::Answer::Refused { .. }
            ));
        } else {
            assert_eq!(body["questions"]["done"]["type"], "noul");
            assert_eq!(body["questions"]["route"]["criteria"]["a"], "First");
            match url {
                GEMINI => assert_eq!(
                    body["input"],
                    json!([{"type":"text","text":text},{"type":"image","mime_type":"image/png","data":"iVBORw=="}])
                ),
                ROUTER => assert_eq!(
                    body["state"],
                    json!([text,{"type":"image_url","image_url":{"url":image}}])
                ),
                QWEN => assert_eq!(body["images"], json!([{"url":image}])),
                TYPESAFE => {
                    assert_eq!(find("typesafe-danger-zone-images"), Some("true"));
                    let id = body["state"]["images"][0].as_str().unwrap();
                    assert_eq!(
                        body["assets"][id],
                        json!({"type":"image","format":"png","data_base64":"iVBORw=="})
                    );
                }
                _ => unreachable!(),
            }
        }
        assert_eq!(result.state_revision, 7);
        assert_eq!(
            result.answers["done"],
            decision_api::Answer::Binary { probability: 0.95 }
        );
        assert!(
            matches!(&result.answers["route"],decision_api::Answer::Choice { option, .. } if option == "a")
        );
        assert!(
            matches!(&result.answers["rating"],decision_api::Answer::Score { probabilities:Some(v), .. } if v == &[0.2,0.8])
        );
        assert_eq!(result.usage.input_tokens, Some(12));
        assert_eq!(result.usage.output_tokens, (url != QWEN).then_some(0));
        assert_eq!(
            result.actual_model.as_deref(),
            (url != GEMINI).then_some(model)
        );
    }
}

#[test]
fn json_and_scalar_evidence_stays_intact_without_implicit_media() {
    let mut request = fixture("openai_decisions", "gpt-6-luna", OPENAI).request;
    request.images.clear();
    let mut nested = json!({});
    for _ in 0..31 {
        nested = json!([nested]);
    }
    let at_limit = json!({"v":nested[0].clone()});
    assert!(supports_input_json(&at_limit));
    assert!(supports_input_json(&json!([{"nested":[null,false]}])));
    for state in [
        json!([1, {}]),
        json!({"d":nested}),
        json!({"data":vec![0;10_000]}),
        json!({"text":"字".repeat(90_000)}),
    ] {
        request.state = state.clone();
        prepare_openai(&mut request, true).unwrap();
        assert_eq!(request.state, state.to_string());
    }
    for state in [json!(null), json!(1.5), json!(false)] {
        request.state = state.clone();
        prepare_system_one(&mut request);
        assert_eq!(request.state, state.to_string());
    }
    for state in [
        json!([{"type":"file","file":{"file_data":"https://example.test/"}}]),
        json!({"nested":{"type":"image_url","image_url":{"url":"https://example.test/"}}}),
    ] {
        request.state = state.clone();
        let wire = Adapter::OpenrouterDecisions
            .encode(&mut request, ROUTER.into(), "key".into())
            .unwrap();
        let body: Value = serde_json::from_slice(&wire.body).unwrap();
        assert_eq!(body["state"], state.to_string());
    }
}

#[tokio::test]
async fn vendor_limits_and_invalid_endpoints_fail_before_dispatch() {
    let transport = Arc::new(Capture {
        request: Mutex::new(None),
        status: 200,
        response: json!({}),
    });
    let gemini = || fixture("gemini_decisions", "gemini-decision-1", GEMINI);
    let mut input = gemini();
    input
        .request
        .questions
        .insert("invalid id".into(), input.request.questions["done"].clone());
    assert!(input.evaluate(transport.clone()).await.is_err());
    for key in [" a", "b ", "a\u{a0}b", "a\tb", &"字".repeat(129)] {
        let mut input = gemini();
        if let Question::Choice { options, .. } = input.request.questions.get_mut("route").unwrap()
        {
            options.insert(key.into(), "Other".into());
        }
        assert!(input.evaluate(transport.clone()).await.is_err());
    }
    for mut input in [
        gemini(),
        fixture("openai_decisions", "gpt-6-luna", OPENAI),
        fixture("azure_decisions", "gpt-6-luna", AZURE),
    ] {
        if let Question::Choice { options, .. } = input.request.questions.get_mut("route").unwrap()
        {
            options.remove("b");
        }
        assert!(input.evaluate(transport.clone()).await.is_err());
    }
    let mut input = fixture("dashscope_systemone", "decision-model", QWEN);
    input.request.images = vec![input.request.images[0].clone(); 5];
    assert!(input.evaluate(transport.clone()).await.is_err());
    let mut input = fixture("dashscope_systemone", "decision-model", QWEN);
    input.request.questions = (0..17)
        .map(|i| (i.to_string(), input.request.questions["done"].clone()))
        .collect();
    assert!(input.evaluate(transport.clone()).await.is_err());
    assert!(serde_json::from_value::<Resource>(json!("openai_chat")).is_err());
    for url in [
        ROUTER,
        "https://other.example@east.openai.azure.com/openai/v1/decisions",
        "https://east.openai.azure.com.example/openai/v1/decisions",
    ] {
        assert!(fixture("azure_decisions", "gpt-6-luna", url)
            .evaluate(transport.clone())
            .await
            .is_err());
    }
    assert!(transport.request.lock().unwrap().is_none());
}

#[tokio::test]
async fn invalid_answers_and_http_errors_do_not_echo_provider_content() {
    for status in [200, 401, 429] {
        for (protocol, model, url) in [
            ("gemini_decisions", "gemini-decision-1", GEMINI),
            ("openai_decisions", "gpt-6-luna", OPENAI),
        ] {
            let bad = Arc::new(Capture {
                request: Mutex::new(None),
                status,
                response: json!({"error":"fixture-key","answers":{}}),
            });
            let error = fixture(protocol, model, url)
                .evaluate(bad)
                .await
                .unwrap_err()
                .to_string();
            assert!(!error.contains("fixture-key"));
            if status != 200 {
                assert!(error.contains(&status.to_string()));
            }
        }
    }
}

// Exercise the host's real catalog and account projection. A provider's wire
// family is not necessarily the logical group that owns its credentials.
#[tokio::test]
async fn global_decision_bindings_survive_the_runtime_account_projection() {
    use crate::provider_accounts::{execute, AccountCommandEnvelope};
    use lingxi_core::host::provider_accounts::AccountSnapshot;
    let envelope = |request: Value, presence| AccountCommandEnvelope {
        request_json: request.to_string(),
        metadata_only: true,
        backend: "desktop-broker".into(),
        credential_channel: "development".into(),
        app_version: None,
        credential: None,
        credential_presence: presence,
        publish_credential_version: None,
    };
    for (profile, group) in [
        ("openai", "openai"),
        ("gemini", "gemini"),
        ("openrouter", "openrouter"),
        ("qwen", "qwen-cn"),
        ("qwen-intl", "qwen-sg"),
        ("azure", "azure"),
        ("jev", "jev"),
    ] {
        let home = tempfile::tempdir().unwrap();
        let settings = json!({
            "providerRegion": if profile == "qwen" { "china_mainland" } else { "international" },
            "providers":{
                "azure":{"type":"azure-openai","baseUrl":"https://east.openai.azure.com",
                    "apiVersion":"2024-10-21","models":["gpt-6-luna"]},
                "jev":{"type":"openai","baseUrl":"https://api.typesafe.ai/v1","models":[{"id":"jev-latest"}]}
            }
        });
        std::fs::write(home.path().join("settings.json"), settings.to_string()).unwrap();
        let add = envelope(
            json!({"action":"add","expectedRevision":0,"providerId":group,
          "executionBindingId":profile,"displayName":profile,"authKind":"api_key"}),
            None,
        );
        let added: AccountSnapshot = serde_json::from_str(
            &execute(home.path(), add)
                .await
                .unwrap_or_else(|e| panic!("{profile}: {e}")),
        )
        .unwrap();
        let account = &added.accounts[0];
        assert_eq!(account.credential_ref.store_scope, added.store_scope);
        harness_runtime::provider_accounts::publish_account_credential_version(
            home.path().into(),
            added.store_scope.clone(),
            provider_config::AccountCredentialVersion {
                account_id: account.account_id.clone(),
                identity_generation: account.identity_generation,
                credential_revision: 1,
            },
        )
        .await
        .unwrap();
        let list = envelope(
            json!({"action":"list","expectedRevision":added.config_revision}),
            Some(vec![account.account_id.clone()]),
        );
        let projected: AccountSnapshot =
            serde_json::from_str(&execute(home.path(), list).await.unwrap()).unwrap();
        assert!(
            projected
                .model_availability
                .iter()
                .any(|r| r.provider_id == group
                    && r.execution_binding_id == profile
                    && r.eligible_account_ids.contains(&account.account_id)),
            "{profile} / {group}"
        );
    }
}
