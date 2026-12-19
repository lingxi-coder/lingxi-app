//! An explicit file outside the managed catalog is read-only. UUIDs, picks,
//! titles and managed files always use the ordinary fixed-mode admission path.
use crate::argv::Argv;
use std::path::Path;
use uuid::Uuid;

pub(crate) async fn import_selected_cli_file(
    argv: &Argv,
    home: &Path,
    cwd: &Path,
) -> Result<Option<session::branch::PublishedBranch>, String> {
    let Some(arg) = argv.resume.as_deref().map(str::trim) else {
        return Ok(None);
    };
    let file = Path::new(arg);
    if argv.continue_session
        || file.extension().and_then(|s| s.to_str()) != Some("jsonl")
        || !file.is_file()
    {
        return Ok(None);
    }
    let path =
        super::absolute_resolved_tui_resume_path(file.to_path_buf()).map_err(|e| e.to_string())?;
    let root = std::fs::canonicalize(home).map_err(|e| format!("resume home: {e}"))?;
    if path.starts_with(home) || path.starts_with(&root) {
        return Ok(None);
    }
    let source = path
        .file_stem()
        .and_then(|s| s.to_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or("resume transcript has invalid filename")?;
    let external = path
        .ancestors()
        .nth(3)
        .ok_or("missing CLI transcript catalog")?;
    let cwd = cwd
        .to_str()
        .ok_or("cannot import into a non-UTF-8 workspace")?;
    if path != session::jsonl::session_path(external, cwd, &source.to_string())
        || std::fs::canonicalize(external)
            .map_err(|e| e.to_string())?
            .starts_with(&root)
    {
        return Err("select an external CLI transcript for the current project".into());
    }
    if argv.no_session_persistence || argv.rewind_files.is_some() {
        return Err(
            "external CLI history needs a persistent session and cannot restore files".into(),
        );
    }
    let target = if argv.fork_session {
        let id = argv
            .session_id
            .as_deref()
            .map(Uuid::parse_str)
            .transpose()
            .map_err(|e| e.to_string())?
            .unwrap_or_else(Uuid::new_v4);
        if id == source {
            return Err("A branch must use a different session ID from its source".into());
        }
        if argv.resume_session_at.is_some() {
            return Err("import the CLI session before creating a truncated fork".into());
        }
        id
    } else {
        source
    };
    // Use the same pinned, single-link read as managed resume. Never grant a
    // writer claim on the other client's profile or follow a substituted file.
    let (content, identity) =
        super::read_pinned_cli_resume_source(external, &path).map_err(|e| e.to_string())?;
    let loaded = session::jsonl::route_lines(&content);
    let (messages, _) = session::jsonl::build_conversation_chain(&loaded, &source.to_string());
    orchestrator::native_computer::validate_independent_branch(source, &content, &messages, None)?;
    if argv.resume_session_at.is_some() {
        harness_runtime::headless::resume_truncation::apply_truncating_resume(
            messages,
            argv.resume_session_at.as_deref(),
            argv.resume_drops_turn.as_deref(),
        )?;
    }
    let live = lingxi_core::host::live_sessions::LiveSessionDir::at_live(root.join("sessions"));
    let _target_lease = live
        .claim_session_id(&target.to_string(), std::process::id())
        .map_err(|e| format!("claim imported session: {e}"))?
        .into_shared();
    match super::resolve_unique_cli_resume_path(&root, target) {
        Ok(_) => {
            return Err(format!(
                "Session ID {target} is already in use. Resume it by ID or use --fork-session."
            ))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    let (current, current_identity) =
        super::read_pinned_cli_resume_source(external, &path).map_err(|e| e.to_string())?;
    if current_identity != identity || current != content {
        return Err("CLI transcript changed while importing; select it again".into());
    }
    session::branch::import_cli_session(&root, cwd, source, target, &content)
        .await
        .map(Some)
        .map_err(|e| format!("cannot import CLI session: {e}"))
}
