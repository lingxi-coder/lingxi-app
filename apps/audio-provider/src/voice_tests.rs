use super::*;
use lingxi_core::host::provider_accounts::{AccountAuthKind, AccountMetadata, CredentialRef};
use llm_runtime::services::AudioCredential;

fn host(credential: llm_runtime::Credential) -> AudioProviderHost {
    let mut config = provider_config::assemble(provider_config::AssembleInputs {
        official_catalog: None,
        anthropic_api_base: "https://api.anthropic.com".into(),
        anthropic_models: vec![],
        anthropic_has_api_key: false,
        anthropic_has_oauth: false,
        user_providers: BTreeMap::new(),
        routing: None,
    });
    let accounts: Vec<_> = ["openai", "openai-chatgpt", "gemini", "grok"]
        .into_iter()
        .enumerate()
        .map(|(index, binding)| {
            let id = format!("00000000-0000-4000-8000-00000000000{index}");
            let oauth = binding == "openai-chatgpt";
            AccountMetadata {
                account_id: id.clone(),
                provider_id: if oauth { "openai" } else { binding }.into(),
                display_name: binding.into(),
                auth_kind: if oauth {
                    AccountAuthKind::OAuth
                } else {
                    AccountAuthKind::ApiKey
                },
                execution_binding_id: binding.into(),
                credential_ref: CredentialRef {
                    store_scope: "fixture".into(),
                    secret_ref: format!("acct.{id}"),
                },
                enabled: true,
                additional_openai_models: false,
                user_priority: index as u32,
                config_revision: 1,
                identity_generation: 1,
            }
        })
        .collect();
    provider_config::assemble_account_profiles(&mut config, &accounts).unwrap();
    let pool = Arc::new(llm_runtime::accounts::AccountPool::new(
        accounts,
        Arc::new(llm_runtime::accounts::MemoryAccountPoolStore::default()),
    ));
    let client = llm_runtime::ModelRuntime::from_config(config.client_config)
        .unwrap()
        .with_account_pool(pool)
        .with_credential_provider(Arc::new(llm_runtime::StaticCredentialProvider::new(
            credential,
        )));
    AudioProviderHost::from_provider_services(
        client
            .provider_services(
                llm_runtime::Region::International,
                Arc::new(http_client::provider_transport().unwrap()),
            )
            .unwrap(),
        BTreeMap::new(),
    )
}
fn request(profile: &str, model: Option<&str>, mode: &str) -> String {
    json!({"operationId":"test-call","kind":"realtime","interaction":mode,
        "cloud":{"binding":"explicit_profile","profileId":profile,"modelId":model},
        "session":{"sessionId":"session","profileId":"openai-chatgpt","accountScope":"unbound"}})
    .to_string()
}
fn login() -> llm_runtime::Credential {
    llm_runtime::Credential::ChatGptOAuth {
        access_token: "fixture-token".into(),
        account_id: Some("workspace".into()),
        fedramp: false,
    }
}
#[tokio::test]
async fn live_preview_keeps_model_mode_and_account_separate() {
    let h = host(login());
    for (profile, model, interaction, readiness, agent) in [
        ("openai-chatgpt", None, "interruptible", "ready", false),
        (
            "openai-chatgpt",
            Some("gpt-live-1.1-codex"),
            "turn_based",
            "needs_configuration",
            false,
        ),
        (
            "openai-chatgpt",
            Some("gpt-realtime-2.1"),
            "interruptible",
            "needs_configuration",
            false,
        ),
        (
            "openai",
            Some("gpt-live-1.2"),
            "interruptible",
            "ready",
            false,
        ),
        (
            "openai",
            Some("gpt-live-1.1-codex"),
            "interruptible",
            "needs_configuration",
            false,
        ),
        ("openai", None, "turn_based", "ready", true),
        (
            "gemini",
            Some("gemini-live-duplex-1"),
            "interruptible",
            "ready",
            false,
        ),
        (
            "gemini",
            Some("gemini-live-duplex-1"),
            "turn_based",
            "needs_configuration",
            false,
        ),
        ("gemini", None, "interruptible", "needs_configuration", true),
        ("gemini", None, "turn_based", "ready", true),
        ("grok", None, "interruptible", "ready", false),
        ("grok", Some("grok-voice-3.0"), "turn_based", "ready", false),
    ] {
        let input = request(profile, model, interaction);
        let result = h.capabilities(&input).await;
        let v: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(v["readiness"], readiness, "{input} => {result}");
        assert_eq!(v["profileId"], profile);
        assert_eq!(v["agentConversation"], agent);
        if let Some(model) = model {
            assert_eq!(v["modelId"], model)
        }
        if !agent {
            assert_ne!(v["capabilities"]["tools"], true);
        }
        assert!(!result.contains("fixture-token"));
    }
}

#[tokio::test]
async fn mixed_accounts_do_not_convert_a_chatgpt_login_into_a_service_key() {
    let h = host(login());
    let input = request("openai-chatgpt", None, "interruptible");
    let selected = h.select_audio(&h.parse(&input).unwrap()).await.unwrap();
    assert!(matches!(selected.credential, AudioCredential::Codex(_)));
    assert!(selected.credential.service_token().is_none());
    assert!(selected.route.profile_name.ends_with("0001"));
    assert!(h
        .bound_services
        .service_credential(&selected.route.profile_name)
        .await
        .is_err());
    for (profile, model) in [
        ("openai-chatgpt", "gpt-live-1.2"),
        ("openai", "gpt-live-1.1-codex"),
    ] {
        assert!(h
            .select_audio(
                &h.parse(&request(profile, Some(model), "interruptible"))
                    .unwrap()
            )
            .await
            .is_err())
    }
    let h = host(llm_runtime::Credential::ApiKey("test-key".into()));
    let selected = h
        .select_audio(
            &h.parse(&request("openai", Some("gpt-live-1.2"), "interruptible"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(matches!(selected.credential, AudioCredential::Service(_)));
    assert!(selected.route.profile_name.ends_with("0000"));
    assert!(h.select_audio(&h.parse(&input).unwrap()).await.is_err());
}
