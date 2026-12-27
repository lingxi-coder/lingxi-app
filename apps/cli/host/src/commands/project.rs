//! `lingxi-cli project` — Manage LingXi project state.
//!
//! Byte-faithful clap surface for the `project` family plus a real (safe)
//! implementation of `project purge`. The single child `purge [path]` deletes a
//! project's locally-stored LingXi state: its session transcripts under
//! `<config-home>/projects/<encoded>/` and its entry in the global config
//! (`~/.lingxi.json` `projects` map). Two sub-stores claude also nominally
//! tracks — per-list task spools and the temp file-history — are NOT keyed by
//! project path in this port (tasks are keyed by task-list name; file history
//! lives in an ephemeral temp dir keyed by the raw cwd), so they are reported
//! but not deleted (we never delete a path we cannot confirm belongs to THIS
//! project). See the family return notice for the precise seam.
//!
//! Never starts a chat turn / touches the network — pure local FS + config I/O.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use tui::raw_screen::display_path;

use clap::{Args, Subcommand};

use crate::exit_codes::{RUNTIME_ERROR, SUCCESS};

/// `project` args. Bare `lingxi-cli project` (no child) prints help.
#[derive(Debug, Clone, Args)]
pub struct Cli {
    /// Subcommand (bare parent prints help — matches claude).
    #[command(subcommand)]
    pub command: Option<Sub>,
}

/// `project` children. Matches `claude project --help` (one child: `purge`).
#[derive(Debug, Clone, Subcommand)]
pub enum Sub {
    /// Delete all LingXi state for a project (transcripts, tasks, file
    /// history, config entry).
    Purge(PurgeArgs),
}

/// `project purge [options] [path]` — byte-faithful with `claude project
/// purge --help`.
#[derive(Debug, Clone, Args)]
pub struct PurgeArgs {
    /// Purge state for every project (mutually exclusive with [path]).
    #[arg(long = "all")]
    pub all: bool,

    /// List what would be deleted without deleting anything.
    #[arg(long = "dry-run")]
    pub dry_run: bool,

    /// Prompt for each item before deleting.
    #[arg(short = 'i', long = "interactive")]
    pub interactive: bool,

    /// Skip confirmation prompt.
    #[arg(short = 'y', long = "yes")]
    pub yes: bool,

    /// Project directory whose state to purge (defaults to the cwd).
    #[arg(value_name = "path")]
    pub path: Option<String>,
}

/// Run the `project` family. Bare parent (no child) prints help and exits 0.
pub async fn run(cli: &Cli) -> i32 {
    match &cli.command {
        None => {
            print_family_help();
            SUCCESS
        }
        Some(Sub::Purge(args)) => run_purge(args),
    }
}

/// `lingxi-cli project` help (bare parent), mirroring the claude family help.
fn print_family_help() {
    println!("Usage: lingxi-cli project [options] [command]");
    println!();
    println!("Manage LingXi project state");
    println!();
    println!("Options:");
    println!("  -h, --help              Display help for command");
    println!();
    println!("Commands:");
    println!("  help [command]          display help for command");
    println!("  purge [options] [path]  Delete all LingXi state for a project");
    println!("                          (transcripts, tasks, file history, config entry)");
}

/// What a single project's purge resolved to.
struct ProjectTargets {
    /// The global-config `projects` map key (git-root-else-cwd, posix form).
    config_key: String,
    /// `<config-home>/projects/<encoded>` transcript dir (may not exist).
    transcript_dir: PathBuf,
}

/// Implement `project purge`.
fn run_purge(args: &PurgeArgs) -> i32 {
    // `--all` is mutually exclusive with an explicit [path] (claude rejects the
    // combination). Match that guard.
    if args.all && args.path.is_some() {
        eprintln!("error: --all cannot be combined with a [path] argument");
        return RUNTIME_ERROR;
    }

    let Some(config_home) = migrations::global_config::lingxi_config_home() else {
        eprintln!("lingxi-cli project purge: cannot resolve LingXi config home (no $HOME / $LINGXI_CONFIG_DIR)");
        return RUNTIME_ERROR;
    };
    let projects_root = config_home.join("projects");
    let global_config = migrations::global_config::global_config_path();

    // Resolve the set of project keys to purge.
    let targets: Vec<ProjectTargets> = if args.all {
        match collect_all_targets(&projects_root, global_config.as_deref()) {
            Ok(t) => t,
            Err(e) => {
                eprintln!("lingxi-cli project purge: {e}");
                return RUNTIME_ERROR;
            }
        }
    } else {
        let dir = args.path.as_deref().unwrap_or(".");
        match project_target(&projects_root, Path::new(dir)) {
            Ok(target) => vec![target],
            Err(e) => {
                eprintln!("lingxi-cli project purge: {e}");
                return RUNTIME_ERROR;
            }
        }
    };

    if targets.is_empty() {
        println!("No project state found to purge.");
        return SUCCESS;
    }

    // Confirmation prompt (skipped by --yes / --dry-run). Non-interactive
    // (no tty) without --yes refuses to delete, to avoid silent destruction.
    if !args.dry_run && !args.yes {
        let scope = if args.all {
            format!("ALL {} project(s)", targets.len())
        } else {
            format!(
                "project '{}'",
                display_path(Path::new(&targets[0].config_key))
            )
        };
        if !confirm(&format!("Delete all LingXi state for {scope}?")) {
            println!("Aborted. Nothing was deleted.");
            return SUCCESS;
        }
    }

    let mut any_error = false;
    for target in &targets {
        if !purge_one(target, &projects_root, global_config.as_deref(), args) {
            any_error = true;
        }
    }

    if any_error {
        RUNTIME_ERROR
    } else {
        SUCCESS
    }
}

/// The session writer uses the absolute working directory after chdir, while
/// the config key may resolve to the enclosing repository's root.
fn project_target(projects_root: &Path, path: &Path) -> Result<ProjectTargets, String> {
    if path.as_os_str().is_empty() {
        return Err("refusing to purge an empty project path".into());
    }
    let dir = match path.canonicalize() {
        Ok(dir) if dir.is_dir() => dir,
        Ok(_) => return Err(format!("not a project directory: {}", path.display())),
        // Allow stale state to be removed after a project has been deleted.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let dir = std::path::absolute(path).map_err(|e| e.to_string())?;
            if dir
                .components()
                .any(|c| c == std::path::Component::ParentDir)
            {
                return Err(format!("cannot resolve project path: {}", path.display()));
            }
            dir
        }
        Err(e) => return Err(format!("cannot resolve {}: {e}", path.display())),
    };
    Ok(ProjectTargets {
        config_key: migrations::global_config::project_path_for_config(&dir),
        transcript_dir: projects_root
            .join(session::jsonl::project_dir_name(&dir.to_string_lossy())),
    })
}

/// Purge one project's confirmable state. Returns false on a hard I/O error.
fn purge_one(
    target: &ProjectTargets,
    projects_root: &Path,
    global_config: Option<&Path>,
    args: &PurgeArgs,
) -> bool {
    let mut ok = true;
    let config_label = display_path(Path::new(&target.config_key));
    println!("Project: {}", config_label);

    // Refuse the root itself and anything other than a direct child.
    let safe_target = target.transcript_dir.parent() == Some(projects_root);
    if !safe_target {
        eprintln!(
            "  refusing to remove transcripts at an unsafe path: {}",
            display_path(&target.transcript_dir)
        );
        return false;
    }

    // (1) Transcripts: `<config-home>/projects/<encoded>/`.
    let exists = match target.transcript_dir.try_exists() {
        Ok(exists) => exists,
        Err(e) => {
            eprintln!(
                "  cannot inspect {}: {e}",
                display_path(&target.transcript_dir)
            );
            return false;
        }
    };
    if exists {
        if args.dry_run {
            println!(
                "  would remove transcripts: {}",
                display_path(&target.transcript_dir)
            );
        } else if !args.interactive
            || confirm(&format!(
                "  remove transcripts {}?",
                display_path(&target.transcript_dir)
            ))
        {
            match std::fs::remove_dir_all(&target.transcript_dir) {
                Ok(()) => println!(
                    "  removed transcripts: {}",
                    display_path(&target.transcript_dir)
                ),
                Err(e) => {
                    eprintln!(
                        "  failed to remove transcripts {}: {e}",
                        display_path(&target.transcript_dir)
                    );
                    ok = false;
                }
            }
        }
    } else {
        println!(
            "  no transcripts found ({})",
            display_path(&target.transcript_dir)
        );
    }

    // (2) Config entry: remove `projects[<key>]` from `~/.lingxi.json`.
    match global_config {
        Some(path) => {
            if args.dry_run {
                match project_entry_present(path, &target.config_key) {
                    Ok(true) => println!(
                        "  would remove config entry: projects[\"{}\"]",
                        config_label
                    ),
                    Ok(false) => println!("  no config entry found"),
                    Err(e) => {
                        eprintln!("  cannot read config {}: {e}", path.display());
                        ok = false;
                    }
                }
            } else if !args.interactive
                || confirm(&format!(
                    "  remove config entry projects[\"{}\"]?",
                    config_label
                ))
            {
                match remove_config_entry(path, &target.config_key) {
                    Ok(true) => {
                        println!("  removed config entry: projects[\"{}\"]", config_label)
                    }
                    Ok(false) => println!("  no config entry found"),
                    Err(e) => {
                        eprintln!("  failed to update config {}: {e}", path.display());
                        ok = false;
                    }
                }
            }
        }
        None => {
            println!("  config file unavailable; skipped config entry");
        }
    }

    // (3) Tasks + (4) file history: not keyed by project path in this port.
    // We report them as not-purged rather than deleting paths we cannot
    // confirm belong to THIS project (tasks are keyed by task-list name; the
    // temp file-history dir is keyed by the raw cwd in an ephemeral tmp tree).
    println!(
        "  note: tasks and file history are not purged by this command (not keyed by project path)"
    );

    ok
}

fn project_entry_present(path: &Path, key: &str) -> Result<bool, String> {
    let map = migrations::global_config::read_map(path).map_err(|e| e.to_string())?;
    Ok(map
        .get("projects")
        .and_then(serde_json::Value::as_object)
        .is_some_and(|p| p.contains_key(key)))
}

/// The transaction returns whether a write was necessary. Do not treat an
/// unreadable config as an absent key or race a separate presence check.
fn remove_config_entry(path: &Path, key: &str) -> Result<bool, String> {
    migrations::global_config::save_map(path, |mut map| {
        if let Some(serde_json::Value::Object(projects)) = map.get_mut("projects") {
            projects.remove(key);
        }
        map
    })
    .map_err(|e| e.to_string())
}

/// Collect every project's targets for `--all`: the union of (a) every entry in
/// the global config `projects` map and (b) every directory under
/// `<config-home>/projects/`. Each is reported once, keyed by its config key.
fn collect_all_targets(
    projects_root: &Path,
    global_config: Option<&Path>,
) -> Result<Vec<ProjectTargets>, String> {
    use std::collections::{BTreeMap, HashSet};

    // config-key -> transcript-dir. BTreeMap dedups + gives stable ordering.
    let mut by_key: BTreeMap<String, PathBuf> = BTreeMap::new();

    // (a) Config `projects` map keys.
    if let Some(path) = global_config {
        match migrations::global_config::read_map(path) {
            Ok(map) => {
                if let Some(projects) = map.get("projects").and_then(serde_json::Value::as_object) {
                    for key in projects.keys() {
                        by_key.entry(key.clone()).or_insert_with(|| {
                            projects_root.join(session::jsonl::project_dir_name(key))
                        });
                    }
                }
            }
            Err(e) => return Err(format!("cannot read config {}: {e}", path.display())),
        }
    }

    // (b) Transcript dirs on disk. We cannot reverse the lossy `sanitizePath`
    // encoding back to a real path, so use the encoded dir name as the key for
    // any dir not already covered by a config entry. This still lets `--all`
    // delete orphaned transcript dirs.
    let known: HashSet<_> = by_key.values().cloned().collect();
    let read_error = |e| format!("cannot enumerate {}: {e}", projects_root.display());
    match std::fs::read_dir(projects_root) {
        Ok(entries) => {
            for entry in entries {
                let entry = entry.map_err(read_error)?;
                let path = entry.path();
                if !known.contains(&path) && entry.file_type().map_err(read_error)?.is_dir() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    by_key.entry(name).or_insert(path);
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(read_error(e)),
    }

    Ok(by_key
        .into_iter()
        .map(|(config_key, transcript_dir)| ProjectTargets {
            config_key,
            transcript_dir,
        })
        .collect())
}

/// Read a `y`/`n` confirmation from stdin. Returns false when stdin is not a
/// tty or on any read failure (fail-closed: never delete without a clear yes).
fn confirm(prompt: &str) -> bool {
    use std::io::IsTerminal as _;
    if !std::io::stdin().is_terminal() {
        eprintln!("{prompt} [refusing without a tty; pass --yes to confirm]");
        return false;
    }
    print!("{prompt} [y/N] ");
    if std::io::stdout().flush().is_err() {
        return false;
    }
    let mut line = String::new();
    if std::io::stdin().read_line(&mut line).is_err() {
        return false;
    }
    let answer = line.trim().to_ascii_lowercase();
    answer == "y" || answer == "yes"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_purge_uses_the_writers_absolute_cwd() {
        let root = Path::new("projects");
        let cwd = std::env::current_dir().unwrap().canonicalize().unwrap();
        let target = project_target(root, Path::new(".")).unwrap();
        assert_eq!(
            target.transcript_dir,
            root.join(session::jsonl::project_dir_name(&cwd.to_string_lossy()))
        );
        assert_ne!(target.transcript_dir, root.join("-"));
        assert!(project_target(root, Path::new("")).is_err());
    }

    #[test]
    fn purge_preserves_distinct_repository_and_transcript_keys() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().canonicalize().unwrap();
        let child = repo.join("child");
        std::fs::create_dir(repo.join(".git")).unwrap();
        std::fs::create_dir(&child).unwrap();
        let target = project_target(tmp.path(), &child.join("..").join("child")).unwrap();
        assert_eq!(
            target.config_key,
            migrations::global_config::project_path_for_config(&repo)
        );
        assert_eq!(
            target.transcript_dir,
            tmp.path()
                .join(session::jsonl::project_dir_name(&child.to_string_lossy()))
        );
    }

    #[test]
    fn purge_does_not_hide_read_errors() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("broken.json");
        std::fs::write(&file, "{broken").unwrap();
        assert!(collect_all_targets(&file, None).is_err());
        assert!(project_entry_present(&file, "/repo").is_err());
        assert!(remove_config_entry(&file, "/repo").is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{broken");
    }
}
