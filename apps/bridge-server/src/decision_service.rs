//! Session-independent Decision stdin/stdout service. Secrets never enter argv or diagnostics.
mod adapters;

use anyhow::ensure;
use base64::{engine::general_purpose::STANDARD, Engine};
use decision_api::{DecisionModel, InvocationContext, Question, Request, Response};
use decision_runtime::{Protocol, RemoteDecisionService};
use llm_runtime::services::sdk::transport::Transport;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{io::Read, sync::Arc, time::Duration};

#[derive(Deserialize)]
#[serde(untagged)]
enum Resource {
    Native(Protocol),
    Adapter(adapters::Adapter),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    endpoint: String,
    protocol: Resource,
    credential: Option<String>,
    request: Request,
}

// OpenAI renders input_json as text. Preserve the entire evidence as a text
// part if its shape or size falls outside that resource's JSON subset.
fn supports_input_json(value: &Value) -> bool {
    fn fits(value: &Value, depth: usize, budget: &mut usize) -> bool {
        if *budget == 0 {
            return false;
        }
        *budget -= 1;
        match value {
            Value::Array(items) => depth < 32 && items.iter().all(|v| fits(v, depth + 1, budget)),
            Value::Object(items) => {
                depth < 32 && items.values().all(|v| fits(v, depth + 1, budget))
            }
            _ => true,
        }
    }
    (value.is_object()
        || value
            .as_array()
            .is_some_and(|a| a.iter().all(Value::is_object)))
        && fits(value, 0, &mut 10_000)
        && value.to_string().len() <= 256 * 1024
}

fn prepare_openai(request: &mut Request, allow_json: bool) -> anyhow::Result<()> {
    let fits = |s: &str| s.chars().count() <= 1_048_576;
    for (name, question) in &request.questions {
        let instructions = match question {
            Question::Binary { instructions } => instructions,
            Question::Choice {
                instructions,
                options,
            } => {
                ensure!(
                    options.len() >= 2,
                    "OpenAI choice questions need at least two options"
                );
                ensure!(
                    options.iter().all(|(key, desc)| fits(key) && fits(desc)),
                    "OpenAI choice is too long"
                );
                instructions
            }
            Question::Score {
                instructions,
                levels,
            } => {
                ensure!(
                    levels.iter().all(|level| fits(level)),
                    "OpenAI score level is too long"
                );
                instructions
            }
        };
        ensure!(
            fits(name) && fits(instructions),
            "OpenAI question is too long"
        );
    }
    if !request.state.is_string() && !(allow_json && supports_input_json(&request.state)) {
        request.state = Value::String(request.state.to_string());
    }
    if let Some(text) = request.state.as_str() {
        ensure!(
            text.chars().count() <= 10_485_760,
            "OpenAI evidence text is too long"
        );
    }
    Ok(())
}

fn prepare_system_one(request: &mut Request) {
    if matches!(
        request.state,
        Value::Bool(_) | Value::Number(_) | Value::Null
    ) {
        request.state = Value::String(request.state.to_string());
    }
}

impl Envelope {
    async fn evaluate(mut self, transport: Arc<dyn Transport>) -> anyhow::Result<Response> {
        for image in &self.request.images {
            ensure!(
                image
                    .data_url
                    .split_once(',')
                    .is_some_and(|(_, data)| !data.is_empty() && STANDARD.decode(data).is_ok()),
                "Invalid Decision image base64"
            );
        }
        let protocol = match self.protocol {
            Resource::Native(protocol) => protocol,
            Resource::Adapter(adapter) => {
                let key = self
                    .credential
                    .ok_or_else(|| anyhow::anyhow!("Decision credential is missing"))?;
                return tokio::time::timeout(
                    Duration::from_secs(30),
                    adapter.evaluate(transport.as_ref(), self.endpoint, key, self.request),
                )
                .await
                .map_err(|_| anyhow::anyhow!("Decision operation timed out"))?;
            }
        };
        match protocol {
            Protocol::OpenaiDecisions => prepare_openai(&mut self.request, true)?,
            Protocol::TypesafeSystemone => prepare_system_one(&mut self.request),
        }
        let service =
            RemoteDecisionService::new(transport, protocol, self.endpoint, self.credential);
        service
            .evaluate(
                self.request,
                InvocationContext {
                    timeout: Duration::from_secs(30),
                    cancellation: tokio_util::sync::CancellationToken::new(),
                },
            )
            .await
            .map_err(anyhow::Error::from)
    }
}

pub async fn run() -> anyhow::Result<()> {
    let mut bytes = Vec::new();
    std::io::stdin()
        .lock()
        .take(17 * 1024 * 1024)
        .read_to_end(&mut bytes)?;
    let operation = async {
        if bytes.len() > 16 * 1024 * 1024 {
            anyhow::bail!("Decision request exceeds 16 MiB");
        }
        let input: Envelope = serde_json::from_slice(&bytes)
            .map_err(|_| anyhow::anyhow!("Invalid Decision request"))?;
        input
            .evaluate(Arc::new(http_client::provider_transport()?))
            .await
    };
    let response = match operation.await {
        Ok(result) => json!({"result":result}),
        Err(error) => json!({"error":error.to_string()}),
    };
    println!("{response}");
    Ok(())
}

#[cfg(test)]
mod tests;
