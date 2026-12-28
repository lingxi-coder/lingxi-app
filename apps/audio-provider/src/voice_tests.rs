use super::*;
use lingxi_core::host::provider_accounts::{
    AccountAuthKind, AccountMetadata, CredentialRef, ProviderAccountPolicy,
};
use llm_runtime::services::AudioCredential;

fn host(credential: llm_runtime::Credential) -> AudioProviderHost {
    mixed_host(
        Arc::new(llm_runtime::StaticCredentialProvider::new(credential)),
        Arc::new(tests::NativeWireCapture::default()),
    )
}

fn mixed_host(
    credentials: Arc<dyn llm_runtime::CredentialProvider>,
    transport: Arc<dyn sdk::Transport>,
) -> AudioProviderHost {
    let mut config = provider_config::assemble(provider_config::AssembleInputs {
        official_catalog: None,
        anthropic_api_base: "https://api.anthropic.com".into(),
        anthropic_models: vec![],
        anthropic_has_api_key: false,
        anthropic_has_oauth: false,
        user_providers: BTreeMap::new(),
        routing: None,
    });
    let accounts: Vec<_> = ["openai", "openai-chatgpt", "gemini", "grok", "openai"]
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
        accounts.clone(),
        Arc::new(llm_runtime::accounts::MemoryAccountPoolStore::default()),
    ));
    // Inference may use the key even when the session chose a subscription.
    // This must not change the audio operations authorized by that login.
    let mut snapshot = pool.snapshot();
    snapshot.config_revision += 1;
    snapshot.provider_policies.insert(
        "openai".into(),
        ProviderAccountPolicy {
            allow_subscription_to_metered: true,
        },
    );
    pool.refresh(snapshot).unwrap();
    let client = llm_runtime::ModelRuntime::from_config(config.client_config)
        .unwrap()
        .with_account_pool(pool)
        .with_credential_provider(credentials);
    AudioProviderHost::from_provider_services(
        client
            .provider_services(llm_runtime::Region::International, transport)
            .unwrap(),
        BTreeMap::new(),
    )
    .with_managed_accounts(&accounts)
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

#[derive(Debug)]
struct NoCredentialAccess;

impl llm_runtime::CredentialProvider for NoCredentialAccess {
    fn source<'a>(
        &'a self,
        _: &'a llm_runtime::CredentialScope,
    ) -> llm_runtime::BoxFuture<'a, Result<llm_runtime::CredentialSource, llm_runtime::LlmError>>
    {
        panic!("unsupported audio must not probe any credential source")
    }

    fn load<'a>(
        &'a self,
        _: &'a llm_runtime::CredentialScope,
    ) -> llm_runtime::BoxFuture<'a, Result<llm_runtime::Credential, llm_runtime::LlmError>> {
        panic!("unsupported audio must not load a credential")
    }
}

#[tokio::test]
async fn chatgpt_file_audio_cannot_borrow_a_metered_account() {
    let wire = Arc::new(tests::NativeWireCapture::default());
    let h = mixed_host(Arc::new(NoCredentialAccess), wire.clone());
    let id = "00000000-0000-4000-8000-000000000001";
    let account = format!("account.{id}");
    let scope = serde_json::to_string(&llm_runtime::accounts::AccountResourceScope {
        store_scope: "fixture".into(),
        account_id: id.into(),
        identity_generation: 1,
    })
    .unwrap();
    for (kind, stale_model) in [
        ("speech", "gpt-4o-mini-tts"),
        ("recognition", "gpt-4o-mini-transcribe"),
    ] {
        for (profile, account_scope) in [
            ("openai-chatgpt", "unbound"),
            (account.as_str(), scope.as_str()),
        ] {
            for cloud in [
                json!({"binding":"follow_session"}),
                json!({"binding":"follow_session","profileId":"openai","modelId":stale_model}),
                json!({"binding":"explicit_profile","profileId":profile,"modelId":stale_model}),
            ] {
                let input = json!({"operationId":"test-file","kind":kind,"cloud":cloud,
                    "session":{"sessionId":"fixture","profileId":profile,"accountScope":account_scope}
                })
                .to_string();
                let caps: Value = serde_json::from_str(&h.capabilities(&input).await).unwrap();
                assert_eq!(caps["profileId"], profile, "{caps}");
                assert_eq!(caps["supported"], false, "{caps}");
                assert_eq!(caps["readiness"], "unsupported");
                assert_eq!(caps["models"], json!([]));
                assert!(caps["modelId"].is_null());
                assert!(caps.get("selectedAccountId").is_none());
                let output = if kind == "speech" {
                    h.synthesize(&input, "hello").await
                } else {
                    h.transcribe(&input, vec![1, 2], "audio/wav").await
                };
                let output: Value = serde_json::from_str(&output).unwrap();
                assert_eq!(output["error"]["kind"], "unsupported", "{output}");
                assert!(output.get("selectedAccountId").is_none());
            }
        }
    }
    assert!(wire.sent.lock().unwrap().is_empty());
    assert!(h.pending.lock().unwrap().is_empty());
}

#[tokio::test]
async fn chatgpt_voice_recording_cannot_borrow_a_metered_chat_model() {
    let wire = Arc::new(tests::NativeWireCapture::default());
    let h = mixed_host(Arc::new(NoCredentialAccess), wire.clone());
    let realtime = request("openai-chatgpt", None, "interruptible");
    let invalid: Value = serde_json::from_str(&h.synthesize(&realtime, "hello").await).unwrap();
    assert_eq!(invalid["error"]["kind"], "invalid_request");
    let input = request("openai-chatgpt", Some("gpt-audio-1.5"), "chat_voice");
    let caps: Value = serde_json::from_str(&h.capabilities(&input).await).unwrap();
    assert_eq!(caps["readiness"], "unsupported", "{caps}");
    let selection = h.select_audio(&h.parse(&input).unwrap()).await;
    assert_eq!(selection.err().unwrap()["error"]["kind"], "unsupported");
    assert!(wire.sent.lock().unwrap().is_empty());
}

#[tokio::test]
async fn explicit_api_audio_remains_available_during_a_chatgpt_session() {
    let h = host(llm_runtime::Credential::ApiKey("fixture-key".into()));
    for (profile, kind, model) in [
        ("openai", "speech", "gpt-4o-mini-tts"),
        ("openai", "recognition", "gpt-4o-mini-transcribe"),
        ("gemini", "speech", "gemini-3.8-flash-tts"),
    ] {
        let input = json!({"operationId":"test-api","kind":kind,
            "cloud":{"binding":"explicit_profile","profileId":profile},
            "session":{"sessionId":"fixture","profileId":"openai-chatgpt","accountScope":"unbound"}
        })
        .to_string();
        let caps: Value = serde_json::from_str(&h.capabilities(&input).await).unwrap();
        assert_eq!(caps["readiness"], "ready", "{caps}");
        assert_eq!(caps["modelId"], model);
        let selected = h.select_audio(&h.parse(&input).unwrap()).await.unwrap();
        assert!(matches!(selected.credential, AudioCredential::Service(_)));
        assert!(selected
            .route
            .profile_name
            .ends_with(if profile == "gemini" { "0002" } else { "0000" }));
    }
}

#[tokio::test]
async fn concrete_profile_rejects_another_keys_scope_before_preview_or_dispatch() {
    let wire = Arc::new(tests::NativeWireCapture::default());
    let mut h = mixed_host(Arc::new(NoCredentialAccess), wire.clone());
    let a = "account.00000000-0000-4000-8000-000000000000";
    let b = "account.00000000-0000-4000-8000-000000000004";
    let scopes = h.managed_scopes.as_ref().unwrap();
    let other = scopes[b].clone();
    let mut stale = scopes[a].clone();
    stale.identity_generation += 1;
    let mut wrong_store = scopes[a].clone();
    wrong_store.store_scope = "other-store".into();
    for (scope, lazy) in [
        (&stale, false),
        (&wrong_store, false),
        (&other, false),
        (&other, true),
    ] {
        if lazy {
            h.managed_scopes = None;
        }
        for kind in ["speech", "recognition"] {
            let input = json!({"operationId":"conflicting-scope", "kind":kind,
                "cloud":{"binding":"follow_session"},
                "session":{"sessionId":"s","profileId":a,"accountScope":serde_json::to_string(scope).unwrap()}
            }).to_string();
            let preview: Value = serde_json::from_str(&h.capabilities(&input).await).unwrap();
            assert_eq!(preview, invalid_account_binding());
            let result = if kind == "speech" {
                h.synthesize(&input, "hello").await
            } else {
                h.transcribe(&input, vec![1, 2], "audio/wav").await
            };
            assert_eq!(serde_json::from_str::<Value>(&result).unwrap(), preview);
        }
    }
    assert!(wire.sent.lock().unwrap().is_empty());
    assert!(h.pending.lock().unwrap().is_empty());
}

#[tokio::test]
async fn matching_logical_or_concrete_session_pin_keeps_the_exact_key() {
    let mut h = host(llm_runtime::Credential::ApiKey("fixture-key".into()));
    let profile = "account.00000000-0000-4000-8000-000000000004";
    let scope = serde_json::to_string(&h.managed_scopes.as_ref().unwrap()[profile])
        .unwrap()
        .replacen('{', "{ ", 1);
    for lazy in [false, true] {
        if lazy {
            h.managed_scopes = None;
        }
        for requested in ["openai", profile] {
            let input = json!({"operationId":"matching-scope","kind":"speech",
                "cloud":{"binding":"follow_session"},
                "session":{"sessionId":"s","profileId":requested,"accountScope":scope}
            })
            .to_string();
            let preview: Value = serde_json::from_str(&h.capabilities(&input).await).unwrap();
            assert_eq!(preview["readiness"], "ready", "{preview}");
            let result: Value = serde_json::from_str(&h.synthesize(&input, "hello").await).unwrap();
            assert_eq!(result["usageContext"]["profileId"], profile, "{result}");
        }
    }
}

#[tokio::test]
async fn concrete_speech_profile_must_not_fall_through_to_another_key() {
    for lazy in [false, true] {
        let wire = Arc::new(tests::NativeWireCapture {
            rejection: Some(429),
            ..Default::default()
        });
        let mut host = mixed_host(
            Arc::new(llm_runtime::StaticCredentialProvider::new(
                llm_runtime::Credential::ApiKey("fixture-key".into()),
            )),
            wire.clone(),
        );
        if lazy {
            host.managed_scopes = None;
        }
        let id = "00000000-0000-4000-8000-000000000004";
        let input = json!({"operationId":"fixed-profile","kind":"speech",
            "cloud":{"binding":"explicit_profile","profileId":format!("account.{id}")}})
        .to_string();
        let first: Value = serde_json::from_str(&host.synthesize(&input, "hello").await).unwrap();
        assert_eq!(first["selectedAccountId"], id);
        let second: Value = serde_json::from_str(&host.synthesize(&input, "hello").await).unwrap();
        assert!(second.get("selectedAccountId").is_none(), "{second}");
        assert_eq!(wire.sent.lock().unwrap().len(), 1);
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
async fn default_realtime_cannot_borrow_an_api_key_when_the_codex_login_is_missing() {
    use llm_runtime::{
        BoxFuture, Credential, CredentialProvider, CredentialScope, CredentialSource, LlmError,
    };

    // Both API accounts have usable keys, but the enabled OAuth account is signed out.
    #[derive(Debug)]
    struct ApiKeysOnly;
    impl CredentialProvider for ApiKeysOnly {
        fn source<'a>(
            &'a self,
            scope: &'a CredentialScope,
        ) -> BoxFuture<'a, Result<CredentialSource, LlmError>> {
            Box::pin(async move {
                Ok(if scope.profile_name.ends_with("0001") {
                    CredentialSource::None
                } else {
                    CredentialSource::Stored
                })
            })
        }

        fn load<'a>(
            &'a self,
            scope: &'a CredentialScope,
        ) -> BoxFuture<'a, Result<Credential, LlmError>> {
            Box::pin(async move {
                if scope.profile_name.ends_with("0001") {
                    return Err(LlmError::Authentication {
                        message: "signed out".into(),
                    });
                }
                Ok(Credential::ApiKey("test-key".into()))
            })
        }
    }

    for binding in ["follow_session", "explicit_profile"] {
        let h = mixed_host(
            Arc::new(ApiKeysOnly),
            Arc::new(tests::NativeWireCapture::default()),
        );
        let mut input: Value =
            serde_json::from_str(&request("openai-chatgpt", None, "interruptible")).unwrap();
        input["cloud"]["binding"] = json!(binding);
        let input = input.to_string();
        let caps: Value = serde_json::from_str(&h.capabilities(&input).await).unwrap();
        assert_eq!(caps["providerId"], "openai-chatgpt", "{caps}");
        assert_eq!(caps["modelId"], "gpt-live-1.1-codex");
        assert_eq!(caps["readiness"], "needs_configuration", "{caps}");
        assert!(h.select_audio(&h.parse(&input).unwrap()).await.is_err());

        // Metered voice remains usable if explicitly selected.
        let api = request("openai", None, "turn_based");
        let selected = h.select_audio(&h.parse(&api).unwrap()).await.unwrap();
        assert!(matches!(selected.credential, AudioCredential::Service(_)));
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
