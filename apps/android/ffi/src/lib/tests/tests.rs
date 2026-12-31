use std::sync::Arc;

use async_trait::async_trait;
use client::protocol::events::ClientEvent;
use client::protocol::permission::PermissionRequest as PermissionRequestDto;
use harness_runtime::mobile::{ClientEventListener, MobileConfig, PermissionRequestSink};
use lingxi_core::host::{
    CameraControl, Clock, FileSystem, HttpTransport, LocationProvider, Platform, ProcessRunner,
    Sandbox, SharingService, WorktreeManager,
};
use tokio::sync::Mutex;

#[path = "hosted_bot_loopback.rs"]
mod hosted_bot_loopback;

struct FakeAndroidLocation {
    failure: Option<&'static str>,
}

#[async_trait]
impl super::AndroidLocation for FakeAndroidLocation {
    async fn current_location(&self) -> Result<super::LocationFixFfi, super::LocationFfiError> {
        match self.failure {
            Some("permission") => Err(super::LocationFfiError::PermissionDenied),
            Some("unavailable") => Err(super::LocationFfiError::Unavailable),
            Some("timeout") => Err(super::LocationFfiError::Timeout),
            Some(message) => Err(super::LocationFfiError::Other {
                message: message.to_string(),
            }),
            None => Ok(super::LocationFixFfi {
                latitude: 31.2304,
                longitude: 121.4737,
                accuracy_m: Some(20.5),
                timestamp_ms: 1_753_000_000_000,
            }),
        }
    }
}

#[tokio::test]
async fn android_location_bridge_maps_fix_and_stable_errors() {
    let success = super::AndroidLocationBridge {
        inner: Box::new(FakeAndroidLocation { failure: None }),
    }
    .current_location()
    .await
    .expect("location fix");
    assert_eq!(success.latitude, 31.2304);
    assert_eq!(success.longitude, 121.4737);
    assert_eq!(success.accuracy_m, Some(20.5));
    assert_eq!(success.timestamp_ms, 1_753_000_000_000);

    let permission = super::AndroidLocationBridge {
        inner: Box::new(FakeAndroidLocation {
            failure: Some("permission"),
        }),
    }
    .current_location()
    .await
    .expect_err("permission failure");
    assert!(matches!(
        permission,
        lingxi_core::host::LocationError::PermissionDenied
    ));

    let unavailable = super::AndroidLocationBridge {
        inner: Box::new(FakeAndroidLocation {
            failure: Some("unavailable"),
        }),
    }
    .current_location()
    .await
    .expect_err("unavailable failure");
    assert!(matches!(
        unavailable,
        lingxi_core::host::LocationError::Unavailable
    ));

    let timeout = super::AndroidLocationBridge {
        inner: Box::new(FakeAndroidLocation {
            failure: Some("timeout"),
        }),
    }
    .current_location()
    .await
    .expect_err("timeout failure");
    assert!(matches!(timeout, lingxi_core::host::LocationError::Timeout));

    let other = super::AndroidLocationBridge {
        inner: Box::new(FakeAndroidLocation {
            failure: Some("native failure"),
        }),
    }
    .current_location()
    .await
    .expect_err("other failure");
    assert!(matches!(
        other,
        lingxi_core::host::LocationError::Other(message) if message == "native failure"
    ));
}

#[test]
fn android_host_environment_maps_to_shared_stable_facts() {
    let environment: lingxi_core::host::mobile_runtime_environment::MobileHostEnvironment =
        super::AndroidHostEnvironmentFfi {
            host_os_version: Some("16 (API 36)".to_string()),
            device_class: super::AndroidDeviceClassFfi::Tablet,
            execution_target: super::AndroidExecutionTargetFfi::Emulator,
            launch_mode: super::AndroidLaunchModeFfi::ScheduledHeadless,
        }
        .into();

    assert_eq!(
        environment.host_os,
        lingxi_core::host::mobile_runtime_environment::MobileHostOs::Android
    );
    assert_eq!(environment.host_os_version.as_deref(), Some("16 (API 36)"));
    assert_eq!(
        environment.device_class,
        lingxi_core::host::mobile_runtime_environment::MobileDeviceClass::Tablet
    );
    assert_eq!(
        environment.execution_target,
        lingxi_core::host::mobile_runtime_environment::MobileExecutionTarget::Emulator
    );
    assert_eq!(
        environment.launch_mode,
        lingxi_core::host::mobile_runtime_environment::MobileLaunchMode::ScheduledHeadless
    );
}

/// Off-device fake [`Platform`] shim (portable `platform-posix-minimal`
/// handles over a temp root). Lets the SHARED `build_mobile_engine` build a
/// real handle on CI without an Android device — exactly the spec §8 "prove
/// from a Kotlin unit test", run on the host.
struct HostFakePlatform {
    fs: Arc<dyn FileSystem>,
    http: Arc<dyn HttpTransport>,
    clock: Arc<dyn Clock>,
    process: Arc<dyn ProcessRunner>,
    sandbox: Arc<dyn Sandbox>,
    worktree: Arc<dyn WorktreeManager>,
    storage: Option<Arc<dyn lingxi_core::host::SecureStorage>>,
}

impl HostFakePlatform {
    fn new(root: std::path::PathBuf) -> Self {
        use platform_posix_minimal::{
            PosixClock, PosixFileSystem, PosixHttp, PosixProcess, PosixSandbox, PosixWorktree,
        };
        Self {
            fs: Arc::new(PosixFileSystem::new(root)),
            http: Arc::new(PosixHttp::new()),
            clock: Arc::new(PosixClock::new()),
            process: Arc::new(PosixProcess::new()),
            sandbox: Arc::new(PosixSandbox::new()),
            worktree: Arc::new(PosixWorktree::new()),
            storage: None,
        }
    }
}

impl Platform for HostFakePlatform {
    fn secure_storage(&self) -> Option<Arc<dyn lingxi_core::host::SecureStorage>> {
        self.storage.clone()
    }

    fn filesystem(&self) -> Arc<dyn FileSystem> {
        self.fs.clone()
    }
    fn http(&self) -> Arc<dyn HttpTransport> {
        self.http.clone()
    }
    fn clock(&self) -> Arc<dyn Clock> {
        self.clock.clone()
    }
    fn process(&self) -> Arc<dyn ProcessRunner> {
        self.process.clone()
    }
    fn sandbox(&self) -> Arc<dyn Sandbox> {
        self.sandbox.clone()
    }
    fn worktree(&self) -> Arc<dyn WorktreeManager> {
        self.worktree.clone()
    }
    fn camera(&self) -> Option<Arc<dyn CameraControl>> {
        None
    }
    fn share(&self) -> Option<Arc<dyn SharingService>> {
        None
    }
}

/// A host-fake [`ClientEventListener`] that records every delivered event.
#[derive(Default)]
struct FakeListener {
    received: Mutex<Vec<ClientEvent>>,
}

#[async_trait]
impl ClientEventListener for FakeListener {
    async fn on_event(&self, event: ClientEvent) {
        self.received.lock().await.push(event);
    }
}

/// A [`PermissionRequestSink`] that records the gate's outbound requests.
#[derive(Default)]
struct RecordingPermissionSink {
    count: std::sync::atomic::AtomicUsize,
}

#[async_trait]
impl PermissionRequestSink for RecordingPermissionSink {
    async fn emit_request(&self, _request: PermissionRequestDto) {
        self.count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
}

pub(super) fn build_handle(
    root: &std::path::Path,
) -> Arc<harness_runtime::mobile::MobileEngineHandle> {
    build_handle_with_config(root, |_| {})
}

pub(super) fn build_handle_with_config(
    root: &std::path::Path,
    configure: impl FnOnce(&mut MobileConfig),
) -> Arc<harness_runtime::mobile::MobileEngineHandle> {
    let platform: Arc<dyn Platform> = Arc::new(HostFakePlatform::new(root.to_path_buf()));
    let listener: Arc<dyn ClientEventListener> = Arc::new(FakeListener::default());
    let perm_sink: Arc<dyn PermissionRequestSink> = Arc::new(RecordingPermissionSink::default());
    let mut cfg = MobileConfig {
        build_info: harness_runtime::mobile::BuildInfo::new(
            env!("CARGO_PKG_VERSION"),
            option_env!("LINGXI_GIT_SHA_SHORT").unwrap_or("unknown"),
        ),
        cwd: root.to_path_buf(),
        lingxi_home: root.join(".lingxi"),
        ..MobileConfig::default()
    };
    configure(&mut cfg);
    harness_runtime::mobile::build_mobile_engine(cfg, platform, listener, perm_sink)
        .expect("shared build_mobile_engine failed")
}

/// F3-04: the re-exported [`MobileEngineHandle`] holds the handle-owned tokio
/// runtime AND the registered listener AND the connection-scoped permission
/// gate — the grown-up form of the M8 stub (which held only a `Platform` +
/// `skill_count`).
#[test]
fn handle_holds_runtime_and_listener() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let handle = build_handle(tmp.path());

    // Owns a live tokio runtime — drive a trivial future on it to prove it.
    let two = handle.runtime().block_on(async { 1 + 1 });
    assert_eq!(two, 2);

    // Holds the wired runtime: the orchestrator + the connection-scoped
    // adapter permission gate + the registered listener are all reachable.
    let _orch: Arc<orchestrator::ConversationOrchestrator> = handle.inner().orchestrator.clone();
    let _gate = handle.permission_gate();
    let _listener: Arc<dyn ClientEventListener> = handle.listener();
}

/// F3-04: `create_session` is no longer the M8 stub (which returned an
/// `Internal` error). With a real wired runtime it returns the connection's
/// live session ref.
#[test]
fn create_session_no_longer_stubbed() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let handle = build_handle(tmp.path());

    let session = handle
        .create_session("claude-sonnet-4-20250514".to_string())
        .expect("create_session must no longer be stubbed");
    assert_eq!(session, 1);
}

#[test]
fn android_guest_shell_requires_explicit_policy() {
    use super::{android_guest_shell_enabled, AndroidShellConfigFfi};
    assert!(!android_guest_shell_enabled(None));
    let mut shell = AndroidShellConfigFfi {
        enable_shell: true,
        secrets_in_keystore: true,
        shell_data_exposure_accepted: true,
    };
    assert!(android_guest_shell_enabled(Some(&shell)));
    shell.secrets_in_keystore = false;
    assert!(!android_guest_shell_enabled(Some(&shell)));
    shell.secrets_in_keystore = true;
    shell.shell_data_exposure_accepted = false;
    assert!(!android_guest_shell_enabled(Some(&shell)));
    shell.shell_data_exposure_accepted = true;
    shell.enable_shell = false;
    assert!(!android_guest_shell_enabled(Some(&shell)));
}

/// P4-T10: the Git-tool registration gate is the conjunction of all three
/// inputs — `true` ONLY when every input is `true`, `false` if any single
/// input is `false`. The token is NOT a gate input (spec §G5). Host-testable.
#[test]
fn android_git_gate_is_all_three_conjuncts() {
    use super::android_git_gate;

    // All three true → enabled.
    assert!(
        android_git_gate(true, true, true),
        "gate must be enabled when all three conjuncts hold"
    );

    // Each single-false case → disabled.
    let cases = [
        (0, "enable_git"),
        (1, "workspace_ready"),
        (2, "ca_store_reachable"),
    ];
    for (false_idx, label) in cases {
        let mut args = [true; 3];
        args[false_idx] = false;
        assert!(
            !android_git_gate(args[0], args[1], args[2]),
            "gate must be disabled when {label} is false"
        );
    }
}

#[test]
fn android_project_cwd_uses_the_linux_user_home_and_accepts_multiple_directories() {
    let temp = tempfile::tempdir().unwrap();
    let managed = temp.path().join("runtime");
    let directories =
        harness_runtime::mobile::mobile_user_directories(managed.display().to_string()).unwrap();
    directories.prepare().unwrap();
    let a = std::path::Path::new(&directories.projects).join("project-a/workspace");
    let b = std::path::Path::new(&directories.home).join("other-worktree");
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();
    assert_eq!(
        super::android_project_cwd(managed.to_str().unwrap(), &directories.scheduled_cwd).unwrap(),
        std::path::Path::new(&directories.scheduled_cwd)
            .canonicalize()
            .unwrap()
    );
    for directory in [&a, &b] {
        assert_eq!(
            super::android_project_cwd(managed.to_str().unwrap(), directory.to_str().unwrap())
                .unwrap(),
            directory.canonicalize().unwrap()
        );
    }
    assert_eq!(
        super::android_project_cwd(managed.to_str().unwrap(), "/home/lingxi/other-worktree")
            .unwrap(),
        b.canonicalize().unwrap()
    );
    assert!(
        super::android_project_cwd(managed.to_str().unwrap(), temp.path().to_str().unwrap())
            .is_err()
    );
    #[cfg(unix)]
    {
        let escape = std::path::Path::new(&directories.projects).join("escape");
        std::os::unix::fs::symlink(temp.path(), &escape).unwrap();
        assert!(
            super::android_project_cwd(managed.to_str().unwrap(), escape.to_str().unwrap())
                .is_err()
        );
    }
}

#[test]
fn android_engine_cwd_uses_fixed_mode_and_explicit_scheduler_or_project() {
    use harness_runtime::mobile::SessionModeDto;

    let temp = tempfile::tempdir().unwrap();
    let directories = harness_runtime::mobile::mobile_user_directories(
        temp.path().join("runtime").display().to_string(),
    )
    .unwrap();
    directories.prepare().unwrap();
    let project = std::path::Path::new(&directories.projects).join("project-a");
    std::fs::create_dir_all(&project).unwrap();

    for (mode, host, guest) in [
        (
            SessionModeDto::Chat,
            &directories.chat_cwd,
            &directories.chat_guest_cwd,
        ),
        (
            SessionModeDto::Code,
            &directories.code_cwd,
            &directories.code_guest_cwd,
        ),
    ] {
        let selected =
            super::configuration::android_engine_cwd(&directories, None, mode, false).unwrap();
        assert_eq!(
            selected.0,
            std::path::Path::new(host).canonicalize().unwrap()
        );
        assert_eq!(selected.1, std::path::PathBuf::from(guest));
        let explicit =
            super::configuration::android_engine_cwd(&directories, project.to_str(), mode, false)
                .unwrap();
        assert_eq!(explicit.0, project.canonicalize().unwrap());
        assert_eq!(
            explicit.1,
            std::path::Path::new(&directories.projects_guest_path).join("project-a")
        );
        let controller =
            super::configuration::android_engine_cwd(&directories, None, mode, true).unwrap();
        assert_eq!(
            controller.0,
            std::path::Path::new(&directories.scheduled_cwd)
                .canonicalize()
                .unwrap()
        );
        assert_eq!(
            controller.1,
            std::path::PathBuf::from(&directories.scheduled_guest_cwd)
        );
        assert!(
            super::configuration::android_engine_cwd(&directories, Some(""), mode, false).is_err()
        );
    }
}

#[test]
fn ffi_mapping_disabled_when_enable_git_false() {
    use super::android_git_gate;

    let cfg = super::AndroidGitConfigFfi {
        enable_git: false,
        // Use the workspace's own dir so the readiness check would pass.
        workspace_root: env!("CARGO_MANIFEST_DIR").to_string(),
        // Empty CA dir is treated as reachable (libgit2/OpenSSL defaults).
        ca_cert_dir: String::new(),
        ssh_private_key_path: String::new(),
        ssh_public_key_path: String::new(),
        ssh_known_hosts_sha256_hex: Vec::new(),
    };

    let workspace_ready = std::path::Path::new(&cfg.workspace_root).is_dir();
    let ca_store_reachable =
        cfg.ca_cert_dir.is_empty() || std::path::Path::new(&cfg.ca_cert_dir).exists();
    assert!(workspace_ready, "fixture workspace_root must be a real dir");
    assert!(ca_store_reachable, "empty CA dir must count as reachable");

    // Secrets now ride the per-op `AndroidGitCredentialProvider` callback
    // rather than the FFI config; `has_token` reflects whether that provider
    // is present (mirrors `build_android_engine`'s `credential_provider.is_some()`).
    let credential_provider: Option<std::sync::Arc<dyn tool_api::GitCredentialProvider>> = Some(
        std::sync::Arc::new(super::AndroidGitCredentialProviderBridge {
            inner: Box::new(TestCredProvider),
        }),
    );

    let ctx = tool_api::MobileGitToolCtx {
        enabled: android_git_gate(cfg.enable_git, workspace_ready, ca_store_reachable),
        has_token: credential_provider.is_some(),
        workspace_root: cfg.workspace_root.clone(),
    };

    assert!(
        !ctx.enabled,
        "Git must be disabled when enable_git is false, even with workspace + CA + provider set"
    );
    assert!(
        ctx.has_token,
        "has_token must still reflect a supplied credential provider"
    );
}

#[test]
fn mobile_linux_run_command_rejects_empty_command() {
    let err =
        super::linux_conversion::command_request_to_traits(super::MobileLinuxCommandRequestFfi {
            command: "   ".to_string(),
            args: vec![],
            cwd: None,
            env: vec![],
            stdin: None,
            timeout_ms: None,
            allow_network: false,
            mounts: vec![],
        })
        .expect_err("empty command must be rejected");
    assert!(matches!(
        err,
        super::MobileLinuxApiErrorFfi::InvalidRequest { .. }
    ));
}

fn android_workspace_config(root: &std::path::Path) -> super::AndroidMobileLinuxConfigFfi {
    let managed = root.join("runtime");
    let paths =
        harness_runtime::mobile::mobile_user_directories(managed.display().to_string()).unwrap();
    paths.prepare().unwrap();
    super::AndroidMobileLinuxConfigFfi {
        mode: super::MobileLinuxRuntimeModeFfi::MobileLinux,
        brand_id: paths.brand_id.clone(),
        linux_user: paths.linux_user.clone(),
        config_dir_name: paths.config_dir_name.clone(),
        managed_root: managed.display().to_string(),
        app_sandbox_root: root.display().to_string(),
        workspace_host_path: Some(paths.projects),
        stable_workspace_id: Some("projects".into()),
        abi: "arm64-v8a".into(),
        rootfs_version: "test".into(),
        archive_sha256: None,
    }
}

#[test]
fn android_workspace_mount_accepts_configured_and_canonical_managed_root_spellings() {
    let temp = tempfile::tempdir().unwrap();
    let configured = android_workspace_config(temp.path());
    let canonical_workspace =
        std::fs::canonicalize(configured.workspace_host_path.as_deref().unwrap()).unwrap();
    let mut canonical_host = configured.clone();
    canonical_host.workspace_host_path = Some(canonical_workspace.display().to_string());
    let mut canonical_root = canonical_host.clone();
    canonical_root.managed_root = std::fs::canonicalize(&canonical_root.managed_root)
        .unwrap()
        .display()
        .to_string();
    for config in [configured, canonical_host, canonical_root] {
        let mount = super::linux_runtime::configured_android_workspace_mount(&config)
            .expect("the actual runtime mount builder accepts trusted root spellings");
        assert_eq!(
            mount.host_path.as_path(),
            std::path::Path::new(config.workspace_host_path.as_deref().unwrap())
        );
        assert_eq!(mount.host_path.canonicalize().unwrap(), canonical_workspace);
        assert_eq!(mount.guest_path, "/home/lingxi/.lingxi-workspaces/projects");
        assert_eq!(mount.purpose, mobile_linux_api::MountPurpose::Workspace);
        assert!(!mount.read_only);
    }
}

#[cfg(unix)]
#[test]
fn android_workspace_mount_rejects_aliases_and_managed_runtime_data_before_sdk_configuration() {
    let temp = tempfile::tempdir().unwrap();
    let config = android_workspace_config(temp.path());
    let workspace = std::path::Path::new(config.workspace_host_path.as_deref().unwrap());
    let home = workspace.parent().unwrap().parent().unwrap();
    for alias in [
        home.join(&config.config_dir_name).join("projects-alias"),
        workspace.parent().unwrap().join("projects-alias"),
    ] {
        std::os::unix::fs::symlink(workspace, &alias).unwrap();
        let mut aliased = config.clone();
        aliased.workspace_host_path = Some(alias.display().to_string());
        assert!(super::linux_runtime::configured_android_workspace_mount(&aliased).is_err());
    }
    for protected in [
        std::path::Path::new(&config.managed_root).join("rootfs"),
        home.join(&config.config_dir_name),
    ] {
        std::fs::create_dir_all(&protected).unwrap();
        let mut changed = config.clone();
        changed.workspace_host_path = Some(protected.display().to_string());
        assert!(super::linux_runtime::configured_android_workspace_mount(&changed).is_err());
    }
    super::linux_runtime::configured_android_workspace_mount(&config)
        .expect("rejected aliases cannot affect the legitimate workspace");
}

/// Minimal host-side [`super::AndroidGitCredentialProvider`] impl for tests:
/// exercises the bridge onto `tool_api::GitCredentialProvider`.
struct TestCredProvider;
impl super::AndroidGitCredentialProvider for TestCredProvider {
    fn https_token(&self) -> Option<String> {
        Some("pat-token".to_string())
    }
    fn ssh_passphrase(&self) -> Option<String> {
        None
    }
}
