//! File operations for the standalone picker. Runs on the blocking UI thread.
use super::{filter_rows_by_pr, load_resume_snapshot, map_resume_rows, FileSystem, HostFileSystem};
use crate::init::PublishedBranchSource;
use std::{
    io,
    path::{Path, PathBuf},
    sync::Arc,
};
use tui::resume::{ResumeCatalog, ResumeRow, ResumeSelection};

pub(super) struct Catalog<'a> {
    home: &'a Path,
    cwd: PathBuf,
    from_pr: Option<String>,
    runtime: tokio::runtime::Handle,
}

impl<'a> Catalog<'a> {
    pub(super) fn new(home: &'a Path, from_pr: Option<String>) -> io::Result<Self> {
        Ok(Self {
            home,
            cwd: std::env::current_dir()?,
            from_pr,
            runtime: tokio::runtime::Handle::current(),
        })
    }
}

impl ResumeCatalog<PublishedBranchSource> for Catalog<'_> {
    fn current_branch(&self) -> String {
        self.runtime
            .block_on(orchestrator::conversation::git_branch_for_cwd(&self.cwd))
            .unwrap_or_else(|| "HEAD".into())
    }

    fn rows(&self, all_projects: bool, branch: Option<&str>) -> io::Result<Vec<ResumeRow>> {
        use session::jsonl::{loader::LoaderError, SessionDiscoveryScope, SessionMode};
        let scope = if all_projects {
            SessionDiscoveryScope::All
        } else {
            SessionDiscoveryScope::Current
        };
        let fs: Arc<dyn FileSystem> = Arc::new(HostFileSystem::new(self.cwd.clone()));
        let cwd = self.cwd.to_string_lossy();
        let loader = session::jsonl::list_recent_sessions_in_scope_with_mode(
            self.home,
            &cwd,
            scope,
            usize::MAX,
            fs,
            Some(SessionMode::Code),
        );
        let rows = match self.runtime.block_on(loader) {
            Ok(catalog) => catalog.sessions,
            Err(LoaderError::EmptyDirectory) => Vec::new(),
            Err(error) => return Err(io::Error::other(error.to_string())),
        };
        let mut rows = filter_rows_by_pr(rows, self.from_pr.as_deref());
        if let Some(branch) = branch {
            // Only read branch metadata on explicit request. Ignore sidechains.
            rows.retain(|row| {
                let Ok((source, _)) =
                    crate::init::read_pinned_cli_resume_source(self.home, &row.path)
                else {
                    return false;
                };
                let id = row.uuid.to_string();
                source
                    .lines()
                    .rev()
                    .filter(|line| line.contains("gitBranch"))
                    .filter_map(|line| {
                        lingxi_core::types::utf16_json::Utf16JsonProjection::parse(line).ok()
                    })
                    .find(|v| {
                        v.string_at("/sessionId") == Some(id.as_str())
                            && v.get_property("isSidechain").and_then(|v| v.as_bool()) != Some(true)
                            && v.string_at("/type")
                                .is_some_and(session::jsonl::is_transcript_message_type)
                    })
                    .is_some_and(|v| v.string_at("/gitBranch") == Some(branch))
            });
        }
        let mut mapped = map_resume_rows(&rows);
        if all_projects {
            for (out, row) in mapped.iter_mut().zip(rows) {
                if let Some(path) = row.workspace_path {
                    out.metadata_label.push_str(" · ");
                    out.metadata_label.push_str(&path);
                }
            }
        }
        Ok(mapped)
    }

    fn preview(
        &self,
        selection: &ResumeSelection,
        source: &PublishedBranchSource,
    ) -> io::Result<Vec<tui::RenderedMessage>> {
        let messages = load_resume_snapshot(selection.uuid, source)
            .map_err(|error| io::Error::other(error.to_string()))?;
        Ok(tui::replay::rebuild_from_jsonl(&messages))
    }

    fn rename(
        &self,
        selection: &ResumeSelection,
        source: &PublishedBranchSource,
        title: &str,
    ) -> io::Result<()> {
        use lingxi_core::host::live_sessions::LiveSessionDir;
        use session::jsonl::{DurableTranscriptWriter, JsonlWriter};
        let id = selection.uuid.to_string();
        let _lease = LiveSessionDir::at_live(self.home.join("sessions"))
            .claim_session_id(&id, std::process::id())
            .map_err(|e| io::Error::other(e.to_string()))?
            .into_shared();
        let path = source.authority.path();
        if path
            != crate::init::validate_exact_tui_resume_path(
                self.home,
                selection.uuid,
                &selection.transcript_path,
            )
            .map_err(|e| io::Error::other(e.to_string()))?
        {
            return Err(io::Error::other(
                "The selected transcript changed. Select it again.",
            ));
        }
        let cwd = crate::init::selected_resume_workspace(source)
            .map_err(|e| io::Error::other(e.to_string()))?;
        // A catalog transcript may never have been mounted locally. Create
        // the state directory under the same pinned home before taking its lock.
        use lingxi_core::host::rooted_fs::{ensure_directory_identity_pinned, root_identity};
        let root = std::fs::canonicalize(self.home)?;
        let identity = root_identity(&root).map_err(|e| io::Error::other(e.to_string()))?;
        let state = Path::new("session-state");
        ensure_directory_identity_pinned(&root, state, &identity)
            .map_err(|e| io::Error::other(e.to_string()))?;
        let relative = state.join(&id);
        let state_identity = ensure_directory_identity_pinned(&root, &relative, &identity)
            .map_err(|e| io::Error::other(e.to_string()))?;
        let durable = DurableTranscriptWriter::from_pinned(root.join(relative), state_identity);
        let fs: Arc<dyn FileSystem> = Arc::new(HostFileSystem::new(cwd.clone()));
        let writer = JsonlWriter::new(path.clone(), fs).with_durable_lock(Arc::new(durable));
        writer
            .activate_session_target_with_authority(
                lingxi_core::types::SessionId::from_uuid(selection.uuid),
                path,
                cwd,
                Some(source.authority.clone()),
            )
            .map_err(|e| io::Error::other(e.to_string()))?;
        self.runtime
            .block_on(writer.append_user_title(&id, title.into()))
            .map_err(|e| io::Error::other(e.to_string()))
    }
}
