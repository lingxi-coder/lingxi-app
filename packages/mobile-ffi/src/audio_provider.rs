//! Canonical mobile audio host and realtime-session lifecycle.
use harness_runtime::provider_accounts::{account_store_scope, load_account_snapshot};
use lingxi_core::host::{
    provider_accounts::{AccountSnapshot, UNBOUND_ACCOUNT_SCOPE},
    SecureStorage,
};
use std::{future::Future, path::PathBuf, sync::Arc, time::Duration};

use super::{PlatformRealtimeAudioListener, PlatformSecureStorage, PlatformSecureStorageBridge};
use harness_runtime::mobile::{MobileEngineError, MobileEngineHandle};

pub(super) struct AudioProviderCore {
    inner: audio_provider::AudioProviderHost,
    accounts: AccountSource,
}

// A host outlives individual requests. Never retain a health snapshot across
// previews, credential replacements, cooldowns or changes of the active account.
enum AccountSource {
    Directory {
        home: PathBuf,
        backend: String,
    },
    Session {
        engine: Arc<MobileEngineHandle>,
        backend: String,
    },
}

// Only a trusted native capabilities adapter adds the app's own configuration
// directory. It is never accepted by the SDK request schema or by dispatch.
// Old native hosts did not send this hint and still use their owning engine.
struct SessionPreview {
    home: PathBuf,
    pinned: Option<serde_json::Value>,
}

impl SessionPreview {
    fn take(request: &mut String) -> Result<Option<Self>, ()> {
        // Bound the extra native metadata before parsing. The shared host
        // enforces its tighter request limit after the local field is removed.
        if request.len() > 96 * 1024 {
            return Err(());
        }
        let mut value: serde_json::Value = serde_json::from_str(request).map_err(|_| ())?;
        let Some(home) = value
            .as_object_mut()
            .ok_or(())?
            .remove("previewAccountHome")
        else {
            return Ok(None);
        };
        let home = home.as_str().filter(|path| path.len() <= 4096).ok_or(())?;
        let home = PathBuf::from(home);
        if !home.is_absolute() {
            return Err(());
        }
        let pinned = if value["cloud"]["binding"] == "follow_session" {
            let scope = value["session"]["accountScope"].as_str().ok_or(())?;
            if scope == UNBOUND_ACCOUNT_SCOPE {
                None
            } else {
                let pin: serde_json::Value = serde_json::from_str(scope).map_err(|_| ())?;
                if pin["store_scope"].as_str().is_none_or(str::is_empty)
                    || pin["account_id"].as_str().is_none_or(str::is_empty)
                    || pin["identity_generation"].as_u64().is_none()
                {
                    return Err(());
                }
                Some(pin)
            }
        } else {
            None
        };
        *request = value.to_string();
        Ok(Some(Self { home, pinned }))
    }

    fn load(self, backend: &str) -> Option<AccountSnapshot> {
        let scope = account_store_scope(&self.home, backend);
        if self
            .pinned
            .as_ref()
            .is_some_and(|pin| pin["store_scope"] != scope)
        {
            return None;
        }
        let snapshot = load_account_snapshot(&self.home, &scope).ok()?;
        self.matches(&snapshot).then_some(snapshot)
    }

    fn matches(&self, snapshot: &AccountSnapshot) -> bool {
        self.pinned.as_ref().is_none_or(|pin| {
            pin["store_scope"] == snapshot.store_scope
                && snapshot.accounts.iter().any(|row| {
                    row.enabled
                        && row.credential_ref.store_scope == snapshot.store_scope
                        && pin["account_id"] == row.account_id
                        && pin["identity_generation"] == row.identity_generation
                })
        })
    }
}

impl AccountSource {
    async fn snapshot(&self, request: &mut String) -> Option<AccountSnapshot> {
        let (preview, backend) = match self {
            Self::Directory { home, backend } => (
                SessionPreview {
                    home: home.clone(),
                    pinned: None,
                },
                backend.clone(),
            ),
            Self::Session { engine, backend } => {
                let Some(preview) = SessionPreview::take(request).ok()? else {
                    let json = engine.provider_accounts_snapshot().await.ok()?;
                    return serde_json::from_str(&json).ok();
                };
                (preview, backend.clone())
            }
        };
        tokio::task::spawn_blocking(move || preview.load(&backend))
            .await
            .ok()?
    }
}

impl AudioProviderCore {
    pub(super) fn new(
        profiles_json: String,
        region: String,
        account_home: String,
        secure_storage: Box<dyn PlatformSecureStorage>,
    ) -> Result<Self, MobileEngineError> {
        let storage = Arc::new(PlatformSecureStorageBridge {
            inner: secure_storage,
        });
        let home = PathBuf::from(account_home);
        let backend = format!("{:?}", storage.account_ownership_backend());
        let (services, ids) = harness_runtime::account_audio::build_account_audio_services(
            home.clone(),
            &profiles_json,
            &region,
            storage,
        )
        .map_err(MobileEngineError::Internal)?;
        let inner = audio_provider::AudioProviderHost::from_provider_services(services, ids);
        Ok(Self {
            inner,
            accounts: AccountSource::Directory { home, backend },
        })
    }

    pub(super) fn for_engine(engine: Arc<MobileEngineHandle>) -> Self {
        let (services, credential_ids, credentials) = engine.audio_provider_services();
        Self {
            accounts: AccountSource::Session {
                engine,
                backend: format!("{:?}", credentials.account_storage_backend()),
            },
            inner: audio_provider::AudioProviderHost::from_provider_services(
                services,
                credential_ids,
            ),
        }
    }

    pub(super) async fn capabilities(&self, mut request_json: String) -> String {
        let Some(snapshot) = self.accounts.snapshot(&mut request_json).await else {
            return audio_provider::failure(
                "unavailable",
                "audio account directory is unavailable",
            )
            .to_string();
        };
        self.inner
            .capabilities_with_accounts(&request_json, Some(&snapshot))
            .await
    }
    pub(super) async fn transcribe(
        &self,
        request_json: String,
        audio: Vec<u8>,
        mime_type: String,
    ) -> String {
        self.inner
            .transcribe(&request_json, audio, &mime_type)
            .await
    }
    pub(super) async fn synthesize(&self, request_json: String, text: String) -> String {
        self.inner.synthesize(&request_json, &text).await
    }
    pub(super) async fn cancel(&self, operation_id: String) {
        self.inner.cancel(&operation_id);
    }
}

/// Own the exact engine that created the session until the native object is dropped.
pub(super) struct RealtimeAudioCore {
    inner: Arc<audio_provider::realtime::NativeRealtimeSession>,
    _engine: Arc<MobileEngineHandle>,
}

impl RealtimeAudioCore {
    pub(super) async fn start(
        engine: Arc<MobileEngineHandle>,
        provider_host: &AudioProviderCore,
        request_json: String,
        listener: Box<dyn PlatformRealtimeAudioListener>,
    ) -> Result<Self, MobileEngineError> {
        if engine.is_scheduler_controller() {
            return Err(MobileEngineError::Internal(
                "A scheduled controller cannot start realtime audio".into(),
            ));
        }
        let runner = engine.clone();
        let (session, events) = audio_provider::realtime::NativeRealtimeSession::start_with_runner(
            engine.audio_orchestrator(),
            &provider_host.inner,
            &request_json,
            move |run| async move {
                runner
                    .run_realtime_agent_owned(
                        run.prepared,
                        run.control,
                        run.events,
                        run.inputs,
                        run.output,
                        run.limits,
                        run.cancel,
                    )
                    .await
            },
        )
        .await
        .map_err(|error| MobileEngineError::Internal(error.to_string()))?;
        let weak = Arc::downgrade(&session);
        tokio::spawn(async move {
            forward_events(events, listener, move || async move {
                if let Some(session) = weak.upgrade() {
                    session.abort().await;
                }
            })
            .await;
        });
        Ok(Self {
            inner: session,
            _engine: engine,
        })
    }

    pub(super) async fn send_audio(&self, pcm: Vec<u8>) -> Result<(), MobileEngineError> {
        self.inner.send_audio(pcm).map_err(realtime_error)
    }
    pub(super) async fn commit_input(&self) -> Result<(), MobileEngineError> {
        self.inner.commit_input().map_err(realtime_error)
    }
    pub(super) async fn interrupt(
        &self,
        item_id: Option<String>,
        audio_end_ms: Option<u32>,
    ) -> Result<(), MobileEngineError> {
        self.inner
            .interrupt(item_id, audio_end_ms)
            .map_err(realtime_error)
    }
    pub(super) async fn playback_completed(
        &self,
        item_id: Option<String>,
    ) -> Result<(), MobileEngineError> {
        self.inner
            .playback_completed(item_id)
            .map_err(realtime_error)
    }
    pub(super) async fn close(&self) -> Result<(), MobileEngineError> {
        self.inner.close().await.map_err(realtime_error)
    }
    pub(super) async fn abort(&self) {
        self.inner.abort().await;
    }
}

fn realtime_error(error: serde_json::Value) -> MobileEngineError {
    MobileEngineError::Internal(error.to_string())
}

// Serial delivery preserves event order. A hung foreign callback must abort the
// native session to release its capture, transport and engine-owned agent work.
async fn forward_events<F, Fut>(
    mut events: tokio::sync::mpsc::Receiver<String>,
    listener: Box<dyn PlatformRealtimeAudioListener>,
    on_timeout: F,
) where
    F: FnOnce() -> Fut,
    Fut: Future<Output = ()>,
{
    while let Some(event) = events.recv().await {
        if tokio::time::timeout(Duration::from_secs(5), listener.on_event(event))
            .await
            .is_err()
        {
            on_timeout().await;
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    };

    #[test]
    fn preview_uses_only_the_native_home_and_rejects_stale_or_foreign_session_scopes() {
        use serde_json::json;
        let mut legacy = json!({"kind":"recognition"}).to_string();
        assert!(SessionPreview::take(&mut legacy).unwrap().is_none());
        let mut relative = json!({"previewAccountHome":"relative"}).to_string();
        assert!(SessionPreview::take(&mut relative).is_err());
        let mut query = json!({
            "previewAccountHome":"/fixture/config","kind":"recognition",
            "cloud":{"binding":"follow_session"},
            "session":{"accountScope":json!({"account_id":"a","store_scope":"one","identity_generation":2}).to_string()}
        }).to_string();
        let preview = SessionPreview::take(&mut query).unwrap().unwrap();
        assert!(!query.contains("previewAccountHome"));
        assert!(!query.contains("/fixture/config"));
        let mut snapshot: AccountSnapshot = serde_json::from_value(json!({
            "storeScope":"one","configRevision":1,"accounts":[{
                "accountId":"a","providerId":"openai","displayName":"Fixture","authKind":"api_key","executionBindingId":"openai",
                "credentialRef":{"storeScope":"one","secretRef":"acct.a"},"enabled":true,
                "userPriority":0,"configRevision":1,"identityGeneration":2
            }]
        })).unwrap();
        assert!(preview.matches(&snapshot));
        snapshot.store_scope = "two".into();
        assert!(!preview.matches(&snapshot));
        snapshot.store_scope = "one".into();
        snapshot.accounts[0].identity_generation += 1;
        assert!(!preview.matches(&snapshot));
        snapshot.accounts[0].identity_generation = 2;
        snapshot.accounts[0].account_id = "b".into();
        assert!(!preview.matches(&snapshot));
    }

    struct Recorder {
        seen: Arc<Mutex<Vec<String>>>,
        stall_on: Option<&'static str>,
    }

    #[async_trait::async_trait]
    impl PlatformRealtimeAudioListener for Recorder {
        async fn on_event(&self, event: String) {
            self.seen.lock().unwrap().push(event.clone());
            if self.stall_on == Some(event.as_str()) {
                std::future::pending::<()>().await;
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_callback_aborts_once_and_stops_delivering_events() {
        let (tx, rx) = tokio::sync::mpsc::channel(3);
        for event in ["first", "stalled", "late"] {
            tx.send(event.into()).await.unwrap();
        }
        drop(tx);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let aborted = Arc::new(AtomicBool::new(false));
        let abort_flag = aborted.clone();
        forward_events(
            rx,
            Box::new(Recorder {
                seen: seen.clone(),
                stall_on: Some("stalled"),
            }),
            move || async move {
                abort_flag.store(true, Ordering::SeqCst);
            },
        )
        .await;
        assert_eq!(*seen.lock().unwrap(), ["first", "stalled"]);
        assert!(aborted.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn completed_event_stream_drains_in_order_without_aborting() {
        let (tx, rx) = tokio::sync::mpsc::channel(2);
        tx.send("first".into()).await.unwrap();
        tx.send("second".into()).await.unwrap();
        drop(tx);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let aborted = Arc::new(AtomicBool::new(false));
        let abort_flag = aborted.clone();
        forward_events(
            rx,
            Box::new(Recorder {
                seen: seen.clone(),
                stall_on: None,
            }),
            move || async move {
                abort_flag.store(true, Ordering::SeqCst);
            },
        )
        .await;
        assert_eq!(*seen.lock().unwrap(), ["first", "second"]);
        assert!(!aborted.load(Ordering::SeqCst));
    }
}
