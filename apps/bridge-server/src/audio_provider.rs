//! Bounded stdin/stdout service for host audio without booting an Agent.

use base64::{engine::general_purpose::STANDARD, Engine};
use lingxi_core::types::utf16_json::Utf16JsonProjection;
use serde::Deserialize;
use serde_json::{value::RawValue, Value};
use std::{collections::BTreeMap, io::Read, sync::Arc};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Envelope {
    profiles_json: Option<String>,
    region: Option<String>,
    /// Canonical private credential envelope; nested fields remain snake_case.
    credentials: Box<RawValue>,
    kind: String,
    request: Value,
    audio_base64: Option<String>,
    mime_type: Option<String>,
    text: Option<String>,
    expected_voice: Option<VoiceRoute>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceRoute {
    profile_id: String,
    model_id: Option<String>,
}

pub async fn run() -> anyhow::Result<()> {
    const LIMIT: u64 = 17 * 1024 * 1024;
    let mut input = Vec::new();
    std::io::stdin()
        .lock()
        .take(LIMIT + 1)
        .read_to_end(&mut input)?;
    let result = if input.len() as u64 > LIMIT {
        audio_provider::failure("invalid_request", "audio service request is too large").to_string()
    } else {
        let parsed = serde_json::from_slice::<Envelope>(&input);
        drop(input);
        match parsed {
            Ok(envelope) => execute(envelope).await,
            Err(_) => audio_provider::failure("invalid_request", "invalid audio service request")
                .to_string(),
        }
    };
    println!("{result}");
    Ok(())
}

async fn execute(envelope: Envelope) -> String {
    let unavailable = || {
        audio_provider::failure("unavailable", "audio provider settings are unavailable")
            .to_string()
    };
    let mut profiles = envelope.profiles_json;
    let mut region = envelope.region;
    if profiles.is_none() || region.is_none() {
        let Ok(cfg) = crate::boot::resolve_desktop_config(&crate::boot::BridgeArgs {
            packaged_credential_stdin_only: true,
            ..Default::default()
        }) else {
            return unavailable();
        };
        if region.is_none() {
            region = Some(
                match harness_runtime::desktop::resolve_provider_region(
                    &cfg,
                    &crate::settings_bridge::empty_settings_source(),
                ) {
                    Ok(llm_runtime::Region::ChinaMainland) => "china_mainland".into(),
                    Ok(llm_runtime::Region::International) => "international".into(),
                    Err(error) => return settings_failure_json(&error),
                },
            );
        }
        if profiles.is_none() {
            profiles = serde_json::to_string(&cfg.provider_profiles.unwrap_or_default()).ok();
        }
    }
    let (Some(profiles), Some(region)) = (profiles, region) else {
        return unavailable();
    };
    let host = account_host(&profiles, &region, envelope.credentials).await;
    let (host, accounts) = match host {
        Ok(host) => host,
        Err(error) => return audio_provider::failure("needs_configuration", &error).to_string(),
    };
    // A settings refresh shares one directory and credential load. Business
    // requests still get their own fresh account admission and route validation.
    if envelope.kind == "preview_batch" {
        let Some(requests) = envelope
            .request
            .as_array()
            .filter(|items| (1..=3).contains(&items.len()))
        else {
            return audio_provider::failure("invalid_request", "invalid audio preview batch")
                .to_string();
        };
        let mut previews = Vec::with_capacity(requests.len());
        for request in requests {
            // An isolated recording needs the concrete recipient before review.
            let directory = (request["kind"] == "realtime").then_some(&accounts);
            previews.push(host.capability_value(&request.to_string(), directory).await);
        }
        return Value::Array(previews).to_string();
    }
    let request = envelope.request.to_string();
    if matches!(envelope.kind.as_str(), "transcribe" | "synthesize") {
        // Admission and dispatch use the same freshly loaded credentials. Never use
        // preview readiness to authorize sending media to a service.
        let capability = host.capability_value(&request, Some(&accounts)).await;
        if let Err(error) = admit(&capability, envelope.expected_voice.as_ref()) {
            return error.to_string();
        }
    }
    match envelope.kind.as_str() {
        "preview" => host.capabilities(&request).await,
        "capabilities" => {
            host.capabilities_with_accounts(&request, Some(&accounts))
                .await
        }
        "transcribe" => {
            let Some(audio) = envelope.audio_base64 else {
                return audio_provider::failure(
                    "invalid_request",
                    "transcription input is missing",
                )
                .to_string();
            };
            if audio.len() > 16 * 1024 * 1024 {
                return audio_provider::failure(
                    "media_too_large",
                    "transcription input is too large",
                )
                .to_string();
            }
            match STANDARD.decode(audio) {
                Ok(bytes) => {
                    host.transcribe(
                        &request,
                        bytes,
                        envelope.mime_type.as_deref().unwrap_or("audio/wav"),
                    )
                    .await
                }
                Err(_) => audio_provider::failure(
                    "invalid_request",
                    "invalid transcription audio encoding",
                )
                .to_string(),
            }
        }
        "synthesize" => {
            host.synthesize(&request, envelope.text.as_deref().unwrap_or(""))
                .await
        }
        _ => audio_provider::failure("invalid_request", "unknown audio service operation")
            .to_string(),
    }
}
fn admit(cap: &Value, voice: Option<&VoiceRoute>) -> Result<(), Value> {
    if cap.get("error").is_some() {
        return Err(cap.clone());
    }
    if let Some(reason) = cap["accountIssue"].as_str() {
        let mut error = audio_provider::failure("unavailable", "audio account unavailable");
        error["error"]["reasonCode"] = Value::from(reason);
        return Err(error);
    }
    if cap["supported"] != true
        || cap["readiness"] != "ready"
        || cap["profileId"].as_str().is_none()
    {
        let kind = if cap["supported"] == false {
            "unsupported"
        } else {
            "unavailable"
        };
        return Err(audio_provider::failure(
            kind,
            cap["reason"]
                .as_str()
                .unwrap_or("audio provider unavailable"),
        ));
    }
    if let Some(voice) = voice {
        if cap["profileId"].as_str() != Some(voice.profile_id.as_str())
            || cap["modelId"].as_str() != voice.model_id.as_deref()
        {
            return Err(audio_provider::failure(
                "invalid_request",
                "The selected voice belongs to a different audio profile or model",
            ));
        }
    }
    Ok(())
}

async fn account_host(
    profiles: &str,
    region: &str,
    input: Box<RawValue>,
) -> Result<
    (
        audio_provider::AudioProviderHost,
        lingxi_core::host::provider_accounts::AccountSnapshot,
    ),
    String,
> {
    let mut envelope = crate::boot::parse_credential_envelope(input.get().as_bytes())
        .map_err(|_| "invalid private audio credentials")?;
    drop(input);
    let snapshot = envelope
        .provider_accounts
        .ok_or("managed audio accounts are unavailable")?;
    let home = envelope
        .provider_account_home
        .ok_or("managed audio account storage is unavailable")?;
    if !home.is_absolute() {
        return Err("managed audio account storage is unavailable".into());
    }
    let root = home.clone();
    let snapshot = tokio::task::spawn_blocking(move || {
        crate::provider_accounts::validate_current_snapshot(&root, &snapshot).map(|()| snapshot)
    })
    .await
    .map_err(|_| "managed audio account storage is unavailable")?
    .map_err(|_| "managed audio account configuration changed")?;
    let region = match region {
        "china_mainland" => llm_runtime::Region::ChinaMainland,
        "international" => llm_runtime::Region::International,
        _ => return Err("audio requires an explicit supported usage region".into()),
    };
    let user_providers = if profiles.trim().is_empty() {
        BTreeMap::new()
    } else {
        serde_json::from_str(profiles).map_err(|_| "invalid audio provider configuration")?
    };
    let mut assembled = provider_config::assemble_for_region(
        provider_config::AssembleInputs {
            official_catalog: None,
            anthropic_api_base: "https://api.anthropic.com".into(),
            anthropic_models: vec![],
            anthropic_has_api_key: false,
            anthropic_has_oauth: false,
            user_providers,
            routing: None,
        },
        region,
    );
    if !assembled.warnings.is_empty() {
        return Err("invalid audio provider configuration".into());
    }
    let credentials = Arc::new(secret::CredentialManager::new(
        Arc::new(lingxi_core::host::InMemorySecureStorage::new()),
        Arc::new(platform_posix::PosixClock::new()),
        Arc::new(platform_posix::PosixHttp::new()),
    ));
    for account in &snapshot.accounts {
        credentials
            .set_account_credential_ephemeral(
                &account.credential_ref,
                envelope
                    .provider_account_credentials
                    .remove(&account.account_id),
            )
            .await
            .map_err(|_| "managed audio account credential unavailable")?;
    }
    let managed_accounts = snapshot.accounts.clone();
    let pool =
        harness_runtime::account_pool_store::assemble_pool(&mut assembled, snapshot, home.clone())
            .map_err(|_| "managed audio account configuration is unavailable")?;
    let credential_ids = assembled
        .credential_sources
        .iter()
        .map(|source| (source.profile_name.clone(), source.credential_id.clone()))
        .collect();
    let source = Arc::new(
        provider_config::MultiCredentialProvider::new(credentials)
            .with_account_version_root(home)
            .with_account_directory(pool.directory()),
    );
    let accounts = pool.snapshot();
    let model = llm_runtime::ModelRuntime::from_config(assembled.client_config)
        .map_err(|_| "invalid managed audio provider configuration")?
        .with_credential_provider(source)
        .with_account_pool(pool);
    let transport =
        http_client::provider_transport().map_err(|_| "audio transport is unavailable")?;
    let services = model
        .provider_services(region, Arc::new(transport))
        .map_err(|_| "managed audio provider services are unavailable")?;
    Ok((
        audio_provider::AudioProviderHost::from_provider_services(services, credential_ids)
            .with_managed_accounts(&managed_accounts),
        accounts,
    ))
}

fn settings_failure_json(error: &lingxi_core::settings::SettingsError) -> String {
    let error = Utf16JsonProjection::object(vec![
        ("kind".into(), Utf16JsonProjection::from("unavailable")),
        ("message".into(), error.message_projection()),
    ])
    .expect("audio settings error has unique JSON object fields");
    Utf16JsonProjection::object(vec![("error".into(), error)])
        .expect("audio settings error has a valid response object")
        .to_json_string()
        .expect("audio settings response serializes")
}

#[cfg(test)]
mod source_error_tests {
    use super::settings_failure_json;
    use lingxi_core::settings::SettingsError;
    use lingxi_core::types::utf16_json::Utf16JsonProjection;

    #[tokio::test]
    async fn managed_audio_requires_an_account_directory() {
        let envelope: super::Envelope = serde_json::from_value(serde_json::json!({
            "profilesJson":"{}", "region":"international",
            "credentials":{}, "kind":"capabilities", "request":{
                "operationId":"fixture-op", "kind":"speech", "cloud":{"binding":"explicit_profile","profileId":"openai"}
            }
        })).unwrap();
        let output = super::execute(envelope).await;
        let value: serde_json::Value = serde_json::from_str(&output).unwrap();
        assert_eq!(value["error"]["kind"], "needs_configuration");
    }

    #[test]
    fn embedded_credentials_obey_the_same_size_limit_as_stdin() {
        let too_large = vec![b' '; crate::boot::MAX_STDIN_CREDENTIAL_BYTES + 1];
        assert!(crate::boot::parse_credential_envelope(&too_large)
            .unwrap_err()
            .contains("byte limit"));
    }

    #[test]
    fn media_admission_requires_ready_account_and_matching_voice() {
        let mut cap = serde_json::json!({"profileId":"a", "modelId":"m", "supported":true, "readiness":"ready"});
        assert!(super::admit(&cap, None).is_ok());
        let voice = super::VoiceRoute {
            profile_id: "a".into(),
            model_id: Some("wrong".into()),
        };
        assert_eq!(
            super::admit(&cap, Some(&voice)).unwrap_err()["error"]["kind"],
            "invalid_request"
        );
        cap["accountIssue"] = serde_json::json!("quota_exhausted");
        assert_eq!(
            super::admit(&cap, None).unwrap_err()["error"]["reasonCode"],
            "quota_exhausted"
        );
        cap["accountIssue"] = serde_json::Value::Null;
        cap["readiness"] = serde_json::json!("needs_configuration");
        assert!(super::admit(&cap, None).is_err());
    }

    #[test]
    fn audio_outer_envelope_preserves_canonical_private_nested_field_names() {
        let envelope: super::Envelope = serde_json::from_value(serde_json::json!({
            "profilesJson":"{}", "region":"international",
            "credentials":{"provider_account_home":"/fixture-brand-home","provider_accounts":null,"provider_account_credentials":{}},
            "kind":"capabilities", "request":{}
        })).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(envelope.credentials.get()).unwrap()
                ["provider_account_home"],
            "/fixture-brand-home"
        );
    }

    #[test]
    fn audio_requires_canonical_credentials_and_rejects_provider_key_map() {
        assert!(serde_json::from_value::<super::Envelope>(serde_json::json!({
            "profilesJson":"{}", "region":"international", "providerKeys":{"openai":"fixture-key"},
            "kind":"capabilities", "request":{}
        })).is_err());
        assert!(
            serde_json::from_value::<super::Envelope>(serde_json::json!({
                "profilesJson":"{}", "region":"international", "credentials":{},
                "providerKeys":{"openai":"fixture-key"}, "kind":"capabilities", "request":{}
            }))
            .is_err()
        );
    }

    #[test]
    fn settings_failure_stdout_json_keeps_source_surrogate() {
        let message = Utf16JsonProjection::root_string("�".into(), vec![0xd800]).unwrap();
        let diagnostics = Utf16JsonProjection::object(Vec::new()).unwrap();
        let error = SettingsError::source_failure("managed", message, diagnostics, None);
        let json = settings_failure_json(&error);

        assert_eq!(
            json,
            r#"{"error":{"kind":"unavailable","message":"\ud800"}}"#
        );
        let parsed = Utf16JsonProjection::parse(&json).unwrap();
        assert_eq!(parsed.string_units("/error/message"), Some(vec![0xd800]));
    }
}
