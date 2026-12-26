//! One XCFramework is linked into both public and internal builds. The native
//! application provides its compile-time policy exactly once at process start.
//! Missing initialization is fail-closed, including headless launches.
use std::sync::OnceLock;

static LOCAL_APPS: OnceLock<bool> = OnceLock::new();

#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn configure_ios_distribution(local_apps: bool) -> bool {
    *LOCAL_APPS.get_or_init(|| local_apps)
}

pub(super) fn local_apps_enabled() -> bool {
    LOCAL_APPS.get().copied().unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_by_default_and_cannot_be_reenabled_after_startup() {
        assert!(!local_apps_enabled());
        assert!(!configure_ios_distribution(false));
        assert!(!configure_ios_distribution(true));
        assert!(!local_apps_enabled());
    }
}
