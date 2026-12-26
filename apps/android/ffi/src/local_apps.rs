//! The app library/runtime is independent of MobileEngineHandle and account login.
#[cfg(feature = "uniffi")]
pub use harness_runtime::mobile::unified_local_apps::{
    MobileLocalAppError, MobileLocalAppServiceHandle,
};

// The same JNI library is packaged in debug and release builds. The Gradle
// variant owns this decision, not the Cargo optimization profile. Fail closed
// before Application.onCreate and never change policy within the process.
static LOCAL_APPS: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

#[uniffi::export]
pub fn configure_android_local_apps(enabled: bool) {
    let _ = LOCAL_APPS.set(enabled);
}

pub(crate) fn enabled() -> bool {
    LOCAL_APPS.get().copied().unwrap_or(false)
}

#[uniffi::export]
pub fn build_android_local_app_service(
    config_home: String,
    runtime: Option<std::sync::Arc<super::linux_runtime::AndroidMobileLinuxRuntimeHandle>>,
) -> Result<std::sync::Arc<MobileLocalAppServiceHandle>, MobileLocalAppError> {
    if !enabled() {
        return Err(MobileLocalAppError::Initialization {
            message: "Local Apps are disabled in this build".into(),
        });
    }
    MobileLocalAppServiceHandle::new(
        config_home.into(),
        runtime.map(|handle| handle.runtime.clone()),
        "android".into(),
    )
}
