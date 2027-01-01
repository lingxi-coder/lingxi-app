#[cfg(feature = "uniffi")]
use super::callbacks::{
    IosAudioService, IosCamera, IosClipboard, IosDeviceControl, IosEventListener,
    IosListenerBridge, IosLocation, IosMediaDevicePorts, IosNotification, IosPermissionSink,
    IosSecureStorage, IosShare,
};
#[cfg(feature = "uniffi")]
use super::callbacks::{IosAudioServiceBridge, IosCameraBridge, IosMediaDevicePortsBridge};
#[cfg(all(feature = "uniffi", target_os = "ios"))]
use super::callbacks::{
    IosClipboardBridge, IosDeviceControlBridge, IosLocationBridge, IosNotificationBridge,
    IosPermissionSinkBridge, IosSecureStorageBridge, IosShareBridge,
};
#[cfg(all(feature = "uniffi", target_os = "ios"))]
use super::configuration::{
    ios_mobile_config_from_launch_config, ios_project_mount_grants,
    mobile_brand_profile_from_directories, validate_mobile_linux_workspace_config,
};
#[cfg(feature = "uniffi")]
use super::configuration::{ios_project_cwd, IosEngineLaunchConfigFfi, IosMobileLinuxConfigFfi};
#[cfg(all(feature = "uniffi", target_os = "ios"))]
use super::linux_runtime::ios_mobile_linux_runtime;
#[cfg(feature = "uniffi")]
use client::protocol::text::ClientTextDto;
#[cfg(feature = "uniffi")]
use harness_runtime::mobile::{
    ClientEventListener, MediaAttachmentHandle, MediaAttachmentHost, MediaAttachmentPhase,
    MediaAttachmentRevocation, MobileCronStoreHandle, MobileEngineError, MobileEngineHandle,
    PermissionRequestSink,
};
#[cfg(all(feature = "uniffi", target_os = "ios"))]
use harness_runtime::mobile::{MobileConfig, MobileSessionMode, SessionModeDto};
#[cfg(all(feature = "uniffi", target_os = "ios"))]
use lingxi_core::host::Platform;
use lingxi_core::host::{AudioService, CameraControl, SharingService};
use std::sync::Arc;

#[cfg(feature = "uniffi")]
use audio_provider::{
    media_cloud::AudioProviderCloudRegistry,
    media_configuration::audio_routing_settings_from_v4_json_checked, media_host::AppMediaHost,
    media_native::CallbackMediaDevicePorts, media_store::BoundedMediaResourceStore,
    AppMediaConversationAttachment, AudioConfigurationSnapshot, AudioProviderHost,
};
#[cfg(feature = "uniffi")]
use media_api::{MediaDevicePorts, MediaResourceStore, MediaSessionMode};
#[cfg(feature = "uniffi")]
use std::collections::HashMap;
#[cfg(feature = "uniffi")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(feature = "uniffi")]
use std::sync::Weak;

/// Keeps the latest provider binding alive exactly as long as the engine's
/// listener bridge. Stale teardown cannot remove a newer registry generation.
#[cfg(feature = "uniffi")]
struct MediaAudioSessionBindingGuard {
    registry: Arc<AudioProviderCloudRegistry>,
    attachment: MediaAttachmentHandle,
    binding: std::sync::Mutex<Option<MediaAudioSessionBindingFfi>>,
    refresh: tokio::sync::Mutex<()>,
    drain_started: AtomicBool,
    confirmed_callback_started: Arc<AtomicBool>,
}

#[cfg(feature = "uniffi")]
impl MediaAudioSessionBindingGuard {
    fn new(registry: Arc<AudioProviderCloudRegistry>, attachment: MediaAttachmentHandle) -> Self {
        Self {
            registry,
            attachment,
            binding: std::sync::Mutex::new(None),
            refresh: tokio::sync::Mutex::new(()),
            drain_started: AtomicBool::new(false),
            confirmed_callback_started: Arc::new(AtomicBool::new(false)),
        }
    }

    fn identity(&self) -> (String, u64) {
        (
            self.attachment.id().host_id(),
            self.attachment.id().generation(),
        )
    }

    fn matches_attachment(&self, binding: &MediaAudioSessionBindingFfi) -> bool {
        let (host_id, generation) = self.identity();
        binding.attachment_host_id == host_id && binding.attachment_generation == generation
    }

    /// The caller holds an attachment admission permit until this update and
    /// the matching registry writes are complete.
    fn update(&self, binding: MediaAudioSessionBindingFfi) -> bool {
        if !self.matches_attachment(&binding) {
            return false;
        }
        replace_attached_audio_session_binding(
            &self.registry,
            self.attachment.id(),
            &self.binding,
            binding,
        );
        true
    }

    fn remove_session_context(&self, binding: &MediaAudioSessionBindingFfi) -> bool {
        if !self.matches_attachment(binding) {
            return false;
        }
        let owner = media_api::MediaOwner::Session {
            session_id: binding.session_id.clone(),
        };
        let Ok(_permit) = self.attachment.authorize_owner(&owner) else {
            // Revoking/Unknown keeps the route alive. The exact confirmed-drain
            // callback releases this host-owned route entry.
            return false;
        };
        let mut current = self
            .binding
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if current.as_ref() != Some(binding) {
            return false;
        }
        let removed = self.registry.unregister_attached_session_if_generation(
            self.attachment.id(),
            &binding.session_id,
            binding.generation,
        );
        if removed {
            *current = None;
        }
        removed
    }

    fn clear(&self) {
        let binding = self
            .binding
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        if let Some(binding) = binding {
            self.remove_session_context(&binding);
        }
    }
}

#[cfg(feature = "uniffi")]
impl Drop for MediaAudioSessionBindingGuard {
    fn drop(&mut self) {
        if self.attachment.phase() == MediaAttachmentPhase::Revoked {
            self.registry.unregister_attachment(self.attachment.id());
            self.binding
                .get_mut()
                .unwrap_or_else(|error| error.into_inner())
                .take();
            return;
        }
        if let Some(binding) = self
            .binding
            .get_mut()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
        {
            // While an attachment is Revoking or Unknown, removal is rejected.
            // It is normally held by `attachment_routes` until confirmed drain.
            self.remove_session_context(&binding);
        }
    }
}

#[cfg(feature = "uniffi")]
fn retain_media_route_guard(
    guard: Option<&Arc<MediaAudioSessionBindingGuard>>,
) -> Option<Arc<dyn std::any::Any + Send + Sync>> {
    guard.map(|guard| guard.clone() as Arc<dyn std::any::Any + Send + Sync>)
}

/// Exact provider-route slot installed by one engine attachment. Stale
/// teardown cannot remove a newer route for the same session ID.
#[cfg(feature = "uniffi")]
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MediaAudioSessionBindingFfi {
    pub attachment_host_id: String,
    pub attachment_generation: u64,
    pub session_id: String,
    pub generation: u64,
    /// Exact non-secret context registered for this attachment and generation.
    pub profile_id: String,
    pub account_scope: String,
    pub region: String,
}

/// Result of observing this host's already-closing media attachments.
#[cfg(feature = "uniffi")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum IosMediaDrainStatus {
    /// No attachment remains Revoking or Unknown.
    Ready,
    /// An attachment was still Revoking when the observation deadline elapsed.
    TimedOut,
    /// An attachment's drain lacks sufficient shutdown evidence.
    Unknown,
}

fn replace_attached_audio_session_binding(
    registry: &AudioProviderCloudRegistry,
    attachment_id: &media_api::MediaAttachmentId,
    current: &std::sync::Mutex<Option<MediaAudioSessionBindingFfi>>,
    binding: MediaAudioSessionBindingFfi,
) {
    let mut current = current.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(previous) = current.replace(binding) {
        registry.unregister_attached_session_if_generation(
            attachment_id,
            &previous.session_id,
            previous.generation,
        );
    }
}

/// Create a RAM-only side using the same typed callbacks as the main chat.
#[cfg(feature = "uniffi")]
#[uniffi::export(async_runtime = "tokio")]
pub async fn create_ios_side_chat(
    engine: Arc<MobileEngineHandle>,
    request_id: String,
    initial_input: Option<ClientTextDto>,
    listener: Box<dyn IosEventListener>,
    permissions: Box<dyn IosPermissionSink>,
) -> Result<harness_runtime::mobile::SideChatInfoDto, MobileEngineError> {
    engine
        .create_side_chat(
            request_id,
            initial_input,
            Arc::new(IosListenerBridge {
                inner: listener,
                _media_route_guard: None,
            }),
            Arc::new(super::callbacks::IosPermissionSinkBridge { inner: permissions }),
        )
        .await
}

/// The foreign (Swift) capability objects + config the engine needs to build an
/// `IosPlatform`. `UniFFI` marshals each `Arc<dyn …>` as a callback-interface
/// reference; `app_sandbox_root` is the app container path.
pub struct PlatformImpls {
    /// Swift `CameraControl` impl.
    pub camera: Arc<dyn CameraControl>,
    /// Unified Swift device AudioService.
    pub audio: Arc<dyn AudioService>,
    /// Swift `SharingService` impl.
    pub share: Arc<dyn SharingService>,
    /// Swift Keychain-backed `SecureStorage` impl, if provided. When `None` the
    /// composition root falls back to the non-persisting development stub.
    pub secure_storage: Option<Arc<dyn lingxi_core::host::SecureStorage>>,
    /// The app's writable sandbox container root.
    pub app_sandbox_root: String,
    /// Optional mobile-linux runtime configuration.
    pub mobile_linux: Option<IosMobileLinuxConfigFfi>,
}

#[cfg(feature = "uniffi")]
struct TrackedEngineMediaRoute {
    engine: Weak<MobileEngineHandle>,
    guard: Weak<MediaAudioSessionBindingGuard>,
}

/// One explicit app-composed media host shared by native engines and Remote
/// Control. It owns a single media service, audio route registry, device-port
/// callback, and owner-scoped resource store for the iOS process.
#[cfg(feature = "uniffi")]
#[derive(uniffi::Object)]
pub struct IosNativeMediaHost {
    inner: Arc<AppMediaHost>,
    audio: Arc<dyn AudioService>,
    camera: Arc<dyn CameraControl>,
    media_devices: Arc<IosMediaDevicePortsBridge>,
    audio_configuration_json: Arc<std::sync::RwLock<String>>,
    media_attachment_host: MediaAttachmentHost,
    /// Keeps provider registries and attachment handles alive until confirmed
    /// drain. Revoking/Unknown never removes an entry from this map.
    attachment_routes:
        Arc<std::sync::Mutex<HashMap<(String, u64), Arc<MediaAudioSessionBindingGuard>>>>,
    orphaned_attachment_routes:
        Arc<std::sync::Mutex<HashMap<usize, Arc<MediaAudioSessionBindingGuard>>>>,
    route_guards: std::sync::Mutex<HashMap<usize, TrackedEngineMediaRoute>>,
}

#[cfg(feature = "uniffi")]
#[uniffi::export]
impl IosNativeMediaHost {
    /// Construct the app-scoped host from the app's existing audio, camera,
    /// and shared native media-device callbacks plus current v4 settings.
    #[uniffi::constructor]
    pub fn new(
        audio: Box<dyn IosAudioService>,
        camera: Box<dyn IosCamera>,
        media_devices: Box<dyn IosMediaDevicePorts>,
        media_audio_configuration_json: String,
    ) -> Result<Arc<Self>, MobileEngineError> {
        let native_audio: Arc<dyn harness_runtime::mobile::NativeAudioService> =
            Arc::new(IosAudioServiceBridge { inner: audio });
        let audio = harness_runtime::mobile::from_native_audio_service(native_audio);
        let camera: Arc<dyn CameraControl> = Arc::new(IosCameraBridge { inner: camera });
        let local_modes = media_devices
            .supported_session_modes()
            .into_iter()
            .map(|mode| match mode {
                client::protocol::media::MediaSessionModeDto::Audio => MediaSessionMode::Audio,
                client::protocol::media::MediaSessionModeDto::Video => MediaSessionMode::Video,
                client::protocol::media::MediaSessionModeDto::AudioVideo => {
                    MediaSessionMode::AudioVideo
                }
            })
            .collect();
        let media_devices = Arc::new(IosMediaDevicePortsBridge {
            inner: media_devices,
        });
        let ports: Arc<dyn MediaDevicePorts> =
            Arc::new(CallbackMediaDevicePorts::new(media_devices.clone()));
        let settings = audio_routing_settings_from_v4_json_checked(&media_audio_configuration_json)
            .map_err(|error| {
                MobileEngineError::Internal(format!(
                    "iOS media audio settings are invalid: {error}"
                ))
            })?;
        let cloud_audio = Arc::new(AudioProviderCloudRegistry::new("wav"));
        let capabilities = audio.capabilities();
        let inner = AppMediaHost::new(
            Arc::new(BoundedMediaResourceStore::default()),
            audio.clone(),
            Some(camera.clone()),
            ports,
            local_modes,
            cloud_audio,
            Vec::new(),
            settings,
            capabilities.service_epoch.max(1),
            capabilities.max_payload_bytes.max(1),
        )
        .map_err(|error| MobileEngineError::Internal(error.to_string()))?;
        let audio_configuration_json =
            Arc::new(std::sync::RwLock::new(media_audio_configuration_json));
        Ok(Arc::new(Self {
            inner,
            audio,
            camera,
            media_devices,
            audio_configuration_json,
            media_attachment_host: MediaAttachmentHost::new(),
            attachment_routes: Arc::new(std::sync::Mutex::new(HashMap::new())),
            orphaned_attachment_routes: Arc::new(std::sync::Mutex::new(HashMap::new())),
            route_guards: std::sync::Mutex::new(HashMap::new()),
        }))
    }

    /// Replace v4 route settings without replacing the host or any active
    /// owner-scoped resources.
    pub fn update_audio_settings(
        &self,
        media_audio_configuration_json: String,
    ) -> Result<(), MobileEngineError> {
        let mut current_json = self
            .audio_configuration_json
            .write()
            .unwrap_or_else(|error| error.into_inner());
        self.inner
            .update_audio_routing_v4(&media_audio_configuration_json)
            .map_err(|error| {
                MobileEngineError::Internal(format!(
                    "iOS media audio settings are invalid: {error}"
                ))
            })?;
        *current_json = media_audio_configuration_json;
        Ok(())
    }

    /// Observe already-closing attachments without closing other active owners.
    /// Creation still performs its own atomic admission check after this wait.
    #[uniffi::method(async_runtime = "tokio")]
    pub async fn wait_for_attachment_drain(&self, timeout_ms: u32) -> IosMediaDrainStatus {
        let deadline = tokio::time::Instant::now()
            + std::time::Duration::from_millis(u64::from(timeout_ms.min(60_000)));
        loop {
            let mut closing = None;
            for attachment in self.media_attachment_host.attachments() {
                match attachment.phase() {
                    MediaAttachmentPhase::Unknown => return IosMediaDrainStatus::Unknown,
                    MediaAttachmentPhase::Revoking => closing = Some(attachment),
                    MediaAttachmentPhase::Active | MediaAttachmentPhase::Revoked => {}
                }
            }
            let Some(closing) = closing else {
                return IosMediaDrainStatus::Ready;
            };
            match tokio::time::timeout_at(deadline, closing.wait_for_drain_completion()).await {
                Ok(MediaAttachmentPhase::Revoked) => {}
                Ok(MediaAttachmentPhase::Unknown | MediaAttachmentPhase::Active) => {
                    return IosMediaDrainStatus::Unknown;
                }
                Ok(MediaAttachmentPhase::Revoking) | Err(_) => {
                    return if self
                        .media_attachment_host
                        .attachments()
                        .iter()
                        .any(|attachment| attachment.phase() == MediaAttachmentPhase::Unknown)
                    {
                        IosMediaDrainStatus::Unknown
                    } else {
                        IosMediaDrainStatus::TimedOut
                    };
                }
            }
        }
    }

    /// Synchronously fence this exact engine's attachment before its final
    /// native reference is released. Repeated calls join the same drain.
    pub fn begin_engine_attachment_drain(
        &self,
        engine: Arc<MobileEngineHandle>,
    ) -> Result<(), MobileEngineError> {
        let guard = self.engine_route(&engine).ok_or_else(|| {
            MobileEngineError::Internal(
                "iOS engine has no attachment issued by this media host".into(),
            )
        })?;
        self.begin_attachment_drain(guard)
    }

    /// Refresh trusted provider/session bindings after an engine attaches or
    /// changes session. Provider credentials remain inside the engine/runtime.
    /// An unconfigured inference route returns `None` without registering a
    /// cloud binding; system and offline audio remain available independently.
    #[uniffi::method(async_runtime = "tokio")]
    pub async fn update_audio_session_context(
        &self,
        engine: Arc<MobileEngineHandle>,
    ) -> Result<Option<MediaAudioSessionBindingFfi>, MobileEngineError> {
        let guard = self.engine_route(&engine).ok_or_else(|| {
            MobileEngineError::Internal(
                "iOS engine has no attachment issued by this media host".into(),
            )
        })?;
        // Serialize refreshes for this engine so an older unconfigured result
        // cannot retire a newer successful binding.
        let _refresh = guard.refresh.lock().await;
        let context = match engine.current_media_context().await {
            Ok(context) => context,
            Err(_) => {
                guard.clear();
                return Ok(None);
            }
        };
        let owner = media_api::MediaOwner::Session {
            session_id: context.session_id.clone(),
        };
        // Admission fences the complete profile/session registry update against
        // attachment revoke. A stale engine cannot reinstall provider routes.
        let permit = guard
            .attachment
            .authorize_owner(&owner)
            .map_err(|error| MobileEngineError::Internal(error.to_string()))?;
        let session_id = context.session_id.clone();
        let (services, credential_ids, _) = engine.audio_provider_services();
        let provider = Arc::new(AudioProviderHost::from_provider_services(
            services,
            credential_ids.clone(),
        ));
        for profile_name in credential_ids.keys() {
            guard
                .registry
                .register_attached_profile(&permit, profile_name.clone(), provider.clone())
                .map_err(|error| MobileEngineError::Internal(error.to_string()))?;
        }
        let generation = guard
            .registry
            .register_attached_session(
                &permit,
                context.profile_id.clone(),
                context.account_scope.clone(),
                provider.clone(),
            )
            .map_err(|error| MobileEngineError::Internal(error.to_string()))?;
        let (attachment_host_id, attachment_generation) = guard.identity();
        let binding = MediaAudioSessionBindingFfi {
            attachment_host_id,
            attachment_generation,
            session_id,
            generation,
            profile_id: context.profile_id,
            account_scope: context.account_scope,
            region: context.region,
        };
        if !guard.update(binding.clone()) {
            guard.registry.unregister_attached_session_if_generation(
                guard.attachment.id(),
                &binding.session_id,
                binding.generation,
            );
            return Err(MobileEngineError::Internal(
                "iOS media provider route does not match the engine attachment".into(),
            ));
        }
        Ok(Some(binding))
    }

    /// Remove a provider route only when the exact host-issued attachment and
    /// session registration still match. Revoking/Unknown retains the route.
    pub fn remove_audio_session_context(
        &self,
        engine: Arc<MobileEngineHandle>,
        binding: MediaAudioSessionBindingFfi,
    ) {
        if let Some(route) = self.engine_route(&engine) {
            route.remove_session_context(&binding);
        }
    }
}

#[cfg(feature = "uniffi")]
impl IosNativeMediaHost {
    fn create_engine_media_scope(
        &self,
    ) -> Result<
        (
            Arc<MediaAudioSessionBindingGuard>,
            Arc<dyn harness_runtime::mobile::MediaConversationAttachment>,
        ),
        MobileEngineError,
    > {
        harness_runtime::mobile::initialize_mobile_lifecycle_runtime()
            .map_err(MobileEngineError::Internal)?;
        let (attachment, registry) = self
            .inner
            .create_mobile_media_attachment(&self.media_attachment_host)
            .map_err(|error| MobileEngineError::Internal(error.to_string()))?;
        let binding = Arc::new(MediaAudioSessionBindingGuard::new(
            registry.clone(),
            attachment.clone(),
        ));
        let key = binding.identity();
        let inserted = {
            let mut routes = self
                .attachment_routes
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            match routes.entry(key) {
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert(binding.clone());
                    true
                }
                std::collections::hash_map::Entry::Occupied(_) => false,
            }
        };
        if !inserted {
            // The host promises unique generations. A collision is fatal and
            // must not select or overwrite an existing engine's route.
            self.orphaned_attachment_routes
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .insert(Arc::as_ptr(&binding) as usize, binding.clone());
            self.revoke_unbuilt_attachment(binding);
            return Err(MobileEngineError::Internal(
                "iOS media attachment identity was already registered".into(),
            ));
        }

        let configuration: AudioConfigurationSnapshot = {
            let settings = self.audio_configuration_json.clone();
            Arc::new(move || {
                Ok(settings
                    .read()
                    .unwrap_or_else(|error| error.into_inner())
                    .clone())
            })
        };
        let conversation_attachment =
            AppMediaConversationAttachment::new(registry, attachment.clone(), configuration);
        Ok((binding, conversation_attachment))
    }

    fn attachment_confirmed_callback(
        &self,
        binding: &Arc<MediaAudioSessionBindingGuard>,
    ) -> Arc<dyn Fn() + Send + Sync> {
        let routes = Arc::downgrade(&self.attachment_routes);
        let orphaned_routes = Arc::downgrade(&self.orphaned_attachment_routes);
        // Strongly retain the foreign callback in the drain receipt itself.
        // The receipt is held by the engine lifecycle through late Confirmed;
        // this avoids losing the Swift cleanup callback if the app composition
        // is released while an Unknown drain is still running. The callback
        // does not point back to this host, so this does not form a cycle.
        let media_devices = self.media_devices.clone();
        let key = binding.identity();
        let binding_ptr = Arc::as_ptr(binding) as usize;
        let attachment = binding.attachment.clone();
        let registry = binding.registry.clone();
        let callback_started = binding.confirmed_callback_started.clone();
        Arc::new(move || {
            if attachment.phase() != MediaAttachmentPhase::Revoked {
                return;
            }
            if callback_started.swap(true, Ordering::AcqRel) {
                return;
            }
            registry.unregister_attachment(attachment.id());
            let (host_id, generation) = key.clone();
            let callback = media_devices.clone();
            if let Err(error) = harness_runtime::mobile::spawn_mobile_lifecycle_task(async move {
                callback.attachment_drained(host_id, generation).await;
            }) {
                callback_started.store(false, Ordering::Release);
                tracing::error!(%error, "could not schedule confirmed iOS attachment callback");
                return;
            }
            if let Some(routes) = routes.upgrade() {
                let mut routes = routes.lock().unwrap_or_else(|error| error.into_inner());
                if routes
                    .get(&key)
                    .is_some_and(|current| Arc::as_ptr(current) as usize == binding_ptr)
                {
                    routes.remove(&key);
                }
            }
            if let Some(orphaned_routes) = orphaned_routes.upgrade() {
                orphaned_routes
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .remove(&binding_ptr);
            }
        })
    }

    fn begin_attachment_drain(
        &self,
        binding: Arc<MediaAudioSessionBindingGuard>,
    ) -> Result<(), MobileEngineError> {
        binding.attachment.begin_revoke();
        if binding.drain_started.swap(true, Ordering::AcqRel) {
            if binding.attachment.phase() == MediaAttachmentPhase::Revoked
                && self
                    .media_attachment_host
                    .attachment(binding.attachment.id())
                    .is_none()
            {
                self.attachment_confirmed_callback(&binding)();
            }
            return Ok(());
        }
        let attachment = binding.attachment.clone();
        let on_confirmed = self.attachment_confirmed_callback(&binding);
        if let Err(error) =
            harness_runtime::mobile::spawn_mobile_lifecycle_task(Self::finish_attachment_drain(
                attachment,
                on_confirmed,
                std::time::Duration::from_secs(5),
            ))
        {
            binding.drain_started.store(false, Ordering::Release);
            return Err(MobileEngineError::Internal(format!(
                "could not schedule iOS media attachment cleanup; admission remains closed: {error}"
            )));
        }
        Ok(())
    }

    async fn finish_attachment_drain(
        attachment: MediaAttachmentHandle,
        on_confirmed: Arc<dyn Fn() + Send + Sync>,
        timeout: std::time::Duration,
    ) {
        match attachment.revoke(timeout).await {
            MediaAttachmentRevocation::Confirmed => on_confirmed(),
            MediaAttachmentRevocation::Unknown { reason } => {
                Self::finish_unconfirmed_attachment(attachment, on_confirmed, reason).await;
            }
        }
    }

    async fn finish_unconfirmed_attachment(
        attachment: MediaAttachmentHandle,
        on_confirmed: Arc<dyn Fn() + Send + Sync>,
        reason: String,
    ) {
        let phase = match attachment.phase() {
            MediaAttachmentPhase::Revoking => {
                tracing::warn!(%reason, "iOS media drain remains in flight");
                attachment.wait_for_drain_completion().await
            }
            phase => phase,
        };
        if phase == MediaAttachmentPhase::Revoked
            && matches!(
                attachment.revoke(std::time::Duration::from_secs(5)).await,
                MediaAttachmentRevocation::Confirmed
            )
        {
            on_confirmed();
        } else {
            tracing::error!(%reason, ?phase, "iOS media attachment remains unconfirmed");
        }
    }

    fn revoke_unbuilt_attachment(&self, binding: Arc<MediaAudioSessionBindingGuard>) {
        if let Err(error) = self.begin_attachment_drain(binding) {
            // The host retains the unconfirmed route and later admission fails
            // closed even though construction could not return its engine.
            tracing::error!(%error, "could not schedule unbuilt iOS media attachment drain");
        }
    }

    fn engine_route(
        &self,
        engine: &Arc<MobileEngineHandle>,
    ) -> Option<Arc<MediaAudioSessionBindingGuard>> {
        let key = Arc::as_ptr(engine) as usize;
        let guards = self
            .route_guards
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let tracked = guards.get(&key)?;
        let recorded_engine = tracked.engine.upgrade()?;
        if !Arc::ptr_eq(&recorded_engine, engine) {
            return None;
        }
        tracked.guard.upgrade()
    }

    fn track_engine_route(
        &self,
        engine: &Arc<MobileEngineHandle>,
        guard: &Arc<MediaAudioSessionBindingGuard>,
    ) {
        let mut guards = self
            .route_guards
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        guards.retain(|_, route| route.engine.strong_count() > 0 && route.guard.strong_count() > 0);
        guards.insert(
            Arc::as_ptr(engine) as usize,
            TrackedEngineMediaRoute {
                engine: Arc::downgrade(engine),
                guard: Arc::downgrade(guard),
            },
        );
    }

    pub(crate) fn audio_service(&self) -> Arc<dyn AudioService> {
        self.audio.clone()
    }

    pub(crate) fn camera_control(&self) -> Arc<dyn CameraControl> {
        self.camera.clone()
    }

    pub(crate) fn media_service(&self) -> Arc<dyn media_api::MediaService> {
        self.inner.media_service()
    }

    pub(crate) fn device_ports(&self) -> Arc<dyn MediaDevicePorts> {
        self.inner.device_ports()
    }

    pub(crate) fn resource_store(&self) -> Arc<dyn MediaResourceStore> {
        self.inner.resource_store()
    }

    pub(crate) fn cloud_audio_registry(&self) -> Arc<AudioProviderCloudRegistry> {
        self.inner.cloud_audio_registry()
    }

    pub(crate) async fn attach_incoming_session(
        &self,
        context: media_api::MediaOperationContext,
        session: Box<dyn media_api::MediaSession>,
    ) -> Result<media_api::MediaSessionRef, media_api::MediaError> {
        self.inner.attach_incoming_session(context, session).await
    }
}

/// Top-level `UniFFI` constructor: build the mobile engine from the Swift-supplied
/// platform callbacks + event listener. (Under `uniffi`: `#[uniffi::export]`.)
///
/// This is a THIN wrapper: it constructs the iOS-specific `Platform` from the
/// foreign callbacks and then delegates ALL runtime/adapter/listener wiring to
/// the shared [`harness_runtime::mobile::build_mobile_engine`] (F3-04) — so the heavy
/// lifting lives in exactly one place. The returned [`MobileEngineHandle`] owns
/// the tokio runtime + the wired orchestrator + the registered listener.
///
/// On non-iOS hosts this returns [`MobileEngineError::PlatformUnavailable`] —
/// the `IosPlatform` is only linked under `cfg(target_os = "ios")` — so the
/// crate still compiles and the SHARED host is exercised off-device through the
/// test shim (which calls `build_mobile_engine` with a portable fake `Platform`).
#[cfg(feature = "uniffi")]
pub fn build_mobile_engine(
    impls: PlatformImpls,
    listener: Arc<dyn ClientEventListener>,
    permission_sink: Arc<dyn PermissionRequestSink>,
) -> Result<Arc<MobileEngineHandle>, MobileEngineError> {
    #[cfg(target_os = "ios")]
    {
        use platform_ios::{IosPlatform, IosPlatformInputs};
        let linux = impls.mobile_linux.as_ref().ok_or_else(|| {
            MobileEngineError::Internal("iOS requires its Linux runtime user storage".into())
        })?;
        let directories =
            harness_runtime::mobile::mobile_user_directories(linux.managed_root.clone())?;
        let brand_profile = mobile_brand_profile_from_directories(
            &directories,
            &linux.brand_id,
            &linux.linux_user,
            &linux.config_dir_name,
        )?;
        directories.prepare()?;
        directories
            .validate_projects_mount(&linux.workspace_host_path, &linux.stable_workspace_id)?;
        let default_mode = match MobileConfig::default().session_mode {
            MobileSessionMode::Chat => SessionModeDto::Chat,
            MobileSessionMode::Code => SessionModeDto::Code,
        };
        let (cwd, logical_cwd) = directories.resolve_cwd(None, default_mode)?;
        let cfg = MobileConfig {
            brand_runtime_profile: brand_profile.clone(),
            build_info: harness_runtime::mobile::BuildInfo::new(
                env!("CARGO_PKG_VERSION"),
                option_env!("LINGXI_GIT_SHA_SHORT").unwrap_or("unknown"),
            ),
            cwd,
            logical_cwd: Some(logical_cwd),
            lingxi_home: std::path::PathBuf::from(&directories.config_home),
            host_environment: Some(lingxi_core::host::MobileHostEnvironment::new(
                lingxi_core::host::MobileHostOs::Ios,
                None,
                lingxi_core::host::MobileDeviceClass::Unknown,
                lingxi_core::host::MobileExecutionTarget::Unknown,
                lingxi_core::host::MobileLaunchMode::Unknown,
            )),
            // P0.2: production injects the real LINGXI.md hierarchy provider so the
            // orchestrator loads `<cwd>/LINGXI.md` + `<lingxi_home>/LINGXI.md` into
            // its system prompt and `fire_instructions_loaded()` fires over them.
            memory_provider: Some(orchestrator::prompt::real_provider()),
            // The native WebView host renders inline widgets.
            inline_visualization: true,
            // Covers both interactive and scheduled session tool registration.
            local_apps: super::distribution::local_apps_enabled(),
            ..MobileConfig::default()
        };
        let (workspace_host_path, stable_workspace_id) =
            validate_mobile_linux_workspace_config(&impls.app_sandbox_root, linux)
                .map_err(|error| MobileEngineError::Internal(error.to_string()))?;
        let platform: Arc<dyn Platform> = Arc::new(IosPlatform::new(IosPlatformInputs {
            brand_profile: brand_profile.clone(),
            app_sandbox_root: std::path::PathBuf::from(impls.app_sandbox_root),
            camera: Some(impls.camera),
            audio: Some(impls.audio),
            share: impls.share,
            notifications: None,
            clipboard: None,
            device_status: None,
            haptics: None,
            deep_link: None,
            calendar: None,
            contacts: None,
            secure_storage: impls.secure_storage,
            // This lower-level entry point takes no location impl.
            location: None,
            mobile_linux: Some(
                ios_mobile_linux_runtime(linux, Vec::new())
                    .map_err(|error| MobileEngineError::Internal(error.to_string()))?,
            ),
            workspace_host_path: Some(workspace_host_path),
            stable_workspace_id: Some(stable_workspace_id),
            additional_workspace_mounts: Vec::new(),
        }));
        harness_runtime::mobile::build_mobile_engine(cfg, platform, listener, permission_sink)
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (impls, listener, permission_sink);
        Err(MobileEngineError::PlatformUnavailable)
    }
}

/// Open the native scheduled-task store for the selected workspace without
/// constructing a conversation engine.
#[cfg(feature = "uniffi")]
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn build_ios_cron_store(
    app_sandbox_root: String,
    managed_root: String,
    project_cwd: Option<String>,
) -> Result<Arc<MobileCronStoreHandle>, MobileEngineError> {
    use platform_posix_minimal::{PosixClock, PosixFileSystem};

    let directories = harness_runtime::mobile::mobile_user_directories(managed_root.clone())?;
    directories.prepare()?;
    let project_cwd = project_cwd.unwrap_or_else(|| directories.scheduled_cwd.clone());
    let cwd = ios_project_cwd(&managed_root, &project_cwd)?;
    let app_root = std::path::Path::new(&app_sandbox_root)
        .canonicalize()
        .map_err(|error| {
            MobileEngineError::Internal(format!("iOS app sandbox root is unavailable: {error}"))
        })?;
    Ok(Arc::new(MobileCronStoreHandle::new(
        cwd,
        Arc::new(PosixFileSystem::new(app_root)),
        Arc::new(PosixClock::new()),
    )))
}

/// Select the capabilities before entering the construction closure, which
/// may create an engine and attach its App Agent factory. An App Agent never
/// inherits native media, even when a caller supplies a host.
#[cfg(feature = "uniffi")]
fn with_engine_media_host<Media, Output>(
    app_agent_host: bool,
    media_host: Option<Media>,
    build: impl FnOnce(Option<Media>) -> Result<Output, MobileEngineError>,
) -> Result<Output, MobileEngineError> {
    let media_host = if app_agent_host {
        None
    } else {
        Some(media_host.ok_or_else(|| {
            MobileEngineError::Internal("iOS conversations require a native media host".into())
        })?)
    };
    build(media_host)
}

#[cfg(feature = "uniffi")]
#[cfg_attr(feature = "uniffi", uniffi::export(default(location = None)))]
#[allow(clippy::too_many_arguments)] // FFI constructor: one flat arg per Swift callback.
pub fn build_ios_engine_with_config(
    config: IosEngineLaunchConfigFfi,
    listener: Box<dyn IosEventListener>,
    media_host: Option<Arc<IosNativeMediaHost>>,
    share: Box<dyn IosShare>,
    notifications: Box<dyn IosNotification>,
    clipboard: Box<dyn IosClipboard>,
    permissions: Box<dyn IosPermissionSink>,
    secure_storage: Option<Box<dyn IosSecureStorage>>,
    device_control: Option<Box<dyn IosDeviceControl>>,
    // Defaulted so the two callers that have no location impl (the cron
    // bridge, the engine round-trip test) keep compiling untouched; only the
    // conversation host passes one.
    location: Option<Box<dyn IosLocation>>,
) -> Result<Arc<MobileEngineHandle>, MobileEngineError> {
    if !super::distribution::local_apps_enabled() {
        if config.app_agent_host {
            return Err(MobileEngineError::Internal(
                "Local App agents are disabled in this build.".into(),
            ));
        }
        if let Some(linux) = &config.mobile_linux {
            let directories =
                harness_runtime::mobile::mobile_user_directories(linux.managed_root.clone())?;
            let apps = std::path::Path::new(&directories.apps_guest_path);
            if config
                .project_mount_grants
                .iter()
                .chain(config.project_additional_directories.iter())
                .any(|path| std::path::Path::new(path).starts_with(apps))
            {
                return Err(MobileEngineError::Internal(
                    "Local App mounts are disabled in this build.".into(),
                ));
            }
        }
    }
    with_engine_media_host(config.app_agent_host, media_host, |media_host| {
        #[cfg(target_os = "ios")]
        let route_scope = media_host
            .as_ref()
            .map(|host| host.create_engine_media_scope())
            .transpose()?;
        #[cfg(not(target_os = "ios"))]
        let route_scope: Option<(
            Arc<MediaAudioSessionBindingGuard>,
            Arc<dyn harness_runtime::mobile::MediaConversationAttachment>,
        )> = None;
        let listener_guard = route_scope.as_ref().map(|(guard, _)| guard.clone());
        let listener: Arc<dyn ClientEventListener> = Arc::new(IosListenerBridge {
            inner: listener,
            _media_route_guard: retain_media_route_guard(listener_guard.as_ref()),
        });
        #[cfg(target_os = "ios")]
        let device_control = device_control.map(|inner| Arc::new(IosDeviceControlBridge { inner }));
        #[cfg(not(target_os = "ios"))]
        let _ = device_control;
        #[cfg(target_os = "ios")]
        {
            use platform_ios::{IosPlatform, IosPlatformInputs};
            let audio = media_host.as_ref().map(|host| host.audio_service());
            let camera = media_host.as_ref().map(|host| host.camera_control());
            let device_status = device_control
                .clone()
                .map(|service| service.clone() as Arc<dyn lingxi_core::host::DeviceStatusProvider>);
            let haptics = device_control
                .clone()
                .map(|service| service.clone() as Arc<dyn lingxi_core::host::HapticService>);
            let calendar = device_control
                .clone()
                .map(|service| service.clone() as Arc<dyn lingxi_core::host::CalendarProvider>);
            let contacts = device_control
                .clone()
                .map(|service| service.clone() as Arc<dyn lingxi_core::host::ContactsProvider>);
            let deep_link =
                device_control.map(|service| service as Arc<dyn lingxi_core::host::DeepLinkOpener>);

            // Keep every fallible engine-construction step inside this result so a
            // failure after attachment admission always starts the host-owned drain.
            let build_result = (|| -> Result<Arc<MobileEngineHandle>, MobileEngineError> {
                let mut cfg = ios_mobile_config_from_launch_config(&config)?;
                if let (Some(host), Some((route_guard, conversation_attachment))) =
                    (media_host.as_ref(), route_scope.as_ref())
                {
                    cfg.media_service = Some(route_guard.attachment.service());
                    cfg.media_attachment_handle = Some(route_guard.attachment.clone());
                    cfg.media_attachment_confirmed_callback =
                        Some(host.attachment_confirmed_callback(route_guard));
                    cfg.media_conversation_attachment = Some(conversation_attachment.clone());
                }
                let additional_workspace_mounts = ios_project_mount_grants(&config)?;
                let (workspace_host_path, stable_workspace_id) = match config.mobile_linux.as_ref()
                {
                    Some(linux) => {
                        let (workspace, stable_id) =
                            validate_mobile_linux_workspace_config(&config.app_sandbox_root, linux)
                                .map_err(|error| MobileEngineError::Internal(error.to_string()))?;
                        (Some(workspace), Some(stable_id))
                    }
                    None if config.app_agent_host => (None, None),
                    None => {
                        return Err(MobileEngineError::Internal(
                            "iOS conversations require Mobile Linux".into(),
                        ));
                    }
                };
                let platform: Arc<dyn Platform> = Arc::new(IosPlatform::new(IosPlatformInputs {
                    brand_profile: cfg.brand_runtime_profile.clone(),
                    app_sandbox_root: std::path::PathBuf::from(&config.app_sandbox_root),
                    camera,
                    audio,
                    share: Arc::new(IosShareBridge { inner: share }),
                    notifications: Some(Arc::new(IosNotificationBridge {
                        inner: notifications,
                    })),
                    clipboard: Some(Arc::new(IosClipboardBridge { inner: clipboard })),
                    device_status,
                    haptics,
                    deep_link,
                    calendar,
                    contacts,
                    secure_storage: secure_storage.map(|s| {
                        Arc::new(IosSecureStorageBridge { inner: s })
                            as Arc<dyn lingxi_core::host::SecureStorage>
                    }),
                    location: location.map(|l| {
                        Arc::new(IosLocationBridge { inner: l })
                            as Arc<dyn lingxi_core::host::LocationProvider>
                    }),
                    mobile_linux: config
                        .mobile_linux
                        .as_ref()
                        .map(|linux| {
                            ios_mobile_linux_runtime(linux, additional_workspace_mounts.clone())
                        })
                        .transpose()
                        .map_err(|error| MobileEngineError::Internal(error.to_string()))?,
                    workspace_host_path,
                    stable_workspace_id,
                    additional_workspace_mounts,
                }));
                let permission_sink: Arc<dyn PermissionRequestSink> =
                    Arc::new(IosPermissionSinkBridge { inner: permissions });
                let bot = super::personal_bot::prepare(
                    &mut cfg,
                    config.personal_bot_project_id.as_deref(),
                )?;
                let platform = super::personal_bot::access::platform(bot.as_ref(), platform);
                let engine = harness_runtime::mobile::build_mobile_engine(
                    cfg,
                    platform,
                    listener,
                    permission_sink,
                )?;
                if let Some(bot) = bot {
                    bot.apply(&engine)?;
                }
                if let (Some(host), Some((route_guard, _))) =
                    (media_host.as_ref(), route_scope.as_ref())
                {
                    host.track_engine_route(&engine, route_guard);
                    // This UniFFI constructor remains synchronous for its Swift callers.
                    // It runs outside the engine runtime, so use the engine-owned runtime
                    // for the initial trusted provider/session binding.
                    engine
                        .runtime()
                        .block_on(host.update_audio_session_context(engine.clone()))?;
                }
                Ok(engine)
            })();
            match build_result {
                Ok(engine) => Ok(engine),
                Err(error) => {
                    if let (Some(host), Some((route_guard, _))) =
                        (media_host.as_ref(), route_scope.as_ref())
                    {
                        host.revoke_unbuilt_attachment(route_guard.clone());
                    }
                    Err(error)
                }
            }
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = (
                config,
                listener,
                media_host,
                route_scope,
                listener_guard,
                share,
                notifications,
                clipboard,
                permissions,
                secure_storage,
                location,
            );
            Err(MobileEngineError::PlatformUnavailable)
        }
    })
}

#[cfg(all(test, feature = "uniffi"))]
mod media_host_policy_tests {
    use super::{retain_media_route_guard, with_engine_media_host, MediaAudioSessionBindingGuard};
    use audio_provider::media_cloud::AudioProviderCloudRegistry;
    use harness_runtime::mobile::{MediaAttachmentHost, MobileEngineError};
    use std::cell::Cell;
    use std::sync::Arc;

    struct EmptyAttachmentMediaService;

    #[async_trait::async_trait]
    impl media_api::MediaService for EmptyAttachmentMediaService {
        fn capabilities(&self) -> media_api::MediaCapabilities {
            media_api::MediaCapabilities {
                service_epoch: 1,
                support_revision: 1,
                supported_operations: Vec::new(),
                supported_media_kinds: Vec::new(),
                readiness: Vec::new(),
                max_payload_bytes: 1024,
            }
        }

        async fn execute(
            &self,
            _context: media_api::MediaOperationContext,
            _operation: media_api::MediaOperation,
        ) -> Result<media_api::MediaResult, media_api::MediaError> {
            Err(media_api::MediaError::new(
                media_api::MediaErrorKind::Unsupported,
                "empty attachment fixture",
            ))
        }

        async fn read_media(
            &self,
            _context: media_api::MediaOperationContext,
            _media: media_api::MediaRef,
        ) -> Result<media_api::MediaContent, media_api::MediaError> {
            Err(media_api::MediaError::new(
                media_api::MediaErrorKind::NotFound,
                "empty attachment fixture",
            ))
        }

        async fn cancel(
            &self,
            _context: media_api::MediaOperationContext,
        ) -> Result<(), media_api::MediaError> {
            Ok(())
        }
    }

    #[test]
    fn listener_guard_retains_the_route_until_listener_release() {
        assert!(retain_media_route_guard(None).is_none());

        let registry = Arc::new(AudioProviderCloudRegistry::new("wav"));
        let attachment_host = MediaAttachmentHost::new();
        let attachment = attachment_host
            .attach(Arc::new(EmptyAttachmentMediaService))
            .unwrap();
        let guard = Arc::new(MediaAudioSessionBindingGuard::new(registry, attachment));
        let weak = Arc::downgrade(&guard);
        let retained = retain_media_route_guard(Some(&guard)).unwrap();
        assert!(retained.is::<MediaAudioSessionBindingGuard>());

        drop(guard);
        assert!(weak.upgrade().is_some());
        drop(retained);
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn app_agent_builds_without_media() {
        let builds = Cell::new(0);
        let selected = with_engine_media_host(true, None::<Arc<()>>, |host| {
            builds.set(builds.get() + 1);
            Ok(host)
        })
        .unwrap();
        assert!(selected.is_none());
        assert_eq!(builds.get(), 1);
    }

    #[test]
    fn app_agent_discards_supplied_media_before_building() {
        let host = Arc::new(());
        let registrations = Cell::new(0);
        with_engine_media_host(true, Some(host.clone()), |selected| {
            if selected.is_some() {
                registrations.set(registrations.get() + 1);
            }
            assert!(selected.is_none());
            Ok(())
        })
        .unwrap();
        assert_eq!(registrations.get(), 0);
        assert_eq!(Arc::strong_count(&host), 1);
    }

    #[test]
    fn conversation_without_media_fails_before_factory_side_effects() {
        let factory_calls = Cell::new(0);
        let result = with_engine_media_host(false, None::<Arc<()>>, |_| {
            factory_calls.set(factory_calls.get() + 1);
            Ok(())
        });
        assert!(matches!(result, Err(MobileEngineError::Internal(message))
            if message == "iOS conversations require a native media host"));
        assert_eq!(factory_calls.get(), 0);
    }

    #[test]
    fn conversation_with_media_retains_the_supplied_host() {
        let host = Arc::new(());
        let registrations = Cell::new(0);
        with_engine_media_host(false, Some(host.clone()), |selected| {
            assert!(Arc::ptr_eq(selected.as_ref().unwrap(), &host));
            registrations.set(registrations.get() + 1);
            Ok(())
        })
        .unwrap();
        assert_eq!(registrations.get(), 1);
    }
}

#[cfg(all(test, feature = "uniffi"))]
fn account_audio_test_provider() -> (tempfile::TempDir, Arc<AudioProviderHost>) {
    let home = tempfile::tempdir().unwrap();
    let (services, credential_ids) = harness_runtime::account_audio::build_account_audio_services(
        home.path().to_path_buf(),
        "{}",
        "international",
        Arc::new(lingxi_core::host::InMemorySecureStorage::new()),
    )
    .unwrap();
    let provider = Arc::new(AudioProviderHost::from_provider_services(
        services,
        credential_ids,
    ));
    (home, provider)
}

#[cfg(all(test, feature = "uniffi"))]
mod tests {
    use super::mobile_media_scope_tests::{test_media_host, Audio};
    use super::*;
    use media_api::MediaOwner;
    use std::time::Duration;

    fn bind(
        guard: &MediaAudioSessionBindingGuard,
        provider: &Arc<AudioProviderHost>,
        profile: &str,
    ) -> MediaAudioSessionBindingFfi {
        let session_id = "session".to_string();
        let owner = MediaOwner::Session {
            session_id: session_id.clone(),
        };
        let permit = guard.attachment.authorize_owner(&owner).unwrap();
        let account_scope = format!("account:{profile}");
        let generation = guard
            .registry
            .register_attached_session(&permit, profile, &account_scope, provider.clone())
            .unwrap();
        let (attachment_host_id, attachment_generation) = guard.identity();
        let binding = MediaAudioSessionBindingFfi {
            attachment_host_id,
            attachment_generation,
            session_id,
            generation,
            profile_id: profile.into(),
            account_scope,
            region: "international".into(),
        };
        assert!(guard.update(binding.clone()));
        binding
    }

    #[tokio::test]
    async fn clearing_an_audio_binding_preserves_a_newer_engine_owner() {
        let host = test_media_host(Box::new(Audio));
        let (guard, _) = host.create_engine_media_scope().unwrap();
        let (_account_home, provider) = account_audio_test_provider();
        let owner = MediaOwner::Session {
            session_id: "session".into(),
        };
        let scoped = guard
            .attachment
            .authorize_owner(&owner)
            .unwrap()
            .owner()
            .clone();
        let identity = || guard.registry.session_identity_for_owner(&scoped);

        bind(&guard, &provider, "first");
        assert_eq!(identity(), Some(("first".into(), "account:first".into())));
        guard.clear();
        assert_eq!(identity(), None);

        let old = bind(&guard, &provider, "old");
        // A second registration has won, but its owner has not yet published
        // the new binding. The stale guard still holds the old generation.
        let permit = guard.attachment.authorize_owner(&owner).unwrap();
        let generation = guard
            .registry
            .register_attached_session(&permit, "new", "account:new", provider)
            .unwrap();
        assert_ne!(generation, old.generation);
        guard.clear();
        assert_eq!(identity(), Some(("new".into(), "account:new".into())));
        let new = MediaAudioSessionBindingFfi {
            generation,
            profile_id: "new".into(),
            account_scope: "account:new".into(),
            ..old.clone()
        };
        assert!(guard.update(new.clone()));
        drop(permit);
        assert!(!guard.remove_session_context(&old));
        assert_eq!(identity(), Some(("new".into(), "account:new".into())));
        assert!(guard.remove_session_context(&new));
        assert_eq!(identity(), None);
        assert_eq!(
            guard.attachment.revoke(Duration::from_secs(2)).await,
            MediaAttachmentRevocation::Confirmed
        );
        host.attachment_confirmed_callback(&guard)();
    }

    #[tokio::test]
    async fn same_session_routes_are_isolated_by_engine_attachment_registry() {
        let first_host = test_media_host(Box::new(Audio));
        let second_host = test_media_host(Box::new(Audio));
        let (first, _) = first_host.create_engine_media_scope().unwrap();
        let (second, _) = second_host.create_engine_media_scope().unwrap();
        let (_account_home, provider) = account_audio_test_provider();
        let old = bind(&first, &provider, "first");
        let current = bind(&second, &provider, "second");
        assert_eq!(old.generation, current.generation);
        assert_ne!(first.identity(), second.identity());
        let owner = MediaOwner::Session {
            session_id: "session".into(),
        };
        {
            let _permit = second.attachment.authorize_owner(&owner).unwrap();
            assert!(!second.update(old.clone()));
        }
        assert!(!second.remove_session_context(&old));
        first.clear();
        for (host, guard, expected) in [
            (&first_host, &first, None),
            (
                &second_host,
                &second,
                Some(("second".into(), "account:second".into())),
            ),
        ] {
            let permit = guard.attachment.authorize_owner(&owner).unwrap();
            assert_eq!(
                guard.registry.session_identity_for_owner(permit.owner()),
                expected
            );
            drop(permit);
            assert_eq!(
                guard.attachment.revoke(Duration::from_secs(2)).await,
                MediaAttachmentRevocation::Confirmed
            );
            host.attachment_confirmed_callback(guard)();
        }
    }
}

#[cfg(all(test, feature = "uniffi"))]
mod mobile_media_scope_tests {
    use super::super::callbacks::{CameraFfiError, CapturedImageFfi, IosAudioFfiError};
    use super::*;
    use client::protocol::{audio as audio_dto, media as media_dto};
    use media_api::audio::{AudioOperation, AudioOperationContext, AudioOperationId};
    use media_api::{
        MediaOperation, MediaOperationContext, MediaOperationId, MediaOperationKind, MediaOwner,
        MediaResult,
    };
    use std::time::Duration;

    pub(super) struct Audio;
    #[async_trait::async_trait]
    impl IosAudioService for Audio {
        fn capabilities(&self) -> audio_dto::AudioCapabilitySnapshotDto {
            audio_dto::AudioCapabilitySnapshotDto {
                service_epoch: 1,
                support_revision: 1,
                supported_operations: Vec::new(),
                readiness: Vec::new(),
                max_payload_bytes: 1024,
            }
        }
        async fn execute(
            &self,
            request: audio_dto::AudioOperationRequestDto,
        ) -> audio_dto::AudioOperationResultDto {
            match request.operation {
                audio_dto::AudioOperationDto::Status { handle: None } => {
                    audio_dto::AudioOperationResultDto::Status {
                        status: audio_dto::AudioStatusDto {
                            recording: false,
                            playing: false,
                        },
                    }
                }
                _ => panic!("unexpected audio operation in idle media fixture"),
            }
        }
        async fn cancel(&self, _: audio_dto::AudioOperationIdDto) -> Result<(), IosAudioFfiError> {
            Ok(())
        }
    }
    struct Camera;
    #[async_trait::async_trait]
    impl IosCamera for Camera {
        async fn capture_photo(
            &self,
            _: bool,
            _: bool,
        ) -> Result<CapturedImageFfi, CameraFfiError> {
            Err(CameraFfiError::DeviceUnavailable)
        }
        async fn pick_from_library(&self) -> Result<CapturedImageFfi, CameraFfiError> {
            Err(CameraFfiError::DeviceUnavailable)
        }
        async fn capture_photo_sized(
            &self,
            _: bool,
            _: bool,
            _: u32,
            _: f32,
        ) -> Result<CapturedImageFfi, CameraFfiError> {
            Err(CameraFfiError::DeviceUnavailable)
        }
        async fn pick_from_library_sized(
            &self,
            _: u32,
            _: f32,
        ) -> Result<CapturedImageFfi, CameraFfiError> {
            Err(CameraFfiError::DeviceUnavailable)
        }
    }
    struct Devices;
    #[async_trait::async_trait]
    impl IosMediaDevicePorts for Devices {
        fn supported_session_modes(&self) -> Vec<media_dto::MediaSessionModeDto> {
            Vec::new()
        }
        async fn request(
            &self,
            _: media_dto::MediaDeviceRequestEnvelopeDto,
        ) -> media_dto::MediaDeviceResponseDto {
            panic!("this fixture does not open devices")
        }
        async fn attachment_drained(&self, _: String, _: u64) {}
    }

    pub(super) fn test_media_host(audio: Box<dyn IosAudioService>) -> Arc<IosNativeMediaHost> {
        let config = r#"{"schemaVersion":4,"recognition":{"source":"automatic","cloud":{"binding":"follow_session"}},"speech":{"source":"automatic","cloud":{"binding":"follow_session"}},"language":"auto","rate":1.0}"#;
        IosNativeMediaHost::new(audio, Box::new(Camera), Box::new(Devices), config.into()).unwrap()
    }

    #[tokio::test]
    async fn attachment_drain_waits_for_closing_scope_without_revoking_active_scope() {
        let host = test_media_host(Box::new(Audio));
        let (closing, _) = host.create_engine_media_scope().unwrap();
        let (active, _) = host.create_engine_media_scope().unwrap();
        assert_eq!(
            host.wait_for_attachment_drain(100).await,
            IosMediaDrainStatus::Ready
        );

        let mut fence = closing.attachment.retain_for_host_cleanup().unwrap();
        closing.attachment.begin_revoke();
        assert_eq!(
            closing.attachment.drain_media(Duration::from_secs(2)).await,
            MediaAttachmentRevocation::Confirmed
        );
        assert_eq!(closing.attachment.phase(), MediaAttachmentPhase::Revoking);
        assert_eq!(
            host.wait_for_attachment_drain(5).await,
            IosMediaDrainStatus::TimedOut
        );
        assert!(host.create_engine_media_scope().is_err());

        let waiter_host = host.clone();
        let waiter =
            tokio::spawn(async move { waiter_host.wait_for_attachment_drain(2_000).await });
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());
        waiter.abort();
        assert!(waiter.await.unwrap_err().is_cancelled());
        fence.confirm().unwrap();
        assert_eq!(
            host.wait_for_attachment_drain(2_000).await,
            IosMediaDrainStatus::Ready
        );
        assert_eq!(closing.attachment.phase(), MediaAttachmentPhase::Revoked);
        assert_eq!(active.attachment.phase(), MediaAttachmentPhase::Active);
        let (replacement, _) = host.create_engine_media_scope().unwrap();
        assert_ne!(replacement.attachment.id(), active.attachment.id());
        host.attachment_confirmed_callback(&closing)();
        for guard in [&active, &replacement] {
            assert_eq!(
                guard.attachment.revoke(Duration::from_secs(2)).await,
                MediaAttachmentRevocation::Confirmed
            );
            host.attachment_confirmed_callback(guard)();
        }
    }

    #[tokio::test]
    async fn attachment_drain_late_confirmation_removes_unbuilt_host_entry() {
        let host = test_media_host(Box::new(Audio));
        let (guard, _) = host.create_engine_media_scope().unwrap();
        let attachment = guard.attachment.clone();
        let id = attachment.id().clone();
        let mut fence = attachment.retain_for_host_cleanup().unwrap();
        attachment.begin_revoke();
        let drain = IosNativeMediaHost::finish_attachment_drain(
            attachment.clone(),
            host.attachment_confirmed_callback(&guard),
            Duration::from_millis(1),
        );
        tokio::pin!(drain);
        // Poll the same drain future past its initial observation deadline
        // while the cleanup fence keeps the attachment in Revoking.
        tokio::select! {
            biased;
            _ = &mut drain => panic!("drain completed before host cleanup"),
            _ = tokio::time::sleep(Duration::from_millis(25)) => {}
        }
        assert_eq!(attachment.phase(), MediaAttachmentPhase::Revoking);
        assert!(host.media_attachment_host.attachment(&id).is_some());
        fence.confirm().unwrap();
        drain.await;
        assert_eq!(attachment.phase(), MediaAttachmentPhase::Revoked);
        assert!(host.media_attachment_host.attachment(&id).is_none());
        assert!(!host
            .attachment_routes
            .lock()
            .unwrap()
            .contains_key(&guard.identity()));
    }

    #[tokio::test]
    async fn attachment_drain_confirmed_between_timeout_and_phase_check_releases_route() {
        let host = test_media_host(Box::new(Audio));
        let (guard, _) = host.create_engine_media_scope().unwrap();
        let attachment = guard.attachment.clone();
        let mut fence = attachment.retain_for_host_cleanup().unwrap();
        attachment.begin_revoke();
        let reason = match attachment.revoke(Duration::from_millis(1)).await {
            MediaAttachmentRevocation::Unknown { reason } => reason,
            MediaAttachmentRevocation::Confirmed => panic!("host cleanup fence was not held"),
        };
        assert_eq!(
            attachment.drain_media(Duration::from_secs(2)).await,
            MediaAttachmentRevocation::Confirmed
        );
        fence.confirm().unwrap();
        assert_eq!(attachment.phase(), MediaAttachmentPhase::Revoked);
        assert!(host
            .attachment_routes
            .lock()
            .unwrap()
            .contains_key(&guard.identity()));
        // The initial observer has timed out, but final confirmation arrived
        // before the production handler reads the phase.
        IosNativeMediaHost::finish_unconfirmed_attachment(
            attachment,
            host.attachment_confirmed_callback(&guard),
            reason,
        )
        .await;
        assert!(!host
            .attachment_routes
            .lock()
            .unwrap()
            .contains_key(&guard.identity()));
    }

    #[test]
    fn attachment_drain_fences_exact_engine_while_native_arc_is_retained() {
        let temp = tempfile::tempdir().unwrap();
        let host = test_media_host(Box::new(Audio));
        let (closing, conversation) = host.create_engine_media_scope().unwrap();
        let on_confirmed = host.attachment_confirmed_callback(&closing);
        let engine = crate::tests::build_handle_with_config(temp.path(), |cfg| {
            cfg.media_service = Some(closing.attachment.service());
            cfg.media_attachment_handle = Some(closing.attachment.clone());
            cfg.media_attachment_confirmed_callback = Some(on_confirmed);
            cfg.media_conversation_attachment = Some(conversation);
        });
        let retained_engine = engine.clone();
        let weak_engine = Arc::downgrade(&engine);
        let (active, _) = host.create_engine_media_scope().unwrap();
        let foreign_host = test_media_host(Box::new(Audio));
        let (foreign, _) = foreign_host.create_engine_media_scope().unwrap();
        host.track_engine_route(&engine, &closing);
        let mut fence = closing.attachment.retain_for_host_cleanup().unwrap();

        drop(engine);
        assert!(weak_engine.upgrade().is_some());
        assert_eq!(closing.attachment.phase(), MediaAttachmentPhase::Active);
        assert!(foreign_host
            .begin_engine_attachment_drain(retained_engine.clone())
            .is_err());
        assert_eq!(foreign.attachment.phase(), MediaAttachmentPhase::Active);
        host.begin_engine_attachment_drain(retained_engine.clone())
            .unwrap();
        host.begin_engine_attachment_drain(retained_engine.clone())
            .unwrap();
        assert_eq!(closing.attachment.phase(), MediaAttachmentPhase::Revoking);
        assert_eq!(active.attachment.phase(), MediaAttachmentPhase::Active);

        let observer = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        observer.block_on(async {
            assert_eq!(
                closing.attachment.drain_media(Duration::from_secs(2)).await,
                MediaAttachmentRevocation::Confirmed
            );
            assert_eq!(
                host.wait_for_attachment_drain(5).await,
                IosMediaDrainStatus::TimedOut
            );
            assert!(host.create_engine_media_scope().is_err());
            let waiter_host = host.clone();
            let waiter =
                tokio::spawn(async move { waiter_host.wait_for_attachment_drain(2_000).await });
            tokio::task::yield_now().await;
            assert!(!waiter.is_finished());
            waiter.abort();
            assert!(waiter.await.unwrap_err().is_cancelled());
        });
        // SDK Drop begins revocation of the same attachment while its host
        // cleanup fence and the detached drain are still outstanding.
        drop(retained_engine);
        assert!(weak_engine.upgrade().is_none());
        assert_eq!(closing.attachment.phase(), MediaAttachmentPhase::Revoking);
        observer.block_on(async {
            fence.confirm().unwrap();
            assert_eq!(
                host.wait_for_attachment_drain(2_000).await,
                IosMediaDrainStatus::Ready
            );
            assert_eq!(closing.attachment.phase(), MediaAttachmentPhase::Revoked);
            assert_eq!(active.attachment.phase(), MediaAttachmentPhase::Active);
            assert_eq!(foreign.attachment.phase(), MediaAttachmentPhase::Active);
            for (owner, guard) in [(&host, &active), (&foreign_host, &foreign)] {
                assert_eq!(
                    guard.attachment.revoke(Duration::from_secs(2)).await,
                    MediaAttachmentRevocation::Confirmed
                );
                owner.attachment_confirmed_callback(guard)();
            }
        });
    }

    struct FailedOwnerEndAudio;
    #[async_trait::async_trait]
    impl IosAudioService for FailedOwnerEndAudio {
        fn capabilities(&self) -> audio_dto::AudioCapabilitySnapshotDto {
            audio_dto::AudioCapabilitySnapshotDto {
                service_epoch: 1,
                support_revision: 1,
                supported_operations: vec![audio_dto::AudioOperationKindDto::Record],
                readiness: Vec::new(),
                max_payload_bytes: 1024,
            }
        }

        async fn execute(
            &self,
            request: audio_dto::AudioOperationRequestDto,
        ) -> audio_dto::AudioOperationResultDto {
            match request.operation {
                audio_dto::AudioOperationDto::StartRecording { .. } => {
                    audio_dto::AudioOperationResultDto::RecordingStarted {
                        handle: "recording-1".into(),
                    }
                }
                audio_dto::AudioOperationDto::EndOwner => {
                    audio_dto::AudioOperationResultDto::FailedWithoutResource {
                        error: audio_dto::AudioErrorDto {
                            kind: audio_dto::AudioErrorKindDto::NativeFailure,
                            message: "owner end unconfirmed".into(),
                        },
                    }
                }
                audio_dto::AudioOperationDto::Status { .. } => {
                    audio_dto::AudioOperationResultDto::Status {
                        status: audio_dto::AudioStatusDto {
                            recording: true,
                            playing: false,
                        },
                    }
                }
                _ => panic!("unexpected audio operation"),
            }
        }

        async fn cancel(&self, _: audio_dto::AudioOperationIdDto) -> Result<(), IosAudioFfiError> {
            Ok(())
        }
    }

    #[test]
    fn attachment_drain_unknown_fails_closed_and_retains_owner() {
        let temp = tempfile::tempdir().unwrap();
        let host = test_media_host(Box::new(FailedOwnerEndAudio));
        let (guard, conversation) = host.create_engine_media_scope().unwrap();
        let on_confirmed = host.attachment_confirmed_callback(&guard);
        let engine = crate::tests::build_handle_with_config(temp.path(), |cfg| {
            cfg.media_service = Some(guard.attachment.service());
            cfg.media_attachment_handle = Some(guard.attachment.clone());
            cfg.media_attachment_confirmed_callback = Some(on_confirmed);
            cfg.media_conversation_attachment = Some(conversation);
        });
        host.track_engine_route(&engine, &guard);
        let audio = guard
            .attachment
            .audio_service(host.audio_service())
            .unwrap();
        engine.runtime().block_on(async {
            audio
                .execute(
                    AudioOperationContext::new(
                        AudioOperationId::new(1, 1),
                        MediaOwner::Session {
                            session_id: "session-a".into(),
                        },
                    ),
                    AudioOperation::StartRecording {
                        sample_rate_hz: 24_000,
                        format: "wav".into(),
                    },
                )
                .await
                .unwrap();
            host.begin_engine_attachment_drain(engine.clone()).unwrap();
            assert_eq!(
                host.wait_for_attachment_drain(2_000).await,
                IosMediaDrainStatus::Unknown
            );
            assert_eq!(guard.attachment.phase(), MediaAttachmentPhase::Unknown);
            assert!(host.create_engine_media_scope().is_err());
            assert!(host
                .media_attachment_host
                .attachment(guard.attachment.id())
                .is_some());
        });
    }

    #[tokio::test]
    async fn native_host_engine_scopes_share_service_without_sharing_owner_routes() {
        let config = r#"{"schemaVersion":4,"recognition":{"source":"automatic","cloud":{"binding":"follow_session"}},"speech":{"source":"automatic","cloud":{"binding":"follow_session"}},"language":"auto","rate":1.0}"#;
        let host = IosNativeMediaHost::new(
            Box::new(Audio),
            Box::new(Camera),
            Box::new(Devices),
            config.into(),
        )
        .unwrap();
        let (first_binding, _) = host.create_engine_media_scope().unwrap();
        let (second_binding, _) = host.create_engine_media_scope().unwrap();
        let first = &first_binding.attachment;
        let second = &second_binding.attachment;
        assert_ne!(first.id(), second.id());
        assert!(Arc::ptr_eq(
            &first_binding.registry,
            &second_binding.registry
        ));
        assert!(Arc::ptr_eq(
            &first_binding.registry,
            &host.inner.cloud_audio_registry()
        ));
        let owner = MediaOwner::Session {
            session_id: "same-session".into(),
        };
        for (generation, attachment) in [(1, first), (2, second)] {
            // Harness mobile assembly binds the platform audio service to the
            // same attachment, even if the engine never uses direct audio.
            let _audio = attachment.audio_service(host.audio_service()).unwrap();
            let service = attachment.service();
            let capabilities = service.capabilities_for(&owner);
            assert!(capabilities.supports(MediaOperationKind::Sources));
            let context = MediaOperationContext::new(
                MediaOperationId::new(generation, capabilities.service_epoch),
                owner.clone(),
            );
            assert!(matches!(
                service
                    .execute(
                        context,
                        MediaOperation::Sources {
                            kind: None,
                            usage: None
                        }
                    )
                    .await,
                Ok(MediaResult::Sources { .. })
            ));
        }
        let (_first_account_home, first_provider) = account_audio_test_provider();
        let (_second_account_home, second_provider) = account_audio_test_provider();
        let registry = first_binding.registry.clone();
        for (attachment, provider) in [(first, &first_provider), (second, &second_provider)] {
            let permit = attachment.authorize_owner(&owner).unwrap();
            registry
                .register_attached_profile(&permit, "openai", provider.clone())
                .unwrap();
            registry
                .bind_attached_session_to_profile(&permit, "openai", "account:openai")
                .unwrap();
        }
        let callback = host.attachment_confirmed_callback(&first_binding);
        callback();
        assert!(registry
            .provider_for_attached_session(first.id(), "same-session", "openai", "account:openai")
            .is_ok());
        let (idle, _) = host.create_engine_media_scope().unwrap();
        let _idle_audio = idle.attachment.audio_service(host.audio_service()).unwrap();
        let idle_key = idle.identity();
        let idle_callback = host.attachment_confirmed_callback(&idle);
        assert_eq!(
            idle.attachment.revoke(Duration::from_secs(2)).await,
            MediaAttachmentRevocation::Confirmed
        );
        idle_callback();
        assert!(!host
            .attachment_routes
            .lock()
            .unwrap()
            .contains_key(&idle_key));
        first.begin_revoke();
        callback();
        assert!(registry
            .provider_for_attached_session(first.id(), "same-session", "openai", "account:openai")
            .is_ok());
        assert_eq!(
            first.revoke(Duration::from_secs(2)).await,
            MediaAttachmentRevocation::Confirmed
        );
        callback();
        assert!(registry
            .provider_for_attached_session(first.id(), "same-session", "openai", "account:openai")
            .is_err());
        assert!(Arc::ptr_eq(
            &registry
                .provider_for_attached_session(
                    second.id(),
                    "same-session",
                    "openai",
                    "account:openai"
                )
                .unwrap(),
            &second_provider
        ));
        assert_eq!(
            second.revoke(Duration::from_secs(2)).await,
            MediaAttachmentRevocation::Confirmed
        );
        host.attachment_confirmed_callback(&second_binding)();
    }
}
