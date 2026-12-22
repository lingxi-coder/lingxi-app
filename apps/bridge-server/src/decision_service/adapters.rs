//! Native Decisions dialects that aren't exposed by the pinned SDK's typed resources.
//! Keep the SDK's bounded transport and the runtime's question and answer validation.
use anyhow::{anyhow, ensure, Result};
use decision_api::{Question, Request, Response};
use decision_runtime::{decode_response, encode_questions, openai_input, Protocol};
use llm_runtime::services::sdk::transport::{HttpExecutor, HttpRequest, Transport};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Adapter {
    GeminiDecisions,
    OpenrouterDecisions,
    DashscopeSystemone,
    AzureDecisions,
}

const LIMIT: usize = 16 * 1024 * 1024;

impl Adapter {
    // These adapters only serve verified global profiles. The legacy custom
    // service uses the typed SDK, with its own endpoint and credentials.
    fn validate_endpoint(self, endpoint: &str) -> Result<()> {
        let at_resource = |suffix: &str| {
            endpoint
                .strip_prefix("https://")
                .and_then(|s| s.strip_suffix(suffix))
                .is_some_and(|name| {
                    !name.is_empty()
                        && name.len() <= 63
                        && !name.starts_with('-')
                        && !name.ends_with('-')
                        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                })
        };
        let valid = match self {
            Self::GeminiDecisions => {
                endpoint == "https://generativelanguage.googleapis.com/v1beta/decisions"
            }
            Self::OpenrouterDecisions => endpoint == "https://openrouter.ai/api/v1/decisions",
            Self::AzureDecisions => at_resource(".openai.azure.com/openai/v1/decisions"),
            Self::DashscopeSystemone => {
                matches!(
                    endpoint,
                    "https://dashscope.aliyuncs.com/compatible-mode/v1/systemone"
                        | "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/systemone"
                ) || [
                    "cn-beijing",
                    "cn-hongkong",
                    "ap-southeast-1",
                    "ap-northeast-1",
                    "us-east-1",
                    "eu-central-1",
                ]
                .iter()
                .any(|region| {
                    at_resource(&format!(
                        ".{region}.maas.aliyuncs.com/compatible-mode/v1/systemone"
                    ))
                })
            }
        };
        ensure!(valid, "Invalid Decision provider endpoint");
        Ok(())
    }

    fn dialect(self) -> Protocol {
        match self {
            Self::AzureDecisions => Protocol::OpenaiDecisions,
            _ => Protocol::TypesafeSystemone,
        }
    }

    pub(super) fn encode(
        self,
        request: &mut Request,
        endpoint: String,
        key: String,
    ) -> Result<HttpRequest> {
        request.validate()?;
        self.validate_endpoint(&endpoint)?;
        ensure!(
            !key.trim().is_empty() && !key.chars().any(char::is_control),
            "Invalid Decision credential"
        );
        let questions = encode_questions(request, self.dialect());
        let model = &request.model.model;
        let mut body = json!({"model": model, "questions": questions});
        let auth = match self {
            Self::AzureDecisions => {
                // Azure documents text and image content parts only.
                super::prepare_openai(request, false)?;
                body["input"] = openai_input(request);
                ("api-key", key)
            }
            Self::GeminiDecisions => {
                ensure!(
                    request.questions.keys().all(|key| key.len() <= 64
                        && key
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))),
                    "Gemini question names accept up to 64 letters, digits, underscores or hyphens"
                );
                for question in request.questions.values() {
                    if let Question::Choice { options, .. } = question {
                        ensure!(
                            options.len() >= 2,
                            "Gemini choice questions need at least two options"
                        );
                        ensure!(options.keys().all(|s| s.trim() == s && s.len() <= 512 && s.chars().count() <= 128
                            && !s.chars().any(|c| c.is_control() || (c != ' ' && c.is_whitespace()))),
                            "Invalid Gemini choice key (up to 128 characters, only internal ASCII spaces)");
                    }
                }
                let text = evidence_text(&request.state);
                body["input"] = if request.images.is_empty() {
                    Value::String(text)
                } else {
                    let mut parts = vec![json!({"type":"text","text":text})];
                    for image in &request.images {
                        let (prefix, data) = image
                            .data_url
                            .split_once(',')
                            .ok_or_else(|| anyhow!("Invalid Decision image"))?;
                        let mime = if prefix.contains("image/png") {
                            "image/png"
                        } else {
                            "image/jpeg"
                        };
                        parts.push(json!({"type":"image","mime_type":mime,"data":data}));
                    }
                    Value::Array(parts)
                };
                ("x-goog-api-key", key)
            }
            Self::OpenrouterDecisions => {
                // Jev also resolves nested media objects. Treat untrusted JSON
                // as text and only let explicit, validated images become parts.
                let text = Value::String(evidence_text(&request.state));
                body["state"] = if request.images.is_empty() {
                    text
                } else {
                    let mut parts = vec![text];
                    parts.extend(request.images.iter().map(
                        |image| json!({"type":"image_url","image_url":{"url":image.data_url}}),
                    ));
                    Value::Array(parts)
                };
                ("authorization", format!("Bearer {key}"))
            }
            Self::DashscopeSystemone => {
                ensure!(
                    request.questions.len() <= 16,
                    "Bailian accepts up to 16 Decision questions"
                );
                ensure!(
                    request.images.len() <= 4,
                    "Bailian accepts up to four shared Decision images"
                );
                super::prepare_system_one(request);
                body["state"] = request.state.clone();
                if !request.images.is_empty() {
                    body["images"] = Value::Array(
                        request
                            .images
                            .iter()
                            .map(|image| json!({"url": image.data_url}))
                            .collect(),
                    );
                }
                ("authorization", format!("Bearer {key}"))
            }
        };
        let bytes = serde_json::to_vec(&body)?;
        ensure!(bytes.len() <= LIMIT, "Decision input exceeds 16 MiB");
        Ok(HttpRequest {
            method: "POST".into(),
            url: endpoint,
            headers: vec![
                ("content-type".into(), "application/json".into()),
                (auth.0.into(), auth.1),
            ],
            http1_header_layout: None,
            body: bytes.into(),
            timeout: Some(Duration::from_secs(30)),
        })
    }

    pub(super) async fn evaluate(
        self,
        transport: &dyn Transport,
        endpoint: String,
        key: String,
        mut request: Request,
    ) -> Result<Response> {
        let start = Instant::now();
        let wire = self.encode(&mut request, endpoint, key)?;
        let response = HttpExecutor::new(transport)
            .execute_bounded(wire, LIMIT)
            .await
            .map_err(|_| anyhow!("Decision provider request failed"))?;
        ensure!(
            (200..300).contains(&response.status),
            "Decision provider returned HTTP {}",
            response.status
        );
        let mut raw: Value = serde_json::from_slice(&response.body)
            .map_err(|_| anyhow!("Invalid Decision response"))?;
        if matches!(self, Self::GeminiDecisions) {
            if let Some(usage) = raw.get_mut("usage").and_then(Value::as_object_mut) {
                for field in ["input_tokens", "output_tokens"] {
                    if let Some(value) = usage.remove(&format!("total_{field}")) {
                        usage.insert(field.into(), value);
                    }
                }
            }
        }
        Ok(decode_response(
            &request,
            self.dialect(),
            raw,
            start.elapsed().as_millis() as u64,
        )?)
    }
}

fn evidence_text(state: &Value) -> String {
    state
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| state.to_string())
}
