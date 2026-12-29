//! Engine-independent, host-owned access to SDK audio services.
//! Profiles and secrets arrive only from trusted native/main-process code.

use base64::{engine::general_purpose::STANDARD, Engine};
use lingxi_core::host::provider_accounts::{
    AccountHealthStatus, AccountSnapshot, UNBOUND_ACCOUNT_SCOPE,
};
use llm_runtime::accounts::AccountResourceScope;
use llm_runtime::services::sdk::{self, audio};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const MAX_AUDIO_BYTES: usize = 12 * 1024 * 1024;

mod duplex;
pub mod media_attachment;
pub mod media_cloud;
pub mod media_configuration;
pub mod media_host;
pub mod media_native;
pub mod media_store;
pub mod realtime;
mod voice_peer;
#[cfg(test)]
mod voice_tests;

pub use media_attachment::{AppMediaConversationAttachment, AudioConfigurationSnapshot};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Session identity and routing context used by `follow_session` audio requests.
pub struct SessionContext {
    /// Identifier of the conversation that supplied this audio context.
    pub session_id: String,
    /// Exact provider profile selected for the session.
    pub profile_id: String,
    /// Account/quota scope forwarded with requests on the session route.
    pub account_scope: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Cloud route selection carried by an audio request.
pub struct CloudSelection {
    /// Optional Qwen Realtime workspace, validated by the SDK before dialing.
    pub workspace_id: Option<String>,
    /// Route binding: `follow_session` uses `session`; `explicit_profile` uses `profile_id`.
    pub binding: String,
    /// Exact provider profile for `explicit_profile`; ignored for `follow_session`.
    pub profile_id: Option<String>,
    /// Optional provider model identifier, checked against the selected operation's capabilities.
    pub model_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Strict camelCase request envelope shared by audio capability and media operations.
pub struct AudioRequest {
    /// Caller-supplied identity, unique among active operations and accepted by [`AudioProviderHost::cancel`].
    pub operation_id: String,
    /// Audio operation kind: `recognition`, `speech`, or `realtime`.
    pub kind: String,
    /// Provider profile and optional model selection.
    pub cloud: CloudSelection,
    /// Required when `cloud.binding` is `follow_session`.
    pub session: Option<SessionContext>,
    /// Exact, generation-fenced account selected in a managed account preview.
    /// Never sent on automatic or session routes.
    pub expected_account_scope: Option<String>,
    /// A live Bot call must bind to this existing Agent or fail. This is
    /// an equality constraint, never a source of credentials or permissions.
    pub expected_agent: Option<SessionContext>,
    /// Optional locale hint translated through the selected provider's audio capabilities.
    pub language: Option<String>,
    /// Optional provider voice identifier for speech synthesis.
    pub voice: Option<String>,
    /// Requested synthesis rate; currently only finite normal speed (`1.0`) is supported.
    pub rate: Option<f32>,
    /// Realtime interaction mode, when present: `turn_based` or `interruptible`.
    pub interaction: Option<String>,
    /// Optional text submitted with the reviewed Chat recording.
    pub question: Option<String>,
    /// Operation deadline in milliseconds; defaults to 30 seconds and is capped at 30 minutes.
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
    /// Maximum accepted input or collected output size in bytes; defaults to 12 MiB.
    #[serde(default = "default_limit")]
    pub max_payload_bytes: usize,
}

fn default_timeout() -> u64 {
    30_000
}
fn default_limit() -> usize {
    MAX_AUDIO_BYTES
}

/// No secrets are exposed in Debug, responses, or provider capability snapshots.
pub struct AudioProviderHost {
    client: sdk::LlmClient,
    credential_ids: BTreeMap<String, String>,
    managed_scopes: Option<BTreeMap<String, AccountResourceScope>>,
    bound_services: llm_runtime::services::ProviderServices,
    #[cfg(test)]
    credential_probes: std::sync::atomic::AtomicUsize,
    pending: Arc<Mutex<BTreeMap<String, CancellationToken>>>,
}

struct AudioSelection {
    route: audio::AudioRoute,
    client: sdk::LlmClient,
    credential: llm_runtime::services::AudioCredential,
    account: llm_runtime::services::SelectedAudioAccount,
}

struct AudioCallFailure {
    value: Value,
    provider: Option<audio::AudioError>,
}
impl AudioCallFailure {
    fn local(kind: &str, message: &str) -> Self {
        Self {
            value: failure(kind, message),
            provider: None,
        }
    }
    fn provider(error: audio::AudioError) -> Self {
        Self {
            value: failure("provider_error", "selected audio provider request failed"),
            provider: Some(error),
        }
    }
    fn into_value(self, account_id: Option<&str>) -> Value {
        let Some(error) = self.provider else {
            return self.value;
        };
        let dispatched = matches!(
            error.dispatch,
            audio::AudioDispatch::Accepted | audio::AudioDispatch::Rejected
        );
        let mut result = provider_failure(error);
        if dispatched {
            if let Some(id) = account_id.and_then(|id| uuid::Uuid::parse_str(id).ok()) {
                result["selectedAccountId"] = json!(id.to_string());
            }
        }
        result
    }
}

impl AudioProviderHost {
    /// Bind to the running session's actual SDK services and credential sources.
    /// Project/managed profile overrides stay inside Rust; secrets do not cross FFI.
    pub fn from_provider_services(
        services: llm_runtime::services::ProviderServices,
        credential_ids: BTreeMap<String, String>,
    ) -> Self {
        Self {
            client: services.client().clone(),
            credential_ids,
            managed_scopes: None,
            bound_services: services,
            #[cfg(test)]
            credential_probes: std::sync::atomic::AtomicUsize::new(0),
            pending: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    /// Pin concrete account profiles to the validated host directory. Logical
    /// provider names continue to use normal selection within an eligible pool.
    pub fn with_managed_accounts(
        mut self,
        accounts: &[lingxi_core::host::provider_accounts::AccountMetadata],
    ) -> Self {
        self.managed_scopes = Some(
            accounts
                .iter()
                .filter(|account| account.enabled)
                .map(|account| {
                    let scope = AccountResourceScope {
                        store_scope: account.credential_ref.store_scope.clone(),
                        account_id: account.account_id.clone(),
                        identity_generation: account.identity_generation,
                    };
                    (format!("account.{}", account.account_id), scope)
                })
                .collect(),
        );
        self
    }

    #[cfg(test)]
    pub(crate) fn test_empty() -> Self {
        Self::test_with_transport(Arc::new(http_client::provider_transport().unwrap()), None)
    }

    #[cfg(test)]
    pub(crate) fn test_with_transport(
        transport: Arc<dyn sdk::Transport>,
        key: Option<&str>,
    ) -> Self {
        use lingxi_core::host::provider_accounts::{
            AccountAuthKind, AccountMetadata, CredentialRef,
        };
        let mut assembled = provider_config::assemble(provider_config::AssembleInputs {
            official_catalog: None,
            anthropic_api_base: "https://api.anthropic.com".into(),
            anthropic_models: vec![],
            anthropic_has_api_key: false,
            anthropic_has_oauth: false,
            user_providers: BTreeMap::new(),
            routing: None,
        });
        let accounts = key
            .map(|_| {
                vec![AccountMetadata {
                    account_id: "00000000-0000-4000-8000-000000000001".into(),
                    provider_id: "openai".into(),
                    display_name: "Fixture".into(),
                    auth_kind: AccountAuthKind::ApiKey,
                    execution_binding_id: "openai".into(),
                    credential_ref: CredentialRef {
                        store_scope: "fixture".into(),
                        secret_ref: "acct.00000000-0000-4000-8000-000000000001".into(),
                    },
                    enabled: true,
                    additional_openai_models: false,
                    user_priority: 0,
                    config_revision: 1,
                    identity_generation: 1,
                }]
            })
            .unwrap_or_default();
        provider_config::assemble_account_profiles(&mut assembled, &accounts).unwrap();
        let pool = Arc::new(llm_runtime::accounts::AccountPool::new(
            accounts,
            Arc::new(llm_runtime::accounts::MemoryAccountPoolStore::default()),
        ));
        let mut model = llm_runtime::ModelRuntime::from_config(assembled.client_config)
            .unwrap()
            .with_account_pool(pool);
        if let Some(key) = key {
            model = model.with_credential_provider(Arc::new(
                llm_runtime::StaticCredentialProvider::new(llm_runtime::Credential::ApiKey(
                    key.into(),
                )),
            ));
        }
        let ids = assembled
            .credential_sources
            .into_iter()
            .map(|source| (source.profile_name, source.credential_id))
            .collect();
        Self::from_provider_services(
            model
                .provider_services(llm_runtime::Region::International, transport)
                .unwrap(),
            ids,
        )
    }

    /// Exact immutable SDK client snapshot supplied to shared media routing.
    pub(crate) fn client_snapshot(&self) -> sdk::ClientSnapshot {
        self.client.snapshot()
    }

    /// The host must continue to match its owning account catalog.
    pub(crate) fn profile_is_current(&self, profile: &str) -> bool {
        self.bound_services.profile_is_current(profile)
    }

    /// Cancel an active transcription, synthesis, or realtime operation by its request identity.
    pub fn cancel(&self, operation_id: &str) {
        if let Some(cancel) = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(operation_id)
        {
            cancel.cancel();
        }
    }

    fn parse(&self, request: &str) -> Result<AudioRequest, Value> {
        if request.len() > MAX_REQUEST_BYTES {
            return Err(failure("invalid_request", "audio request is too large"));
        }
        let request: AudioRequest = serde_json::from_str(request)
            .map_err(|_| failure("invalid_request", "invalid audio request"))?;
        if request.operation_id.is_empty()
            || request.timeout_ms == 0
            || request.timeout_ms > 1_800_000
            || request.max_payload_bytes == 0
            || request.max_payload_bytes > MAX_AUDIO_BYTES
        {
            return Err(failure(
                "invalid_request",
                "audio operation requires identity, deadline and bounded payload",
            ));
        }
        if request.interaction.as_deref().is_some_and(|mode| {
            !matches!(
                mode,
                "turn_based" | "interruptible" | "isolated" | "chat_voice"
            )
        }) {
            return Err(failure(
                "invalid_request",
                "unknown realtime interaction mode",
            ));
        }
        if let Some(expected) = &request.expected_agent {
            if request.kind != "realtime"
                || request.interaction.as_deref() != Some("interruptible")
                || request.cloud.binding != "follow_session"
                || request.cloud.profile_id.is_some()
                || request
                    .cloud
                    .model_id
                    .as_deref()
                    .is_none_or(|id| id.trim().is_empty())
                || expected.session_id.trim().is_empty()
                || expected.profile_id.trim().is_empty()
                || expected.account_scope.trim().is_empty()
            {
                return Err(failure("invalid_request", "invalid live Agent binding"));
            }
        }
        if request.question.as_ref().is_some_and(|q| {
            q.len() > 16384 || request.interaction.as_deref() != Some("chat_voice")
        }) || (request.interaction.as_deref() == Some("chat_voice")
            && request.kind != "realtime")
        {
            return Err(failure("invalid_request", "invalid recording question"));
        }
        Ok(request)
    }

    fn resolve(&self, request: &AudioRequest) -> Result<audio::AudioRoute, Value> {
        let (profile, mut account) = match request.cloud.binding.as_str() {
            "follow_session" => {
                let session = request
                    .session
                    .as_ref()
                    .filter(|s| {
                        !s.session_id.is_empty()
                            && !s.profile_id.is_empty()
                            && !s.account_scope.is_empty()
                    })
                    .ok_or_else(|| {
                        failure(
                            "needs_configuration",
                            "select a session or explicitly choose an audio provider",
                        )
                    })?;
                (session.profile_id.clone(), session.account_scope.clone())
            }
            "explicit_profile" => {
                let profile = request
                    .cloud
                    .profile_id
                    .as_ref()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| {
                        failure(
                            "needs_configuration",
                            "select an exact audio provider profile",
                        )
                    })?;
                let scope = request
                    .expected_account_scope
                    .as_deref()
                    .unwrap_or(UNBOUND_ACCOUNT_SCOPE);
                if request.expected_account_scope.is_some() {
                    let expected = serde_json::from_str::<
                        llm_runtime::accounts::AccountResourceScope,
                    >(scope)
                    .map_err(|_| failure("invalid_request", "invalid audio account selection"))?;
                    if profile.strip_prefix("account.") != Some(expected.account_id.as_str()) {
                        return Err(failure(
                            "invalid_request",
                            "audio account selection changed",
                        ));
                    }
                }
                (profile.clone(), scope.to_owned())
            }
            _ => return Err(failure("invalid_request", "unknown cloud audio binding")),
        };
        // A concrete profile and a supplied session pin must name the same
        // account, even on hosts without an eagerly loaded account directory.
        if let Some(id) = profile.strip_prefix("account.") {
            let managed = self
                .managed_scopes
                .as_ref()
                .and_then(|rows| rows.get(&profile));
            if self.managed_scopes.is_some() && managed.is_none() {
                return Err(invalid_account_binding());
            }
            if account == lingxi_core::host::provider_accounts::UNBOUND_ACCOUNT_SCOPE {
                if let Some(scope) = managed {
                    account = serde_json::to_string(scope).expect("serializable account scope");
                }
            } else {
                let supplied = serde_json::from_str::<AccountResourceScope>(&account)
                    .map_err(|_| invalid_account_binding())?;
                if supplied.account_id != id || managed.is_some_and(|scope| scope != &supplied) {
                    return Err(invalid_account_binding());
                }
            }
        }
        if let Some(directory) = &self.managed_scopes {
            if account != UNBOUND_ACCOUNT_SCOPE {
                let pin = serde_json::from_str::<AccountResourceScope>(&account)
                    .map_err(|_| invalid_account_binding())?;
                if directory.get(&format!("account.{}", pin.account_id)) != Some(&pin) {
                    return Err(invalid_account_binding());
                }
            }
        }
        Ok(audio::AudioRoute::new(profile, account))
    }

    async fn select_audio(&self, request: &AudioRequest) -> Result<AudioSelection, Value> {
        let route = self.resolve(request)?;
        let op = request_operation(request)?;
        if op != audio::AudioOperation::NativeRealtime {
            // Validate before touching credentials or claiming a recovery probe.
            let mut previews = self
                .audio_capability_preview(&route, op, request.cloud.model_id.as_deref())
                .await?;
            if previews.is_empty() {
                if let Ok(caps) = self.client.audio().capabilities(&route) {
                    previews.push(caps);
                }
            }
            if let Some(first) = previews.first() {
                if previews
                    .iter()
                    .all(|caps| validate_audio_controls(request, op, caps).is_err())
                {
                    validate_audio_controls(request, op, first)?;
                }
            }
        }
        let selected = self
            .bound_services
            .resolve_audio_account(
                &route.profile_name,
                op,
                request.cloud.model_id.as_deref(),
                (route.account_scope
                    != lingxi_core::host::provider_accounts::UNBOUND_ACCOUNT_SCOPE)
                    .then_some(route.account_scope.as_str()),
            )
            .await
            .map_err(service_failure)?;
        // Without a managed scope, the service pool can prefer a concrete
        // profile but fall through on quota. Never dispatch on that fallback.
        if route.profile_name.starts_with("account.")
            && selected.actual_profile != route.profile_name
        {
            return Err(invalid_account_binding());
        }
        Ok(AudioSelection {
            route: audio::AudioRoute::new(
                selected.actual_profile.clone(),
                selected.account_scope.clone(),
            ),
            client: selected.services.client().clone(),
            credential: selected.credential.clone(),
            account: selected,
        })
    }

    async fn audio_capability_preview(
        &self,
        route: &audio::AudioRoute,
        operation: audio::AudioOperation,
        model: Option<&str>,
    ) -> Result<Vec<audio::AudioCapabilities>, Value> {
        // A pool may choose an account for an operation the selected profile
        // supports. It cannot add public API speech to a realtime-only login.
        let mut needs_exact_account = false;
        if operation != audio::AudioOperation::NativeRealtime {
            match self.client.audio().capabilities(route) {
                Ok(caps) if !caps.supports(operation) => return Ok(Vec::new()),
                Ok(_) => {}
                // Independent mobile hosts load managed profiles lazily.
                Err(_) => needs_exact_account = true,
            }
        }
        let mut candidates = match self
            .bound_services
            .audio_account_capabilities(&route.profile_name, operation, model)
            .await
        {
            Ok(caps) => caps,
            // An empty account directory still permits structural metadata for
            // the configuration UI. Business dispatch must use the resolver.
            Err(llm_runtime::LlmError::AllAccountsUnavailable { .. }) => Vec::new(),
            Err(error) => return Err(service_failure(error)),
        };
        // Never show a concrete account as ready using another key's metadata.
        if route.profile_name.starts_with("account.") {
            candidates.retain(|candidate| candidate.profile_name == route.profile_name);
        } else if let Ok(scope) = serde_json::from_str::<AccountResourceScope>(&route.account_scope)
        {
            let name = format!("account.{}", scope.account_id);
            candidates.retain(|candidate| candidate.profile_name == name);
        }
        if needs_exact_account
            && !candidates
                .iter()
                .any(|c| c.profile_name == route.profile_name)
        {
            return Err(failure(
                "unsupported",
                "the selected audio profile is unavailable",
            ));
        }
        Ok(candidates)
    }

    /// Return a JSON capability/readiness snapshot for a serialized [`AudioRequest`].
    ///
    /// The result describes the selected profile, supported operation, model/voice
    /// choices, and credential readiness without exposing credential material.
    pub async fn capabilities(&self, input: &str) -> String {
        self.capabilities_with_accounts(input, None).await
    }

    /// Desktop supplies the same redacted account snapshot as its one-shot
    /// service. A temporary account block must not remove models from Settings.
    pub async fn capabilities_with_accounts(
        &self,
        input: &str,
        accounts: Option<&AccountSnapshot>,
    ) -> String {
        self.capability_value(input, accounts).await.to_string()
    }

    /// Used by desktop to check the current account and dispatch in one process.
    pub async fn capability_value(&self, input: &str, accounts: Option<&AccountSnapshot>) -> Value {
        let result = async {
            let request = self.parse(input)?;
            let route = self.resolve(&request)?;
            let operation = request_operation(&request)?;
            let services = &self.bound_services;
            let (caps, account_credential_error, account_issue) = {
                let mut candidates = self.audio_capability_preview(&route, operation, request.cloud.model_id.as_deref()).await?;
                // Runtime normally *prefers* an account profile and may list siblings.
                // A manual account choice must not inherit a sibling's readiness or health.
                if request.cloud.binding == "explicit_profile" && route.profile_name.starts_with("account.") {
                    candidates.retain(|candidate| candidate.profile_name == route.profile_name);
                } else if let Ok(scope) = serde_json::from_str::<llm_runtime::accounts::AccountResourceScope>(&route.account_scope) {
                    candidates.retain(|candidate| candidate.profile_name.strip_prefix("account.") == Some(scope.account_id.as_str()));
                }
                let issue = accounts.and_then(|snapshot| {
                    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?;
                    account_block(snapshot, &route.account_scope,
                        candidates.iter().map(|candidate| candidate.profile_name.as_str()), now.as_millis() as u64)
                });
                let mut ready = None;
                let mut credential_error = None;
                // A known block is authoritative until its recovery deadline.
                // Project the catalog without waiting for any credential store.
                if issue.is_none() {
                    for candidate in &candidates {
                        #[cfg(test)]
                        self.credential_probes.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        match services.service_credential_source(&candidate.profile_name).await {
                            Ok(llm_runtime::CredentialSource::None | llm_runtime::CredentialSource::Unknown) => {},
                            Ok(_) => { ready = Some(candidate.clone()); break; },
                            Err(error) => credential_error = Some(service_failure(error)),
                        }
                    }
                }
                let present = ready.is_some();
                let caps = ready.or_else(|| candidates.into_iter().next()).or_else(|| self.client.audio().capabilities(&route).ok())
                    .ok_or_else(|| failure("unsupported", "the selected audio provider profile is unsupported"))?;
                (caps, if issue.is_some() || present { None } else { Some(credential_error.unwrap_or_else(|| failure("needs_configuration", "configure an eligible audio account credential"))) }, issue)
            };
            let descriptor = caps.operation(operation);
            let adapter_supported = if operation == audio::AudioOperation::NativeRealtime { caps.native_realtime_contract.is_some() } else { caps.supports(operation) };
            let model = caps.model(operation, request.cloud.model_id.as_deref());
            let voice_supported = request.voice.as_ref().is_none_or(|voice| model.as_ref().is_ok_and(|model| (operation != audio::AudioOperation::NativeRealtime && model.voices.is_empty()) || model.voices.iter().any(|entry| &entry.id == voice)));
            let format_supported = operation != audio::AudioOperation::Synthesis || model.as_ref().is_ok_and(|model| model.formats.contains(&audio::AudioFormat::Pcm16Le));
            let rate_supported = request.rate.is_none_or(|rate| rate.is_finite() && (rate - 1.0).abs() <= f32::EPSILON);
            let chosen = model.as_ref().ok().and_then(|m|m.id.as_deref());
            let duplex = request.interaction.as_deref()==Some("interruptible");
            let interaction_supported = operation!=audio::AudioOperation::NativeRealtime ||
                chosen.is_some_and(|id|sdk::realtime::supports_voice_interaction(id,duplex));
            let agent_supported=caps.agent_conversation && chosen.is_some_and(sdk::realtime::supports_agent_audio);
            let agent_duplex = agent_supported && interaction_supported && duplex
                && caps.native_realtime_contract.as_ref().is_some_and(|contract| contract.audio_truncation);
            let supported = adapter_supported;
            let workspace_invalid = if operation == audio::AudioOperation::NativeRealtime && caps.provider_id == "qwen" {
                use sdk::providers::qwen::realtime::{QwenRealtimeRegion,QwenRealtimeRoute};
                let snapshot=self.client.snapshot();
                let workspace=request.cloud.workspace_id.as_deref().map(str::trim).filter(|id|!id.is_empty())
                    .or_else(||snapshot.profile(&caps.profile_name)?.extra.get("workspace_id")?.as_str());
                let region=if caps.service_region=="beijing"{QwenRealtimeRegion::Beijing}else{QwenRealtimeRegion::Singapore};
                workspace.is_none_or(|id| QwenRealtimeRoute::new(region,id).is_err())
            } else { false };
            let configuration_reason = if workspace_invalid {Some("Enter a valid Qwen workspace ID")}
                else if model.is_err() { Some("select a supported audio model") }
                else if !voice_supported { Some("select a supported audio voice") }
                else if !format_supported { Some("select a model that returns playable PCM audio") }
                else if !rate_supported { Some("this provider requires normal speech speed") }
                else if !interaction_supported && !duplex { Some("this model requires interruptible conversation") }
                else if !interaction_supported { Some("this model requires turn-based conversation") }
                else { None };
            let credential_error = if supported && configuration_reason.is_none() {
                account_credential_error
            } else { None };
            let readiness = if !supported { "unsupported" } else if configuration_reason.is_some() { "needs_configuration" }
                else if credential_error.as_ref().is_some_and(|error| error["error"]["kind"] == "unavailable") { "unavailable" }
                else if credential_error.is_some() { "needs_configuration" } else { "ready" };
            let reason = if !supported { Some("selected profile does not implement this audio operation".to_owned()) }
                else { configuration_reason.map(str::to_owned).or_else(|| credential_error.as_ref().and_then(|error| error["error"]["message"].as_str().map(str::to_owned))) };
            let model_id = if !supported && operation != audio::AudioOperation::NativeRealtime { None } else {
                request.cloud.model_id.as_deref().or_else(|| descriptor.and_then(|d| d.default_model.as_deref()))
            };
            let models = descriptor.map(|d| d.models.iter().map(|model| {
                let mut entry=json!({"id":model.id,"voices":model.voices});
                if operation==audio::AudioOperation::NativeRealtime {
                    if let Some(id)=model.id.as_deref(){
                        if sdk::realtime::requires_continuous_audio(id) {
                            entry["requiredInteraction"]=json!("interruptible");
                        }else if !sdk::realtime::supports_voice_interaction(id,true){
                            entry["requiredInteraction"]=json!("turn_based");
                        }
                    }
                }
                entry
            }).collect::<Vec<_>>()).unwrap_or_default();
            let mut result = json!({"supported":supported,"readiness":readiness,
                "reason":reason,
                "credentialId":self.credential_ids.get(&route.profile_name),
                "profileId":route.profile_name,"providerId":caps.provider_id,"modelId":model_id,
                "maxDurationSeconds":model.ok().and_then(|m| m.max_duration_seconds),
                "models":models,"streaming":caps.supports(audio::AudioOperation::LiveAsr),"realtime":caps.native_realtime_contract.is_some(),"agentConversation":agent_supported,"agentDuplex":agent_duplex,
                "capabilities":caps.native_realtime_contract.map(|mut c|{if !agent_supported{c.tools=false;c.history_import=false;c.audio_truncation=false;}c})});
            if supported && configuration_reason.is_none() {
                if let Some(issue) = account_issue {
                    result["accountIssue"] = json!(issue);
                }
            }
            // Recording consent is tied to the credential generation behind
            // the preview. Do not acquire a lease or dispatch a provider call.
            let exact = request.cloud.binding == "explicit_profile" && route.profile_name.starts_with("account.");
            if (operation == audio::AudioOperation::NativeRealtime || exact) && readiness == "ready" {
                if let (Some(directory), Some(id)) = (accounts, caps.profile_name.strip_prefix("account.")) {
                    if let Some(account) = directory.accounts.iter().find(|row| row.enabled
                        && row.account_id == id && row.credential_ref.store_scope == directory.store_scope)
                    {
                        let scope = llm_runtime::accounts::AccountResourceScope {
                            store_scope: directory.store_scope.clone(),
                            account_id: account.account_id.clone(),
                            identity_generation: account.identity_generation,
                        };
                        result["accountScope"] = json!(serde_json::to_string(&scope).expect("account scope"));
                    }
                }
            }
            Ok::<_,Value>(result)
        }.await;
        result.unwrap_or_else(|error| error)
    }

    /// Transcribe bounded recorded audio and return the operation result as JSON.
    ///
    /// The request kind must be `recognition`; `mime_type` must be one of the
    /// supported recorded formats (`audio/wav`, `audio/x-wav`, `audio/mp4`,
    /// `audio/m4a`, `audio/mpeg`, `audio/flac`, or `audio/webm`).
    pub async fn transcribe(&self, input: &str, bytes: Vec<u8>, mime_type: &str) -> String {
        self.run(input, audio::AudioOperation::FileTranscription, |request, route, client, options| async move {
            if bytes.is_empty() || bytes.len() > request.max_payload_bytes {
                return Err(AudioCallFailure::local(
                    "invalid_request",
                    "invalid bounded transcription input",
                ));
            }
            let extension = match mime_type {
                "audio/wav" | "audio/x-wav" => "wav",
                "audio/mp4" | "audio/m4a" => "m4a",
                "audio/mpeg" => "mp3",
                "audio/flac" => "flac",
                "audio/webm" => "webm",
                _ => return Err(AudioCallFailure::local("unsupported", "unsupported recorded audio format")),
            };
            let caps = client.audio().capabilities(&route).map_err(AudioCallFailure::provider)?;
            let language = caps.operation(audio::AudioOperation::FileTranscription)
                .and_then(|descriptor| descriptor.language_hint_for_locale(request.language.as_deref()));
            let output = client.audio()
                .transcribe(
                    &route,
                    audio::AudioInput::from_bytes(
                        format!("recording.{extension}"),
                        mime_type,
                        bytes,
                    ),
                    &audio::TranscriptionRequest {
                        model: request.cloud.model_id,
                        language,
                        raw_format: None,
                    },
                    &options,
                )
                .await
                .map_err(AudioCallFailure::provider)?;
            Ok(json!({"text":output.text,"language":output.language,"usage":output.usage,"usageContext":{"operationId":request.operation_id,"profileId":route.profile_name,"accountScope":route.account_scope,"modelId":output.model,"providerId":output.provider_id}}))
        })
        .await
    }

    /// Synthesize bounded nonempty text and return playable PCM audio as JSON.
    ///
    /// The request kind must be `speech`; the selected route must return mono
    /// PCM16 audio with a positive sample rate.
    pub async fn synthesize(&self, input: &str, text: &str) -> String {
        self.run(input, audio::AudioOperation::Synthesis, |request,route,client,options| async move {
            if text.trim().is_empty() || text.len() > request.max_payload_bytes.min(MAX_REQUEST_BYTES) { return Err(AudioCallFailure::local("invalid_request", "synthesis requires bounded nonempty text")); }
            let mut synthesis = audio::SynthesisRequest::new(text);
            let caps = client.audio().capabilities(&route).map_err(AudioCallFailure::provider)?;
            synthesis.language = caps.operation(audio::AudioOperation::Synthesis)
                .and_then(|descriptor| descriptor.language_hint_for_locale(request.language.as_deref()));
            synthesis.model=request.cloud.model_id; synthesis.voice=request.voice;
            let output=client.audio().synthesize(&route,&synthesis,&options).await.map_err(AudioCallFailure::provider)?;
            let audio::AudioOutput::Stream(stream)=output else { return Err(AudioCallFailure::local("unsupported", "this route returns a provider URL rather than playable PCM")); };
            let audio=stream.collect(request.max_payload_bytes).await.map_err(AudioCallFailure::provider)?;
            if audio.metadata.format != audio::AudioFormat::Pcm16Le || audio.metadata.channels != Some(1)
                || audio.bytes.is_empty() || audio.bytes.len()%2!=0 { return Err(AudioCallFailure::local("unsupported", "provider did not return PCM16 mono audio")); }
            let rate=audio.metadata.sample_rate_hz.filter(|rate| *rate>0).ok_or_else(|| AudioCallFailure::local("unavailable", "provider PCM audio is missing its sample rate"))?;
            let mut result = json!({"sampleRateHz":rate,"usage":audio.usage,"usageContext":{"operationId":request.operation_id,"profileId":audio.metadata.route.profile_name,"accountScope":audio.metadata.route.account_scope,"modelId":audio.metadata.model,"providerId":audio.metadata.provider_id}});
            result["pcmBase64"] = Value::String(STANDARD.encode(audio.bytes));
            Ok(result)
        }).await
    }

    async fn run<F, Fut>(&self, input: &str, expected: audio::AudioOperation, execute: F) -> String
    where
        F: FnOnce(AudioRequest, audio::AudioRoute, sdk::LlmClient, sdk::RequestOptions) -> Fut,
        Fut: std::future::Future<Output = Result<Value, AudioCallFailure>>,
    {
        let request = match self.parse(input) {
            Ok(request) => request,
            Err(error) => return error.to_string(),
        };
        let deadline = tokio::time::Instant::now() + Duration::from_millis(request.timeout_ms);
        let identity = request.operation_id.clone();
        let cancel = CancellationToken::new();
        {
            let mut pending = self
                .pending
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if pending.contains_key(&identity) {
                return failure("busy", "audio operation identity is already active").to_string();
            }
            pending.insert(identity.clone(), cancel.clone());
        }
        let _guard = PendingGuard {
            host: self,
            identity,
        };
        let work = async {
            let op = request_operation(&request)?;
            if op != expected {
                return Err(failure(
                    "invalid_request",
                    "audio operation does not match request",
                ));
            }
            let mut selected = self.select_audio(&request).await?;
            let caps = selected
                .client
                .audio()
                .capabilities(&selected.route)
                .map_err(|_| failure("unsupported", "audio profile is unavailable"))?;
            validate_audio_controls(&request, op, &caps)?;
            let options = sdk::RequestOptions {
                credential: Some(selected.credential.service_token().ok_or_else(|| {
                    failure("unsupported", "voice login cannot be used as a service key")
                })?),
                account_scope: Some(selected.route.account_scope.clone()),
                total_timeout: Some(
                    deadline.saturating_duration_since(tokio::time::Instant::now()),
                ),
                ..Default::default()
            };
            let result = execute(request, selected.route, selected.client, options).await;
            match &result {
                Ok(_) => selected.account.succeeded().await,
                Err(error) => {
                    if let Some(error) = error.provider.as_ref() {
                        selected.account.failed_audio(error).await;
                    }
                }
            }
            result.map_err(|error| error.into_value(selected.account.account_id.as_deref()))
        };
        let result = tokio::select! { biased;
            _ = cancel.cancelled() => Err(failure("cancelled", "audio operation cancelled")),
            result = tokio::time::timeout_at(deadline, work) => result.unwrap_or_else(|_| Err(failure("timeout", "audio operation deadline exceeded"))),
        };
        result.unwrap_or_else(|error| error).to_string()
    }
}

fn request_operation(request: &AudioRequest) -> Result<audio::AudioOperation, Value> {
    match request.kind.as_str() {
        "recognition" => Ok(audio::AudioOperation::FileTranscription),
        "speech" => Ok(audio::AudioOperation::Synthesis),
        "realtime" if request.interaction.as_deref() == Some("chat_voice") => {
            Ok(audio::AudioOperation::ChatReply)
        }
        "realtime" => Ok(audio::AudioOperation::NativeRealtime),
        _ => Err(failure("invalid_request", "unknown audio operation kind")),
    }
}

// Check only candidates eligible for this SDK operation. Never acquire a
// recovery lease during preview or confuse an expired cooldown with a block.
fn account_block<'a>(
    snapshot: &AccountSnapshot,
    scope: &str,
    profiles: impl Iterator<Item = &'a str>,
    now_ms: u64,
) -> Option<&'static str> {
    let pinned = if scope == UNBOUND_ACCOUNT_SCOPE {
        None
    } else {
        Some(serde_json::from_str::<llm_runtime::accounts::AccountResourceScope>(scope).ok()?)
    };
    // Index this snapshot only. Never reuse health across account generations or attempts.
    let accounts: HashMap<_, _> = snapshot
        .accounts
        .iter()
        .map(|a| (a.account_id.as_str(), a))
        .collect();
    let health_by_identity: HashMap<_, _> = snapshot
        .health
        .iter()
        .map(|h| ((h.account_id.as_str(), h.identity_generation), h))
        .collect();
    let mut issue = None;
    for profile in profiles {
        let id = profile.strip_prefix("account.")?;
        let account = accounts.get(id)?;
        if !account.enabled
            || account.credential_ref.store_scope != snapshot.store_scope
            || pinned.as_ref().is_some_and(|p| {
                p.account_id != id
                    || p.identity_generation != account.identity_generation
                    || p.store_scope != account.credential_ref.store_scope
            })
        {
            continue;
        }
        let health = health_by_identity.get(&(id, account.identity_generation))?;
        if health
            .cooldown_until_ms
            .is_some_and(|until| until <= now_ms)
        {
            return None;
        }
        let reason = match health.status {
            AccountHealthStatus::QuotaExhausted => "quota_exhausted",
            AccountHealthStatus::NeedsAuth => "needs_auth",
            AccountHealthStatus::CoolingDown
                if health.reason.as_deref() == Some("rate_limited") =>
            {
                "rate_limited"
            }
            AccountHealthStatus::Ready => return None,
            _ => "accounts_unavailable",
        };
        issue = Some(match issue {
            Some(previous) if previous != reason => "accounts_unavailable",
            _ => reason,
        });
    }
    issue
}

fn validate_audio_controls(
    request: &AudioRequest,
    operation: audio::AudioOperation,
    caps: &audio::AudioCapabilities,
) -> Result<(), Value> {
    if !caps.supports(operation) {
        return Err(failure(
            "unsupported",
            "selected provider does not support this audio operation",
        ));
    }
    let model = caps
        .model(operation, request.cloud.model_id.as_deref())
        .map_err(|_| failure("unsupported", "selected audio model is unsupported"))?;
    if request.voice.as_ref().is_some_and(|voice| {
        !model.voices.is_empty() && !model.voices.iter().any(|entry| &entry.id == voice)
    }) {
        return Err(failure(
            "unsupported",
            "selected audio voice is unsupported",
        ));
    }
    if operation == audio::AudioOperation::Synthesis
        && (!model.formats.contains(&audio::AudioFormat::Pcm16Le)
            || request
                .rate
                .is_some_and(|rate| !rate.is_finite() || (rate - 1.0).abs() > f32::EPSILON))
    {
        return Err(failure(
            "unsupported",
            "selected audio output format or speech rate is unsupported",
        ));
    }
    Ok(())
}

struct PendingGuard<'a> {
    host: &'a AudioProviderHost,
    identity: String,
}
impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        self.host
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.identity);
    }
}
/// Construct the standard structured audio error object returned by this host.
pub fn failure(kind: &str, message: &str) -> Value {
    json!({"error":{"kind":kind,"message":message}})
}
fn invalid_account_binding() -> Value {
    failure(
        "invalid_request",
        "the audio account binding is no longer valid",
    )
}
fn service_failure(error: llm_runtime::LlmError) -> Value {
    match error {
        llm_runtime::LlmError::AllAccountsUnavailable {
            accounts,
            earliest_recovery_ms,
        } => {
            json!({"error":{"kind":"all_accounts_unavailable","message":"all eligible audio accounts are unavailable",
            "accounts":accounts.iter().map(|account| account.as_public_failure()).collect::<Vec<_>>(),"earliestRecoveryMs":earliest_recovery_ms}})
        }
        llm_runtime::LlmError::UnsupportedCapability { .. } => failure(
            "unsupported",
            "selected audio operation is unavailable for this account",
        ),
        llm_runtime::LlmError::Authentication { .. } | llm_runtime::LlmError::OAuthRefreshDead => {
            failure(
                "needs_configuration",
                "the selected audio account requires authentication",
            )
        }
        llm_runtime::LlmError::InvalidRequest { .. } => invalid_account_binding(),
        _ => failure("unavailable", "the selected audio account is unavailable"),
    }
}

// Streaming Chat replies and direct speech requests use the same public codes.
fn account_failure_reason(kind: sdk::protocol::LlmErrorKind) -> Option<&'static str> {
    use sdk::protocol::LlmErrorKind;
    match kind {
        LlmErrorKind::QuotaExceeded => Some("quota_exhausted"),
        LlmErrorKind::RateLimited => Some("rate_limited"),
        LlmErrorKind::Authentication => Some("needs_auth"),
        LlmErrorKind::PermissionDenied => Some("access_denied"),
        _ => None,
    }
}

fn provider_failure(error: audio::AudioError) -> Value {
    use sdk::providers::openai::audio::AudioError as OpenAiError;
    // Preserve a useful status without returning provider bodies, identifiers,
    // or error messages that could echo credentials supplied in a request.
    let mut classification = None;
    let status = error
        .source
        .as_deref()
        .and_then(|source| source.downcast_ref::<OpenAiError>())
        .and_then(|source| match source {
            OpenAiError::Provider { status, body, .. } => {
                classification = Some(
                    sdk::codecs::openai::chat::classify_error(*status, body, None, false).kind(),
                );
                Some(*status)
            }
            OpenAiError::Llm(source) => {
                classification = Some(source.kind());
                match source.classification_source() {
                    sdk::protocol::LlmError::ProviderResponse { status, .. } => Some(*status),
                    _ => None,
                }
            }
            _ => None,
        });
    let reason = classification.and_then(account_failure_reason);
    let (kind, message) = match error.kind {
        audio::AudioErrorKind::InvalidRequest => {
            ("invalid_request", "audio request validation failed")
        }
        audio::AudioErrorKind::Unsupported => {
            ("unsupported", "selected audio operation is unsupported")
        }
        audio::AudioErrorKind::Unavailable => {
            ("unavailable", "selected audio service is unavailable")
        }
        audio::AudioErrorKind::MediaTooLarge => (
            "media_too_large",
            "audio payload exceeds the provider limit",
        ),
        audio::AudioErrorKind::Provider => {
            ("provider_error", "selected audio provider request failed")
        }
    };
    let message = status
        .map(|status| format!("audio provider returned HTTP {status}"))
        .unwrap_or_else(|| message.to_owned());
    let mut result = json!({"error":{"kind":kind,"message":message,"dispatch":error.dispatch}});
    if let Some(reason) = reason {
        result["error"]["reasonCode"] = json!(reason);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    pub(crate) struct NativeWireCapture {
        pub(crate) sent: Mutex<Vec<(String, Vec<u8>)>>,
        pub(crate) rejection: Option<u16>,
    }
    #[async_trait::async_trait]
    impl sdk::Transport for NativeWireCapture {
        async fn send(
            &self,
            request: sdk::HttpRequest,
        ) -> Result<sdk::StreamResponse, sdk::protocol::LlmError> {
            self.respond(request.url, request.body.to_vec())
        }
        async fn send_stream(
            &self,
            mut request: sdk::HttpStreamRequest,
        ) -> Result<sdk::StreamResponse, sdk::protocol::LlmError> {
            use futures::StreamExt;
            let mut bytes = Vec::new();
            while let Some(chunk) = request.body.next().await {
                bytes.extend_from_slice(&chunk?);
            }
            self.respond(request.url, bytes)
        }
    }
    impl NativeWireCapture {
        fn respond(
            &self,
            url: String,
            body: Vec<u8>,
        ) -> Result<sdk::StreamResponse, sdk::protocol::LlmError> {
            use futures::StreamExt;
            let chat = url.ends_with("/chat/completions");
            let transcription = url.ends_with("/audio/transcriptions");
            self.sent.lock().unwrap().push((url, body));
            if let Some(status) = self.rejection {
                return Ok(sdk::StreamResponse {
                    status,
                    headers: vec![("content-type".into(), "application/json".into())],
                    body: futures::stream::once(async {
                        Ok(bytes::Bytes::from_static(
                            br#"{"error":{"message":"private-provider-detail","code":"insufficient_quota"}}"#,
                        ))
                    })
                    .boxed(),
                });
            }
            let response = if chat {
                bytes::Bytes::from_static(b"data: {\"id\":\"a\",\"model\":\"gpt-audio-1.5\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"audio\":{\"data\":\"AQI=\"}},\"finish_reason\":null}]}\n\ndata: {\"id\":\"a\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
            } else if transcription {
                bytes::Bytes::from_static(br#"{"text":"audio contract verified"}"#)
            } else {
                bytes::Bytes::from_static(&[0, 0, 1, 0])
            };
            Ok(sdk::StreamResponse {
                status: 200,
                headers: vec![(
                    "content-type".into(),
                    if chat {
                        "text/event-stream"
                    } else if transcription {
                        "application/json"
                    } else {
                        "audio/pcm"
                    }
                    .into(),
                )],
                body: futures::stream::once(async move { Ok(response) }).boxed(),
            })
        }
    }
    #[tokio::test]
    async fn device_locale_is_translated_before_native_audio_dispatch() {
        let wire = Arc::new(NativeWireCapture::default());
        let host = AudioProviderHost::test_with_transport(wire.clone(), Some("host-test-key"));
        let mut synthesis = request("speech");
        synthesis["language"] = json!("en-US");
        let result: Value =
            serde_json::from_str(&host.synthesize(&synthesis.to_string(), "hello").await).unwrap();
        assert!(result.get("error").is_none(), "{result}");
        assert_eq!(result["sampleRateHz"], 24000);
        let selected_scope = result["usageContext"]["accountScope"]
            .as_str()
            .unwrap()
            .to_owned();
        let identity: llm_runtime::accounts::AccountResourceScope =
            serde_json::from_str(&selected_scope).unwrap();
        assert_eq!(identity.account_id, "00000000-0000-4000-8000-000000000001");
        assert_eq!(
            result["usageContext"]["profileId"],
            format!("account.{}", identity.account_id)
        );
        let mut recognition = request("recognition");
        recognition["language"] = json!("en-US");
        recognition["cloud"] = json!({"binding":"follow_session"});
        recognition["session"] = json!({"sessionId":"fixture-session","profileId":format!("account.{}", identity.account_id),"accountScope":selected_scope});
        let result: Value = serde_json::from_str(
            &host
                .transcribe(&recognition.to_string(), vec![1, 2, 3], "audio/wav")
                .await,
        )
        .unwrap();
        assert_eq!(result["text"], "audio contract verified");
        assert_eq!(result["usageContext"]["accountScope"], selected_scope);
        let sent = wire.sent.lock().unwrap();
        let speech: Value = serde_json::from_slice(&sent[0].1).unwrap();
        assert!(speech.get("language").is_none());
        assert_eq!(speech["response_format"], "pcm");
        let multipart = String::from_utf8_lossy(&sent[1].1);
        assert!(multipart.contains("name=\"language\"\r\n\r\nen\r\n"));
        assert!(!multipart.contains("en-US"));
    }

    #[test]
    fn audio_preflight_respects_the_pinned_identity_eligible_profiles_and_recovery() {
        let account = |id: &str| {
            json!({
                "accountId": id, "providerId": "openai", "displayName": "Fixture",
                "authKind": "api_key", "executionBindingId": "openai",
                "credentialRef": {"storeScope":"fixture","secretRef":format!("acct.{id}")},
                "enabled":true,"userPriority":0,"configRevision":1,"identityGeneration":1
            })
        };
        let mut snapshot: AccountSnapshot = serde_json::from_value(json!({
            "accounts":[account("a"), account("b")], "configRevision":1, "storeScope":"fixture",
            "health":[{"accountId":"a","identityGeneration":1,"status":"quota_exhausted",
                "cooldownUntilMs":1000,"healthRevision":1},
                {"accountId":"b","identityGeneration":1,"status":"ready","healthRevision":1}]
        }))
        .unwrap();
        let pinned =
            json!({"store_scope":"fixture","account_id":"a","identity_generation":1}).to_string();
        let profiles = ["account.a", "account.b"];
        assert_eq!(
            account_block(&snapshot, UNBOUND_ACCOUNT_SCOPE, profiles.into_iter(), 1),
            None
        );
        assert_eq!(
            account_block(&snapshot, &pinned, profiles.into_iter(), 1),
            Some("quota_exhausted")
        );
        assert_eq!(
            account_block(&snapshot, &pinned, profiles.into_iter(), 1000),
            None
        );
        assert_eq!(
            account_block(
                &snapshot,
                UNBOUND_ACCOUNT_SCOPE,
                ["account.a"].into_iter(),
                1
            ),
            Some("quota_exhausted")
        );
        let pinned_b =
            json!({"store_scope":"fixture","account_id":"b","identity_generation":1}).to_string();
        assert_eq!(
            account_block(&snapshot, &pinned_b, profiles.into_iter(), 1),
            None
        );
        snapshot.health[0].status = AccountHealthStatus::Ready;
        snapshot.health[1].status = AccountHealthStatus::QuotaExhausted;
        assert_eq!(
            account_block(&snapshot, &pinned_b, profiles.into_iter(), 1),
            Some("quota_exhausted")
        );
        assert_eq!(
            account_block(&snapshot, &pinned, profiles.into_iter(), 1),
            None
        );
        assert_eq!(
            account_block(&snapshot, UNBOUND_ACCOUNT_SCOPE, profiles.into_iter(), 1),
            None
        );
        snapshot.health[0].status = AccountHealthStatus::QuotaExhausted;
        assert_eq!(
            account_block(&snapshot, UNBOUND_ACCOUNT_SCOPE, profiles.into_iter(), 1),
            Some("quota_exhausted")
        );
        snapshot.accounts[1].identity_generation = 2;
        assert_eq!(
            account_block(&snapshot, &pinned_b, profiles.into_iter(), 1),
            None
        );
        snapshot.accounts[1].identity_generation = 1;
        snapshot.health[1].identity_generation = 2;
        assert_eq!(
            account_block(&snapshot, UNBOUND_ACCOUNT_SCOPE, profiles.into_iter(), 1),
            None
        );
    }

    #[tokio::test]
    async fn manual_speech_preview_pins_an_exact_credential_generation() {
        let wire = Arc::new(NativeWireCapture::default());
        let host = AudioProviderHost::test_with_transport(wire.clone(), Some("test-fixture"));
        let id = "00000000-0000-4000-8000-000000000001";
        let accounts: AccountSnapshot = serde_json::from_value(json!({
            "storeScope":"fixture","configRevision":1,"accounts":[{
                "accountId":id,"providerId":"openai","authKind":"api_key","executionBindingId":"openai",
                "displayName":"Fixture","enabled":true,"credentialRef":{"storeScope":"fixture","secretRef":format!("acct.{id}")},
                "identityGeneration":1,"configRevision":1,"userPriority":0
            }]})).unwrap();
        for kind in ["speech", "recognition"] {
            let mut query = request(kind);
            query["cloud"]["profileId"] = json!(format!("account.{id}"));
            let preview = host
                .capability_value(&query.to_string(), Some(&accounts))
                .await;
            let scope = preview["accountScope"]
                .as_str()
                .expect("exact account scope");
            query["expectedAccountScope"] = json!(scope);
            let parsed = host.parse(&query.to_string()).unwrap();
            assert_eq!(host.resolve(&parsed).unwrap().account_scope, scope);
            query["cloud"]["profileId"] = json!("account.other");
            assert!(host
                .resolve(&host.parse(&query.to_string()).unwrap())
                .is_err());
        }
        assert!(wire.sent.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn realtime_preview_identifies_the_managed_account_without_sending_media() {
        let wire = Arc::new(NativeWireCapture::default());
        let host = AudioProviderHost::test_with_transport(wire.clone(), Some("host-test-key"));
        let id = "00000000-0000-4000-8000-000000000001";
        let accounts: AccountSnapshot = serde_json::from_value(json!({
            "storeScope":"fixture", "configRevision":1,
            "accounts":[{"accountId":id,"providerId":"openai","authKind":"api_key",
                "executionBindingId":"openai","displayName":"Fixture","enabled":true,
                "credentialRef":{"storeScope":"fixture","secretRef":format!("acct.{id}")},
                "identityGeneration":1,"configRevision":1,"userPriority":0}]
        }))
        .unwrap();
        let host = host.with_managed_accounts(&accounts.accounts);
        for profile in ["openai".to_owned(), format!("account.{id}")] {
            let mut query = request("realtime");
            query["cloud"]["profileId"] = json!(profile);
            query["cloud"]["modelId"] = json!("gpt-realtime-2.1");
            let preview = host
                .capability_value(&query.to_string(), Some(&accounts))
                .await;
            assert_eq!(preview["readiness"], "ready", "{preview}");
            assert_eq!(preview["profileId"], profile);
            let scope: llm_runtime::accounts::AccountResourceScope =
                serde_json::from_str(preview["accountScope"].as_str().unwrap()).unwrap();
            assert_eq!(scope.account_id, id);
            assert_eq!(scope.store_scope, "fixture");
            assert_eq!(scope.identity_generation, 1);
            query["cloud"]["binding"] = json!("follow_session");
            query["session"] = json!({"sessionId":"s","profileId":profile,
                "accountScope":preview["accountScope"]});
            assert!(host
                .resolve(&host.parse(&query.to_string()).unwrap())
                .is_ok());
            query["session"]["accountScope"] = json!(json!({
                "store_scope":"fixture","account_id":id,"identity_generation":2
            })
            .to_string());
            let stale = host
                .capability_value(&query.to_string(), Some(&accounts))
                .await;
            assert_eq!(stale["error"]["kind"], "invalid_request");
            assert!(!preview.to_string().contains("host-test-key"));
        }
        assert!(wire.sent.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn desktop_preflight_reports_exhausted_keys_without_calling_the_provider() {
        let wire = Arc::new(NativeWireCapture::default());
        let host = AudioProviderHost::test_with_transport(wire.clone(), Some("host-test-key"));
        let id = "00000000-0000-4000-8000-000000000001";
        let accounts: AccountSnapshot = serde_json::from_value(json!({
            "storeScope":"fixture", "configRevision":1,
            "accounts":[{"accountId":id,"providerId":"openai","authKind":"api_key",
                "executionBindingId":"openai","displayName":"Fixture","enabled":true,
                "credentialRef":{"storeScope":"fixture","secretRef":format!("acct.{id}")},
                "identityGeneration":1,"configRevision":1,"userPriority":0}],
            "health":[{"accountId":id,"identityGeneration":1,"status":"quota_exhausted","healthRevision":1}]
        })).unwrap();
        let mut query = request("recognition");
        query["cloud"] = json!({"binding":"follow_session"});
        query["session"] =
            json!({"sessionId":"s","profileId":"openai","accountScope":UNBOUND_ACCOUNT_SCOPE});
        let response = host
            .capabilities_with_accounts(&query.to_string(), Some(&accounts))
            .await;
        let parsed: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(parsed["accountIssue"], "quota_exhausted", "{response}");
        assert_eq!(parsed["supported"], true);
        assert!(!parsed["models"].as_array().unwrap().is_empty());
        assert_eq!(
            host.credential_probes
                .load(std::sync::atomic::Ordering::Relaxed),
            0
        );
        assert!(!response.contains("host-test-key"));
        assert!(wire.sent.lock().unwrap().is_empty());
    }

    #[test]
    fn audio_provider_classification_distinguishes_quota_and_throttling_without_body_text() {
        for (status, code, expected) in [
            (429, "insufficient_quota", "quota_exhausted"),
            (429, "rate_limit_exceeded", "rate_limited"),
            (401, "invalid_api_key", "needs_auth"),
            (403, "forbidden", "access_denied"),
        ] {
            let result = provider_failure(audio::AudioError {
                kind: audio::AudioErrorKind::Provider,
                dispatch: audio::AudioDispatch::Rejected,
                message: "private-canary".into(),
                source: Some(Box::new(
                    sdk::providers::openai::audio::AudioError::Provider {
                        status,
                        request_id: None,
                        body: json!({"error":{"code":code,"message":"private-canary"}}),
                    },
                )),
            });
            assert_eq!(result["error"]["reasonCode"], expected);
            assert!(!result.to_string().contains("private-canary"));
        }
    }

    #[test]
    fn provider_failure_preserves_status_without_echoing_sensitive_details() {
        let error = audio::AudioError {
            kind: audio::AudioErrorKind::Provider,
            dispatch: audio::AudioDispatch::Rejected,
            message: "private-canary".into(),
            source: Some(Box::new(
                sdk::providers::openai::audio::AudioError::Provider {
                    status: 429,
                    request_id: Some("private-canary".into()),
                    body: json!({"error":{"message":"private-canary"}}),
                },
            )),
        };
        let output = provider_failure(error);
        assert_eq!(
            output["error"]["message"],
            "audio provider returned HTTP 429"
        );
        assert!(!output.to_string().contains("private-canary"));
    }

    #[tokio::test]
    async fn rejected_speech_reports_only_the_selected_managed_account() {
        let wire = Arc::new(NativeWireCapture {
            rejection: Some(429),
            ..Default::default()
        });
        let host = AudioProviderHost::test_with_transport(wire.clone(), Some("private-key"));
        let input = request("speech").to_string();
        let local: Value = serde_json::from_str(&host.synthesize(&input, "").await).unwrap();
        assert_eq!(local["error"]["kind"], "invalid_request");
        assert!(local.get("selectedAccountId").is_none());
        let output: Value =
            serde_json::from_str(&host.synthesize(&input, "private-text").await).unwrap();
        assert_eq!(wire.sent.lock().unwrap().len(), 1);
        assert_eq!(
            output,
            json!({
                "selectedAccountId":"00000000-0000-4000-8000-000000000001",
                "error":{
                    "kind":"provider_error",
                    "message":"audio provider returned HTTP 429",
                    "dispatch":"rejected",
                    "reasonCode":"quota_exhausted"
                }
            })
        );
    }

    fn host() -> AudioProviderHost {
        AudioProviderHost::test_empty()
    }

    fn request(kind: &str) -> Value {
        json!({"operationId":"test-operation","kind":kind,
            "cloud":{"binding":"explicit_profile","profileId":"openai","modelId":null}})
    }

    #[test]
    fn following_session_requires_exact_profile_and_account() {
        let host = host();
        let mut value = request("speech");
        value["cloud"] = json!({"binding":"follow_session"});
        let parsed = host.parse(&value.to_string()).unwrap();
        assert_eq!(
            host.resolve(&parsed).unwrap_err()["error"]["kind"],
            "needs_configuration"
        );
        value["session"] =
            json!({"sessionId":"s1","profileId":"exact-profile","accountScope":"account-2"});
        let route = host
            .resolve(&host.parse(&value.to_string()).unwrap())
            .unwrap();
        assert_eq!(route.profile_name, "exact-profile");
        assert_eq!(route.account_scope, "account-2");
    }

    #[test]
    fn explicit_profile_ignores_chat_session_and_enforces_bounds() {
        let host = host();
        let mut value = request("speech");
        value["session"] = json!({"sessionId":"s1","profileId":"different","accountScope":"wrong"});
        let route = host
            .resolve(&host.parse(&value.to_string()).unwrap())
            .unwrap();
        assert_eq!(route.profile_name, "openai");
        assert_eq!(
            route.account_scope,
            lingxi_core::host::provider_accounts::UNBOUND_ACCOUNT_SCOPE
        );
        value["maxPayloadBytes"] = json!(MAX_AUDIO_BYTES + 1);
        assert!(host.parse(&value.to_string()).is_err());
    }

    #[tokio::test]
    async fn unsupported_model_and_rate_fail_before_credentials_or_dispatch() {
        let host = host();
        let mut value = request("speech");
        value["cloud"]["modelId"] = json!("chat-only-model");
        let output: Value =
            serde_json::from_str(&host.synthesize(&value.to_string(), "hello").await).unwrap();
        assert_eq!(output["error"]["kind"], "unsupported");
        value["cloud"]["modelId"] = Value::Null;
        value["rate"] = json!(2.0);
        let output: Value =
            serde_json::from_str(&host.synthesize(&value.to_string(), "hello").await).unwrap();
        assert_eq!(output["error"]["kind"], "unsupported");
        assert!(host.pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn empty_managed_directory_never_dispatches_with_a_base_credential() {
        let wire = Arc::new(NativeWireCapture::default());
        let host = AudioProviderHost::test_with_transport(wire.clone(), None);
        let result: Value = serde_json::from_str(
            &host
                .synthesize(&request("speech").to_string(), "hello")
                .await,
        )
        .unwrap();
        assert_eq!(result["error"]["kind"], "all_accounts_unavailable");
        assert!(wire.sent.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn capability_preflight_does_not_expose_or_guess_credentials() {
        let host = host();
        let value = request("speech");
        let output: Value =
            serde_json::from_str(&host.capabilities(&value.to_string()).await).unwrap();
        assert_eq!(output["supported"], true);
        assert_eq!(output["readiness"], "needs_configuration");
        assert_eq!(output["profileId"], "openai");
        assert!(output.get("apiKey").is_none());
        assert!(host.pending.lock().unwrap().is_empty());
        let mut invalid = request("speech");
        invalid["cloud"]["modelId"] = json!("chat-only-model");
        let invalid: Value =
            serde_json::from_str(&host.capabilities(&invalid.to_string()).await).unwrap();
        assert_eq!(invalid["supported"], true);
        assert_eq!(invalid["readiness"], "needs_configuration");
        assert_eq!(invalid["reason"], "select a supported audio model");
    }
}
