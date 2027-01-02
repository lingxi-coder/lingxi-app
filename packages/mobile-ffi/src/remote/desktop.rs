//! Grant-specific mobile interface. Deliberately no generic method/JSON argument.
use super::{
    display_text, Arc, RemoteControlCore, RemoteFfiError, ViewerConnectionDeps,
    REMOTE_DEVICE_PLATFORM,
};
use remote_control_client::desktop::{DesktopLink, DesktopState};

/// Non-sensitive projection of one grant, including its current task.
#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq)]
pub struct BotDesktopStateFfi {
    /// Local observation cursor for this grant only.
    pub change: u64,
    /// Fresh approval code displayed by the target computer.
    pub code: Option<String>,
    /// Target's active executor name.
    pub executor: String,
    /// Sequence within this grant. Old stop buttons cannot stop the next task.
    pub seq: u64,
    /// Current connection or execution phase.
    pub phase: String,
    /// Whether other work occupies the target.
    pub occupied: bool,
    /// Whether this task requested observation only.
    pub observe_only: bool,
    /// Number of blocked operations.
    pub blocked: u64,
    /// Current start admission.
    pub can_start: bool,
    /// Current stop admission.
    pub can_stop: bool,
    /// No more starts accepted. Only a bounded stop receipt may be pending.
    pub revoked: bool,
}

impl From<DesktopState> for BotDesktopStateFfi {
    fn from(s: DesktopState) -> Self {
        Self {
            change: s.change,
            code: s.code,
            executor: s.executor,
            seq: s.seq,
            phase: s.phase.into(),
            occupied: s.occupied,
            observe_only: s.observe_only,
            blocked: s.blocked,
            can_start: s.can_start,
            can_stop: s.can_stop,
            revoked: s.revoked,
        }
    }
}

/// Permission for exactly one saved Bot and one computer, scoped to the owning account client.
#[derive(uniffi::Object)]
pub struct BotDesktopGrant {
    bot_id: String,
    host_id: String,
    link: DesktopLink,
}

#[uniffi::export(async_runtime = "tokio")]
impl BotDesktopGrant {
    /// Await a new snapshot, starting at cursor zero. No task text or remote data is returned.
    pub async fn next_state(&self, after: u64) -> BotDesktopStateFfi {
        self.link.changed(after).await.into()
    }

    /// Submit only against the same grant and state shown for confirmation.
    pub async fn start_task(
        &self,
        bot_id: String,
        host_id: String,
        change: u64,
        task: String,
        observe_only: bool,
    ) -> bool {
        self.bot_id == bot_id
            && self.host_id == host_id
            && self.link.start(change, task, observe_only).await
    }

    /// A positive result means the request was admitted. Wait for the receipt in next_state.
    pub async fn stop_task(&self, bot_id: String, host_id: String, seq: u64) -> bool {
        self.bot_id == bot_id && self.host_id == host_id && self.link.stop(seq).await
    }

    /// Withdraw the grant immediately, even if the caller has no active Tokio runtime.
    pub fn revoke(&self) {
        self.link.revoke();
    }
}

impl RemoteControlCore {
    pub(crate) async fn grant_bot_desktop(
        &self,
        bot_id: String,
        bot_name: String,
        host_id: String,
        host_name: String,
    ) -> Result<Arc<BotDesktopGrant>, RemoteFfiError> {
        let name = display_text(&bot_name, 64);
        if name.is_empty()
            || bot_id.trim().is_empty()
            || bot_id.len() > 128
            || host_id.len() != 22
            || !host_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return Err(RemoteFfiError::InvalidArgument {
                message: "invalid bot or computer".into(),
            });
        }
        // The picker can remain open across presence and account changes. Never
        // trust a caller's cached status or silently switch to a renamed host.
        let valid = self.list_hosts().await?.iter().any(|host| {
            host.host_id == host_id
                && host.name == host_name
                && host.platform == "darwin"
                && host.online
        });
        if !valid || self.core.desktops.is_cancelled() {
            return Err(RemoteFfiError::NotConnected);
        }
        let parts = &self.core.parts;
        let mut deps = ViewerConnectionDeps::new(
            &parts.uid,
            &host_id,
            parts.rtdb.clone(),
            parts.keys.clone(),
            REMOTE_DEVICE_PLATFORM,
        );
        deps.clock = parts.clock.clone();
        deps.device_name = name;
        deps.app_version = parts.app_version.clone();
        let link = DesktopLink::connect(deps, self.core.desktops.child_token());
        Ok(Arc::new(BotDesktopGrant {
            bot_id,
            host_id,
            link,
        }))
    }
}
