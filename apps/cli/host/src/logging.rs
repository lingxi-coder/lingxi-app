//! `--debug` → `tracing-subscriber` setup writing to stderr and, when debug is
//! on, to a per-run file under `<config-home>/debug/`.
//!
//! Without `--debug`, only WARN+ are shown. With `--debug`, DEBUG+ is shown
//! filtered by `RUST_LOG` if set, otherwise defaulting to `lingxi=debug,info`.
//! Output goes to stderr so it doesn't interfere with the conversation
//! transcript on stdout. The `NO_COLOR` env var suppresses ANSI escapes.

use harness_runtime::desktop::NativePolicyWarningLogger;
use std::fs::File;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tracing_subscriber::{fmt, prelude::*, EnvFilter};

/// Directory the per-run debug log lives in, and the name of the pointer file
/// `memory::retention` preserves while sweeping stale siblings.
const DEBUG_DIR: &str = "debug";
const LATEST: &str = "latest";

fn active_debug_sink() -> &'static Mutex<Option<FileSink>> {
    static ACTIVE: OnceLock<Mutex<Option<FileSink>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(None))
}

/// A `MakeWriter` over one shared file handle.
///
/// `tracing-appender` is not a dependency here and a rotating writer would be
/// more machinery than this needs: one file per run, swept by retention.
#[derive(Clone)]
struct FileSink(Arc<Mutex<File>>);

impl std::io::Write for FileSink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .map_or(Ok(buf.len()), |mut file| file.write(buf))
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.0.lock().map_or(Ok(()), |mut file| file.flush())
    }
}

impl<'a> fmt::MakeWriter<'a> for FileSink {
    type Writer = Self;
    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

/// Resolve `<config-home>/debug`, honouring the config-dir override.
fn debug_dir() -> Option<PathBuf> {
    let home = std::env::var_os(branding::CONFIG_DIR_ENV).map_or_else(
        || dirs_home().map(|h| branding::config_home(&h, None)),
        |dir| Some(PathBuf::from(dir)),
    )?;
    Some(home.join(DEBUG_DIR))
}

fn dirs_home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// Open this run's debug log and refresh the `latest` pointer.
///
/// Returns `None` on any filesystem failure: a debug log that cannot be opened
/// must never stop the session from starting.
fn open_debug_log() -> Option<FileSink> {
    open_debug_log_in(&debug_dir()?)
}

fn open_log_file(path: &Path, exclusive: bool) -> std::io::Result<FileSink> {
    let mut options = File::options();
    options.append(true).create(true).create_new(exclusive);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    Ok(FileSink(Arc::new(Mutex::new(options.open(path)?))))
}

/// The testable half: everything except resolving the directory.
///
/// The env read stays in [`debug_dir`] so tests never need `set_var`, which
/// would flake the moment the suite runs in parallel.
fn open_debug_log_in(dir: &std::path::Path) -> Option<FileSink> {
    std::fs::create_dir_all(dir).ok()?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    let path = dir.join(format!("{stamp}-{}.log", std::process::id()));
    let sink = open_log_file(&path, true).ok()?;
    // Publish a complete pointer in one rename, even with concurrent launches.
    if let Ok(mut pointer) = tempfile::NamedTempFile::new_in(dir) {
        if pointer.write_all(path.to_string_lossy().as_bytes()).is_ok() {
            let _ = pointer.persist(dir.join(LATEST));
        }
    }
    Some(sink)
}

/// Initialise the global tracing subscriber. Idempotent — subsequent calls
/// (e.g. from a second test in the same process) are silent no-ops.
pub fn init(debug: bool, suppress_terminal: bool) {
    init_with_sink(debug, suppress_terminal, "warn", &open_debug_log);
}

/// Initialize the launch-specific debug sink once and share that same file
/// handle with Native policy warning delivery. Explicit `--debug-file` keeps
/// its caller-selected path; the ordinary debug launch uses the existing
/// per-run log and `latest` pointer.
pub fn init_for_launch(argv: &super::argv::Argv, suppress_terminal: bool) {
    let debug = native_debug_enabled(argv);
    let sink = if debug {
        match argv.debug_file.as_deref() {
            Some(path) => open_debug_log_at(path),
            None => open_debug_log(),
        }
    } else {
        None
    };
    *active_debug_sink()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = sink.clone();
    // These subcommands already render the actionable diagnostic. Keep
    // duplicate parser and analytics warnings out of their output, while
    // retaining errors, other targets and explicit debug/RUST_LOG overrides.
    let directives = match argv.command.as_ref() {
        Some(crate::commands::Commands::Mcp(_)) => "warn,mcp::json_config=error",
        Some(crate::commands::Commands::Plugin(_)) => {
            "warn,configuration_admin::plugin_telemetry=error"
        }
        _ => "warn",
    };
    init_with_sink(debug, suppress_terminal, directives, &|| sink.clone());
}

/// Construct the CLI-owned source warning sink after launch logging has been
/// initialized. A missing debug launch leaves Native's `isAnt=false` gate
/// silent; no provider identity is used to infer that gate.
pub(crate) fn native_policy_warning_logger(
    argv: &super::argv::Argv,
) -> Option<Arc<dyn NativePolicyWarningLogger>> {
    let debug_enabled = native_debug_enabled(argv);
    if !debug_enabled {
        return None;
    }
    let file_sink = if argv.debug_to_stderr {
        None
    } else {
        active_debug_sink()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    };
    Some(Arc::new(CliNativePolicyWarningLogger {
        is_ant: false,
        debug_enabled,
        to_stderr: argv.debug_to_stderr,
        minimum_level: NativeWarningLevel::from_environment(),
        filter_source_units: argv
            .debug_filter()
            .map(|source| source.encode_utf16().collect()),
        file_sink,
    }))
}

fn native_debug_enabled(argv: &super::argv::Argv) -> bool {
    argv.debug_enabled()
        || ["DEBUG", "DEBUG_SDK"]
            .into_iter()
            .any(|key| lingxi_core::host::env::is_env_truthy(std::env::var(key).ok().as_deref()))
}

fn open_debug_log_at(path: &Path) -> Option<FileSink> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        std::fs::create_dir_all(parent).ok()?;
    }
    open_log_file(path, false).ok()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NativeWarningLevel {
    Verbose,
    Debug,
    Info,
    Warn,
    Error,
}

impl NativeWarningLevel {
    fn from_environment() -> Self {
        match std::env::var("CLAUDE_CODE_DEBUG_LOG_LEVEL")
            .ok()
            .map(|value| value.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("verbose") => Self::Verbose,
            Some("debug") => Self::Debug,
            Some("info") => Self::Info,
            Some("warn") => Self::Warn,
            Some("error") => Self::Error,
            _ => Self::Debug,
        }
    }

    fn allows_warning(self) -> bool {
        self != Self::Error
    }
}

struct CliNativePolicyWarningLogger {
    is_ant: bool,
    debug_enabled: bool,
    to_stderr: bool,
    minimum_level: NativeWarningLevel,
    filter_source_units: Option<Vec<u16>>,
    file_sink: Option<FileSink>,
}

impl NativePolicyWarningLogger for CliNativePolicyWarningLogger {
    fn warning_enabled(&self) -> bool {
        (self.is_ant || self.debug_enabled) && self.minimum_level.allows_warning()
    }

    fn filter_source_units(&self) -> Option<Vec<u16>> {
        self.filter_source_units.clone()
    }

    fn write_rendered_warning(&self, line_units: &[u16]) {
        let Ok(rendered) = String::from_utf16(line_units) else {
            return;
        };
        if self.to_stderr {
            let _ = std::io::stderr().write_all(rendered.as_bytes());
        } else if let Some(mut sink) = self.file_sink.clone() {
            let _ = sink.write_all(rendered.as_bytes());
        }
    }
}

/// The testable half of [`init`]: everything except resolving the sink.
///
/// ⚠️ Exists because `init` installs a PROCESS-GLOBAL subscriber exactly once,
/// so a test cannot call it twice and observe anything. An audit unwired the
/// file sink in BOTH branches of `init` — i.e. `--debug` wrote nothing, the
/// exact defect this module exists to fix — and every test stayed green,
/// because they all called `open_debug_log_in` directly and never reached here.
fn init_with_sink(
    debug: bool,
    suppress_terminal: bool,
    directives: &str,
    resolve_sink: &dyn Fn() -> Option<FileSink>,
) {
    // The `debug` gate lives HERE and only here. Splitting it between caller
    // and callee is what let the first version of the wiring test catch a
    // resolver being consulted with `--debug` off.
    let file_layer_for = |resolve: &dyn Fn() -> Option<FileSink>| {
        if debug {
            resolve()
        } else {
            None
        }
    };
    // The fullscreen TUI reconciler owns the terminal, so routing tracing to
    // stderr corrupts the rendered frame (stray WARN lines drawn over the input
    // box / borders). When the interactive TUI is about to mount, install an
    // inert "off" subscriber: log macros stay cheap no-ops and nothing reaches
    // the screen. Use `--no-tui` or `--print` to see logs on stderr.
    // 🚨 The TUI owns the terminal, so stderr logging corrupts the frame. That
    // is exactly the session where a user most needs a log they can read
    // afterwards, so the FILE sink still runs here — previously this branch
    // discarded everything and left nothing to diagnose with.
    if suppress_terminal {
        let file_layer = file_layer_for(resolve_sink).map(|sink| {
            fmt::layer()
                .with_writer(sink)
                .with_ansi(false)
                .with_target(true)
        });
        let filter = if debug {
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("lingxi=debug,info"))
        } else {
            EnvFilter::new("off")
        };
        let _ = tracing_subscriber::registry()
            .with(filter)
            .with(file_layer)
            .try_init();
        return;
    }
    let default_filter = if debug {
        "lingxi=debug,info"
    } else {
        directives
    };
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default_filter));

    // `try_init` returns Err if the global subscriber is already set; we
    // swallow that because tests may call `init` multiple times.
    // The file sink is additive: stderr keeps its existing behaviour, and
    // `--debug` additionally leaves a log behind for the `debug` skill and for
    // after-the-fact diagnosis.
    let file_layer = file_layer_for(resolve_sink).map(|sink| {
        fmt::layer()
            .with_writer(sink)
            .with_ansi(false)
            .with_target(true)
    });
    let _ = tracing_subscriber::registry()
        .with(filter)
        .with(
            fmt::layer()
                .with_writer(std::io::stderr)
                .with_ansi(supports_color()),
        )
        .with(file_layer)
        .try_init();
}

fn supports_color() -> bool {
    if std::env::var_os("NO_COLOR").is_some() {
        return false;
    }
    std::io::stderr().is_terminal()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_policy_warning_sink_keeps_filter_source_and_applies_debug_level_gates() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.log");
        let file = File::options()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        let sink = FileSink(Arc::new(Mutex::new(file)));
        let filter_source_units = "policyHelper".encode_utf16().collect::<Vec<_>>();
        let logger = CliNativePolicyWarningLogger {
            is_ant: false,
            debug_enabled: true,
            to_stderr: false,
            minimum_level: NativeWarningLevel::Warn,
            filter_source_units: Some(filter_source_units.clone()),
            file_sink: Some(sink.clone()),
        };
        assert!(logger.warning_enabled());
        assert_eq!(logger.filter_source_units(), Some(filter_source_units));

        let line = "2026-10-13T12:34:56.789Z [WARN] policyHelper: warning one\n";
        logger.write_rendered_warning(&line.encode_utf16().collect::<Vec<_>>());
        let mut flushed_sink = sink.clone();
        flushed_sink.flush().unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), line);

        let disabled = CliNativePolicyWarningLogger {
            debug_enabled: false,
            file_sink: logger.file_sink.clone(),
            ..logger
        };
        assert!(!disabled.warning_enabled());
    }

    #[test]
    fn native_policy_warning_sink_encodes_only_already_escaped_utf16_at_output() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.log");
        let file = File::options()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        let logger = CliNativePolicyWarningLogger {
            is_ant: false,
            debug_enabled: true,
            to_stderr: false,
            minimum_level: NativeWarningLevel::Warn,
            filter_source_units: None,
            file_sink: Some(FileSink(Arc::new(Mutex::new(file)))),
        };
        let line = "2026-10-13T12:34:56.789Z [WARN] \"first\\n\\ud800 paired 😀\"\n";
        logger.write_rendered_warning(&line.encode_utf16().collect::<Vec<_>>());
        assert_eq!(std::fs::read_to_string(path).unwrap(), line);
    }

    #[test]
    fn init_with_debug_does_not_panic() {
        init(true, false);
    }

    #[cfg(unix)]
    #[test]
    fn new_logs_are_private_and_explicit_logs_append() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let explicit = dir.path().join("custom.log");
        open_debug_log_at(&explicit)
            .unwrap()
            .write_all(b"one")
            .unwrap();
        open_debug_log_at(&explicit)
            .unwrap()
            .write_all(b"two")
            .unwrap();
        assert_eq!(std::fs::read(&explicit).unwrap(), b"onetwo");
        open_debug_log_in(dir.path()).unwrap();
        let generated = std::fs::read_to_string(dir.path().join(LATEST)).unwrap();
        for path in [explicit, PathBuf::from(generated)] {
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o077,
                0
            );
            assert!(open_log_file(&path, true).is_err());
        }
    }

    #[test]
    fn init_twice_does_not_panic() {
        init(false, false);
        init(true, false);
    }

    #[test]
    fn init_suppressed_does_not_panic() {
        init(false, true);
    }

    /// 🚨 The point of the file sink. `memory::retention` already sweeps
    /// `<config-home>/debug/` and preserves `latest` — it has done so while
    /// NOTHING ever wrote there. This asserts a run actually leaves a log.
    #[test]
    fn a_debug_run_leaves_a_log_and_a_latest_pointer() {
        let dir = std::env::temp_dir().join(format!("lingxi-debuglog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sink = open_debug_log_in(&dir).expect("the log must open");

        {
            use std::io::Write as _;
            let mut sink = sink.clone();
            sink.write_all(b"hello from the run\n").unwrap();
            sink.flush().unwrap();
        }

        let latest = dir.join(LATEST);
        assert!(latest.is_file(), "`latest` is what retention preserves");
        let pointed = std::fs::read_to_string(&latest).unwrap();
        let body = std::fs::read_to_string(pointed.trim()).expect("latest must name a real file");
        assert!(body.contains("hello from the run"), "got {body:?}");

        let logs: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name() != LATEST)
            .collect();
        assert_eq!(logs.len(), 1, "one log per run");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 🚨 The wiring test the audit found missing. Every other test here calls
    /// `open_debug_log_in` directly, so unwiring the sink inside `init` — which
    /// is the ONLY caller in production (`apps/cli/src/lib.rs`) — left them all
    /// green while `--debug` wrote nothing at all.
    ///
    /// Asserts the sink is CONSULTED, in both branches, exactly when `debug` is
    /// on. It cannot assert the subscriber itself: that is process-global and
    /// installed once, which is why the sink is injected here.
    #[test]
    fn init_consults_the_file_sink_exactly_when_debug_is_on() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        for suppress_terminal in [false, true] {
            let calls = AtomicUsize::new(0);
            let probe = || -> Option<FileSink> {
                calls.fetch_add(1, Ordering::SeqCst);
                None
            };
            init_with_sink(true, suppress_terminal, "warn", &probe);
            assert_eq!(
                calls.load(Ordering::SeqCst),
                1,
                "`--debug` must reach the file sink (suppress_terminal={suppress_terminal}) — \
                 the TUI branch especially, since it is where stderr is discarded"
            );

            let quiet = AtomicUsize::new(0);
            let never = || -> Option<FileSink> {
                quiet.fetch_add(1, Ordering::SeqCst);
                None
            };
            init_with_sink(false, suppress_terminal, "warn", &never);
            assert_eq!(
                quiet.load(Ordering::SeqCst),
                0,
                "without `--debug` nothing may be written"
            );
        }
    }

    /// An unwritable directory must not stop the session: the log is a
    /// diagnostic, never a prerequisite.
    #[test]
    fn an_unopenable_debug_log_is_survivable() {
        let blocked = std::env::temp_dir()
            .join(format!("lingxi-blocked-{}", std::process::id()))
            .join("not-a-dir");
        let _ = std::fs::remove_dir_all(blocked.parent().unwrap());
        std::fs::create_dir_all(blocked.parent().unwrap()).unwrap();
        std::fs::write(&blocked, b"I am a file").unwrap();
        assert!(
            open_debug_log_in(&blocked).is_none(),
            "a file where the directory should be must yield None, not panic"
        );
        let _ = std::fs::remove_dir_all(blocked.parent().unwrap());
    }
}
