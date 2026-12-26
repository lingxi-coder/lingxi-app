//! Local interactive terminals. This mode never initializes the model engine.
use anyhow::{bail, Context, Result};
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
use platform_pty::spawn_pty_process;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use platform_pty::spawn_session_pty_process as spawn_pty_process;
use platform_pty::{ProcessHandle, TerminalSize};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::mpsc,
};

const MAX_REQUEST: usize = 512 * 1024;
const MAX_TERMINALS: usize = 32;
// Matches the Electron manager's bound on unacknowledged commands.
const MAX_PENDING: usize = 128;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    request_id: String,
    kind: String,
    terminal_id: String,
    cwd: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    data: Option<String>,
}

#[derive(Default)]
struct Utf8Stream(Vec<u8>);
impl Utf8Stream {
    fn push(&mut self, bytes: &[u8], end: bool) -> String {
        self.0.extend_from_slice(bytes);
        let mut output = String::with_capacity(self.0.len());
        let mut remaining = self.0.as_slice();
        while !remaining.is_empty() {
            match std::str::from_utf8(remaining) {
                Ok(text) => {
                    output.push_str(text);
                    remaining = &[];
                }
                Err(error) => {
                    let (valid, tail) = remaining.split_at(error.valid_up_to());
                    output.push_str(std::str::from_utf8(valid).unwrap_or_default());
                    remaining = tail;
                    if let Some(length) = error.error_len() {
                        output.push('\u{fffd}');
                        remaining = &tail[length..];
                    } else {
                        if end {
                            output.push('\u{fffd}');
                            remaining = &[];
                        }
                        break;
                    }
                }
            }
        }
        // Only a split code point can survive a chunk. Compact once, even
        // when the whole block consisted of malformed bytes.
        let consumed = self.0.len() - remaining.len();
        self.0.drain(..consumed);
        output
    }
}

fn shell() -> (String, Vec<String>) {
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| Path::new(s).is_absolute() && Path::new(s).is_file())
            .unwrap_or_else(|| "/bin/sh".into());
        (shell, vec!["-l".into(), "-i".into()])
    }
    #[cfg(windows)]
    {
        let paths = std::env::var_os("PATH").unwrap_or_default();
        for name in ["pwsh.exe", "powershell.exe"] {
            if let Some(path) = std::env::split_paths(&paths)
                .map(|p| p.join(name))
                .find(|p| p.is_file())
            {
                return (path.to_string_lossy().into_owned(), vec!["-NoLogo".into()]);
            }
        }
        (
            std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into()),
            vec![],
        )
    }
}

fn shell_environment() -> HashMap<String, String> {
    // Deliberate allowlist: model credentials and app transport secrets never
    // cross this boundary. Login shell startup files still behave normally.
    let mut env: HashMap<String, String> = std::env::vars()
        .filter(|(key, _)| {
            matches!(
                key.to_ascii_uppercase().as_str(),
                "HOME"
                    | "USER"
                    | "LOGNAME"
                    | "SHELL"
                    | "PATH"
                    | "TMPDIR"
                    | "TMP"
                    | "TEMP"
                    | "LANG"
                    | "LANGUAGE"
                    | "TZ"
                    | "SSH_AUTH_SOCK"
                    | "SYSTEMROOT"
                    | "WINDIR"
                    | "COMSPEC"
                    | "PATHEXT"
                    | "USERPROFILE"
                    | "APPDATA"
                    | "LOCALAPPDATA"
                    | "HOMEDRIVE"
                    | "HOMEPATH"
                    | "LC_ALL"
                    | "LC_CTYPE"
                    | "LC_COLLATE"
                    | "LC_MESSAGES"
                    | "LC_MONETARY"
                    | "LC_NUMERIC"
                    | "LC_TIME"
            )
        })
        .collect();
    env.insert("TERM".into(), "xterm-256color".into());
    env.insert("COLORTERM".into(), "truecolor".into());
    env
}

// EOF must not wait on external process-table or signal commands. Keep the
// native session sweep off the async driver and join it before closing output.
#[cfg(any(target_os = "macos", target_os = "linux"))]
async fn terminate_tree(handle: Arc<ProcessHandle>) -> Result<()> {
    tokio::task::spawn_blocking(move || handle.terminate_session())
        .await
        .context("terminal cleanup worker failed")?
        .context("could not terminate terminal session")
}

// Interactive jobs can have a different process group from their login shell.
// Find all members by POSIX session ID even after the login shell exits, then
// terminate the PTY group. Windows' PTY backend already owns a kill-on-close Job Object.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
async fn terminate_tree(handle: Arc<ProcessHandle>) -> Result<()> {
    #[cfg(unix)]
    // `process_group_id()` is the spawn-time child pid, and the sweep has to keep
    // working after the shell exits so reparented `nohup` jobs still die. Refuse
    // the two session ids that are never ours, so a recycled pid can at worst
    // reach a stranger's job — never this broker's own process tree or init.
    if let Some(session_id) = handle.process_group_id() {
        let own_session = platform_pty::process_group::process_session_id(std::process::id())
            .ok()
            .flatten();
        // Once the child is reaped its pid is free for reuse, and both sweeps
        // call this on already-exited handles. If the recorded pid is STILL a
        // live process at that point it cannot be ours — it is a recycled pid,
        // and sweeping its session would `kill -KILL` every member of a
        // stranger's login session (another shell, a tmux server, an IDE
        // terminal). A leader that is genuinely gone is the orphan case the
        // sweep exists for, so that one still proceeds.
        let recycled_pid = handle.has_exited()
            && platform_pty::process_group::process_session_id(session_id)
                .ok()
                .flatten()
                .is_some();
        if session_id <= 1 || Some(session_id) == own_session || recycled_pid {
            handle.terminate();
            return Ok(());
        }
        if let Ok(output) = tokio::process::Command::new("/bin/ps")
            .args(["-axo", "pid="])
            .output()
            .await
        {
            let members: Vec<u32> = String::from_utf8_lossy(&output.stdout)
                .split_whitespace()
                .filter_map(|pid| pid.parse().ok())
                .filter(|&pid| {
                    platform_pty::process_group::process_session_id(pid)
                        .ok()
                        .flatten()
                        == Some(session_id)
                })
                .collect();
            if !members.is_empty() {
                let _ = tokio::process::Command::new("/bin/kill")
                    .arg("-KILL")
                    .args(members.iter().map(u32::to_string))
                    .output()
                    .await;
            }
        }
    }
    handle.terminate();
    Ok(())
}

struct ShellLaunch {
    program: String,
    args: Vec<String>,
    env: HashMap<String, String>,
}

fn login_shell(_cwd: &Path) -> ShellLaunch {
    let (program, args) = shell();
    ShellLaunch {
        program,
        args,
        env: shell_environment(),
    }
}

// Keep the old producer attached to its terminal until retirement. A late
// output or exit frame must never be attributed to a replacement with the same ID.
struct Terminal {
    handle: Arc<ProcessHandle>,
    output: tokio::task::JoinHandle<()>,
}

impl Drop for Terminal {
    fn drop(&mut self) {
        self.output.abort();
    }
}

async fn retire(terminals: &mut HashMap<String, Terminal>, id: &str) -> Result<()> {
    let terminal = terminals.get_mut(id).context("unknown terminal")?;
    // Keep ownership in the map across awaits. If shutdown wins the select
    // during close, the broker's final sweep can still join or retry cleanup.
    terminate_tree(terminal.handle.clone()).await?;
    // Give the pump a chance to deliver the last bytes and exit. A detached
    // descendant holding a slave fd must not prevent terminal ID reuse.
    if tokio::time::timeout(Duration::from_secs(1), &mut terminal.output)
        .await
        .is_err()
    {
        terminal.output.abort();
        let _ = (&mut terminal.output).await;
    }
    terminals.remove(id);
    Ok(())
}

async fn dispatch(
    request: &Request,
    terminals: &mut HashMap<String, Terminal>,
    events: &mpsc::Sender<Value>,
    launch: fn(&Path) -> ShellLaunch,
) -> Result<()> {
    if request.request_id.is_empty()
        || request.request_id.len() > 128
        || request.terminal_id.is_empty()
        || request.terminal_id.len() > 128
    {
        bail!("invalid request or terminal identifier");
    }
    match request.kind.as_str() {
        "create" => {
            // Reap evicted sessions as well as explicitly closed sessions.
            // A reparented job can outlive its shell and its process group.
            let exited: Vec<String> = terminals
                .iter()
                .filter(|(_, terminal)| terminal.handle.has_exited())
                .map(|(id, _)| id.clone())
                .collect();
            for id in exited {
                retire(terminals, &id).await?;
            }
            if terminals.contains_key(&request.terminal_id) {
                bail!("terminal already exists");
            }
            if terminals.len() >= MAX_TERMINALS {
                bail!("terminal limit reached");
            }
            let cwd = Path::new(request.cwd.as_deref().context("missing cwd")?);
            if !cwd.is_absolute() || !cwd.is_dir() {
                bail!("cwd must be an existing absolute directory");
            }
            let ShellLaunch { program, args, env } = launch(cwd);
            let process =
                spawn_pty_process(&program, &args, cwd, &env, &None, dimensions(request)?, &[])
                    .await?;
            let handle = Arc::new(process.session);
            let terminal_id = request.terminal_id.clone();
            let events = events.clone();
            let owner = handle.clone();
            let output = tokio::spawn(async move {
                let mut output = process.stdout_rx;
                let mut utf8 = Utf8Stream::default();
                while let Some(bytes) = output.recv().await {
                    let data = utf8.push(&bytes, false);
                    if !data.is_empty()
                        && events
                            .send(json!({"kind":"output","terminalId":terminal_id,"data":data}))
                            .await
                            .is_err()
                    {
                        // Writer loss wakes the broker. Only its session-wide
                        // teardown owns termination, including background jobs.
                        return;
                    }
                }
                let data = utf8.push(&[], true);
                if !data.is_empty() {
                    let _ = events
                        .send(json!({"kind":"output","terminalId":terminal_id,"data":data}))
                        .await;
                }
                let code = handle.wait().await;
                let _ = events
                    .send(json!({"kind":"exit","terminalId":terminal_id,"exitCode":code}))
                    .await;
            });
            terminals.insert(
                request.terminal_id.clone(),
                Terminal {
                    handle: owner,
                    output,
                },
            );
        }
        "input" => {
            let handle = &terminals
                .get(&request.terminal_id)
                .context("unknown terminal")?
                .handle;
            if handle.has_exited() {
                bail!("terminal has exited");
            }
            let data = request.data.as_deref().context("missing input")?;
            if data.len() > 64 * 1024 {
                bail!("terminal input exceeds size limit");
            }
            tokio::time::timeout(
                Duration::from_secs(5),
                handle.write(data.as_bytes().to_vec()),
            )
            .await
            .context("terminal input timed out")??;
        }
        "resize" => terminals
            .get(&request.terminal_id)
            .context("unknown terminal")?
            .handle
            .resize(dimensions(request)?)?,
        "close" => retire(terminals, &request.terminal_id).await?,
        _ => bail!("unknown terminal request"),
    }
    Ok(())
}

fn dimensions(request: &Request) -> Result<TerminalSize> {
    let cols = request.cols.context("missing cols")?;
    let rows = request.rows.context("missing rows")?;
    if cols == 0 || rows == 0 || cols > 1000 || rows > 1000 {
        bail!("terminal dimensions out of range");
    }
    Ok(TerminalSize { rows, cols })
}

/// Run the isolated newline-delimited terminal protocol on standard I/O.
pub async fn run() -> Result<()> {
    // Tokio's stdin uses a non-cancellable blocking task, which keeps runtime
    // shutdown waiting for EOF after SIGTERM. A detached standard thread can
    // remain blocked in the OS read without holding the runtime alive.
    let (input_tx, mut input_rx) = mpsc::channel::<Vec<u8>>(8);
    std::thread::Builder::new()
        .name("desktop-terminal-stdin".into())
        .spawn(move || {
            let mut input = std::io::stdin().lock();
            let mut buffer = [0_u8; 8192];
            loop {
                match std::io::Read::read(&mut input, &mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => {
                        if input_tx.blocking_send(buffer[..count].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        })?;
    let (input, mut input_writer) = tokio::io::duplex(8192);
    let pump = tokio::spawn(async move {
        while let Some(bytes) = input_rx.recv().await {
            if input_writer.write_all(&bytes).await.is_err() {
                break;
            }
        }
    });
    // Keep a blocked stdout pipe off Tokio's non-cancellable blocking pool
    // too: shutdown must still finish if the parent stops consuming output.
    let (output_tx, mut output_rx) = mpsc::channel::<Vec<u8>>(8);
    let (output_done_tx, output_done) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("desktop-terminal-stdout".into())
        .spawn(move || {
            let mut output = std::io::stdout().lock();
            while let Some(bytes) = output_rx.blocking_recv() {
                if std::io::Write::write_all(&mut output, &bytes).is_err() {
                    break;
                }
            }
            let _ = std::io::Write::flush(&mut output);
            let _ = output_done_tx.send(());
        })?;
    let (mut output_reader, output) = tokio::io::duplex(8192);
    let mut output_pump = tokio::spawn(async move {
        let mut buffer = [0_u8; 8192];
        loop {
            match output_reader.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    if output_tx.send(buffer[..count].to_vec()).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
    let result = serve(input, output, login_shell).await;
    pump.abort();
    if tokio::time::timeout(Duration::from_secs(1), &mut output_pump)
        .await
        .is_err()
    {
        output_pump.abort();
    }
    let _ = tokio::time::timeout(Duration::from_secs(1), output_done).await;
    result
}

async fn serve<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    input: R,
    mut output: W,
    launch: fn(&Path) -> ShellLaunch,
) -> Result<()> {
    let (events, mut receiver) = mpsc::channel::<Value>(32);
    let writer = async move {
        while let Some(event) = receiver.recv().await {
            let mut line = serde_json::to_vec(&event)?;
            line.push(b'\n');
            output.write_all(&line).await?;
            output.flush().await?;
        }
        Ok::<_, anyhow::Error>(())
    };
    tokio::pin!(writer);
    let mut terminals = HashMap::new();
    // Electron can deliberately pause output. Keep reading independently of
    // response delivery so a full event channel cannot hide stdin EOF.
    let (requests, mut pending) = mpsc::channel::<Request>(MAX_PENDING);
    let read = async move {
        let mut reader = BufReader::new(input);
        loop {
            let mut line = Vec::new();
            let count = (&mut reader)
                .take((MAX_REQUEST + 1) as u64)
                .read_until(b'\n', &mut line)
                .await?;
            if count == 0 {
                return Ok::<_, anyhow::Error>(());
            }
            if count > MAX_REQUEST {
                bail!("terminal request exceeds size limit");
            }
            let request: Request =
                serde_json::from_slice(&line).context("invalid terminal request")?;
            // Yield to the dispatcher on a burst instead of failing a live
            // broker only because all frames arrived in one scheduler turn.
            // Bound a fully saturated producer so even a peer exceeding the
            // Electron command window cannot indefinitely hide EOF.
            tokio::time::timeout(Duration::from_secs(1), requests.send(request))
                .await
                .context("terminal request queue stalled")?
                .context("terminal dispatcher disconnected")?;
        }
    };
    let mut output_closed = false;
    let mut signalled = false;
    let result: Result<()> = {
        let commands = async {
            while let Some(request) = pending.recv().await {
                let error = dispatch(&request, &mut terminals, &events, launch)
                    .await
                    .err()
                    .map(|e| e.to_string());
                let response = json!({
                    "kind":"response", "requestId":request.request_id,
                    "terminalId":request.terminal_id, "error":error,
                });
                events
                    .send(response)
                    .await
                    .context("terminal output disconnected")?;
            }
            Ok::<_, anyhow::Error>(())
        };
        tokio::pin!(commands);
        let operation = async {
            tokio::select! {
                result = read => result?,
                result = &mut commands => return result,
            }
            // Only EOF starts this deadline. Live output pauses remain unbounded.
            tokio::time::timeout(Duration::from_secs(1), &mut commands)
                .await
                .context("terminal commands stalled after EOF")?
        };
        tokio::select! {
            result = operation => result,
            result = &mut writer => {
                output_closed = true;
                result.context("terminal output disconnected")
            },
            () = shutdown_signal() => {
                signalled = true;
                Ok(())
            },
        }
    };
    let mut cleanup = tokio::task::JoinSet::new();
    for terminal in terminals.values() {
        cleanup.spawn(terminate_tree(terminal.handle.clone()));
    }
    // Join every terminal even when an earlier sweep failed.
    let mut result = result;
    while let Some(completed) = cleanup.join_next().await {
        let closed = completed
            .context("terminal cleanup task failed")
            .and_then(|r| r);
        result = result.and(closed);
    }
    drop(events);
    // A parent that stopped reading must not prevent child process cleanup.
    if !output_closed {
        match tokio::time::timeout(Duration::from_secs(2), &mut writer).await {
            Ok(delivery) => result = result.and(delivery.context("terminal output disconnected")),
            // SIGTERM can be the parent's deliberate fallback when it can no
            // longer read. EOF, in contrast, owes the caller a complete drain.
            Err(_) if !signalled && result.is_ok() => bail!("terminal output stalled after EOF"),
            Err(_) => {}
        }
    }
    result
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! { _ = signal.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn decoder_keeps_split_chinese_and_replaces_invalid_bytes() {
        let mut decoder = Utf8Stream::default();
        let mut output = String::new();
        for byte in "中文🌸".as_bytes() {
            output.push_str(&decoder.push(&[*byte], false));
        }
        assert_eq!(output, "中文🌸");
        assert_eq!(decoder.push(&[0xff, 0xe4], false), "�");
        assert_eq!(decoder.push(&[], true), "�");
    }

    #[test]
    fn decoder_matches_lossy_decode_for_mixed_invalid_chunks() {
        let mut bytes = vec![0xff; 65_536];
        bytes.extend_from_slice("中文🌸".as_bytes());
        bytes.extend_from_slice(&[0xe4, 0x80, b'a', 0xff, 0xf0, 0x90]);
        for chunk_size in [1, 3, 4095, bytes.len()] {
            let mut decoder = Utf8Stream::default();
            let mut text = String::new();
            for chunk in bytes.chunks(chunk_size) {
                text.push_str(&decoder.push(chunk, false));
                assert!(decoder.0.len() <= 3);
            }
            text.push_str(&decoder.push(&[], true));
            assert_eq!(text, String::from_utf8_lossy(&bytes));
            assert!(decoder.0.is_empty());
        }
    }

    #[test]
    fn credentials_are_not_inherited() {
        let launch = login_shell(Path::new("."));
        #[cfg(unix)]
        assert_eq!(launch.args, ["-l", "-i"]);
        let env = launch.env;
        assert!(!env
            .keys()
            .any(|key| key.contains("API_KEY") || key.contains("TOKEN") || key.contains("SECRET")));
        assert_eq!(env.get("TERM").map(String::as_str), Some("xterm-256color"));
    }

    // These tests send POSIX shell commands. A login shell can run arbitrary
    // user startup hooks before reading the first byte from the real PTY.
    // Keep the launch local to each request so concurrent tests share no
    // process-wide environment or home directory.
    #[cfg(unix)]
    fn fixture_shell(cwd: &Path) -> ShellLaunch {
        ShellLaunch {
            program: "/bin/sh".into(),
            args: vec!["-i".into()],
            env: HashMap::from([
                ("HOME".into(), cwd.to_string_lossy().into_owned()),
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("SHELL".into(), "/bin/sh".into()),
                ("TERM".into(), "xterm-256color".into()),
            ]),
        }
    }

    fn request(kind: &str, id: &str, cwd: &Path, data: Option<&str>) -> Request {
        Request {
            request_id: uuid::Uuid::new_v4().to_string(),
            kind: kind.into(),
            terminal_id: id.into(),
            cwd: Some(cwd.to_string_lossy().into()),
            cols: Some(90),
            rows: Some(31),
            data: data.map(Into::into),
        }
    }

    #[cfg(unix)]
    async fn wait_for_output(
        output: &mut mpsc::Receiver<Value>,
        id: &str,
        markers: &[&str],
        limit: Duration,
    ) {
        // A PTY can split the prompt or a command's output across reads.
        let mut text = String::new();
        tokio::time::timeout(limit, async {
            while let Some(event) = output.recv().await {
                if event["terminalId"] != id {
                    continue;
                }
                assert_ne!(
                    event["kind"], "exit",
                    "terminal exited before {markers:?}: {text:?}"
                );
                text.push_str(event["data"].as_str().unwrap_or_default());
                if markers.iter().all(|marker| text.contains(marker)) {
                    return;
                }
            }
            panic!("terminal output closed before {markers:?}: {text:?}");
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {markers:?}: {text:?}"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_shell_unicode_resize_interrupt_isolation_and_close() {
        let directory = tempfile::tempdir().unwrap();
        let (events, mut output) = mpsc::channel(32);
        let mut terminals = HashMap::new();
        dispatch(
            &request("create", "one", directory.path(), None),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
        dispatch(
            &request("create", "two", directory.path(), None),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
        dispatch(
            &request("resize", "one", directory.path(), None),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
        dispatch(
            &request(
                "input",
                "one",
                directory.path(),
                Some("PS1='TEST_READY> '; printf '\\344\\270\\255\\346\\226\\207'; stty size; sh -c 'printf \"__%s__\" READY; exec sleep 30'\n"),
            ),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
        wait_for_output(
            &mut output,
            "one",
            &["中文", "31 90", "__READY__"],
            Duration::from_secs(10),
        )
        .await;
        dispatch(
            &request("input", "one", directory.path(), Some("\u{3}")),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
        // The terminal line discipline flushes queued input on SIGINT. Wait
        // for the shell prompt before sending the next user command.
        wait_for_output(&mut output, "one", &["TEST_READY>"], Duration::from_secs(5)).await;
        dispatch(
            &request(
                "input",
                "one",
                directory.path(),
                Some("printf 'INTERRUPTED_OK\\n'\n"),
            ),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
        wait_for_output(
            &mut output,
            "one",
            &["INTERRUPTED_OK\r\n"],
            Duration::from_secs(5),
        )
        .await;
        let first = terminals["one"].handle.clone();
        dispatch(
            &request("close", "one", directory.path(), None),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), first.wait())
            .await
            .unwrap();
        assert!(!terminals["two"].handle.has_exited());
        dispatch(
            &request("close", "two", directory.path(), None),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn oversize_and_malformed_frames_terminate_protocol() {
        let (input, mut client) = tokio::io::duplex(MAX_REQUEST + 2);
        let task = tokio::spawn(serve(input, tokio::io::sink(), login_shell));
        client
            .write_all(&vec![b'x'; MAX_REQUEST + 1])
            .await
            .unwrap();
        assert!(task.await.unwrap().is_err());
        assert!(serve(&b"{}\n"[..], tokio::io::sink(), login_shell)
            .await
            .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn eof_closes_real_terminal() {
        let directory = tempfile::tempdir().unwrap();
        // Exercise simultaneous session cleanup and the output drain. A
        // successful serve() alone would also pass if creation failed or the
        // writer timed out before it delivered the actual shell exits.
        let ids = ["one", "two", "three", "four"];
        let mut input = String::new();
        for id in ids {
            let create = json!({"requestId":id,"kind":"create","terminalId":id,
                "cwd":directory.path(),"cols":80,"rows":24});
            input.push_str(&format!("{create}\n"));
        }
        let (writer, mut reader) = tokio::io::duplex(32 * 1024);
        let output = tokio::time::timeout(Duration::from_secs(5), async {
            let mut bytes = Vec::new();
            tokio::try_join!(serve(input.as_bytes(), writer, fixture_shell), async {
                reader
                    .read_to_end(&mut bytes)
                    .await
                    .map_err(anyhow::Error::from)
            })?;
            Ok::<_, anyhow::Error>(bytes)
        })
        .await
        .expect("EOF must reap all shells and close the output stream")
        .unwrap();
        let events: Vec<Value> = output
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).unwrap())
            .collect();
        for id in ids {
            let mut events = events
                .iter()
                .filter(|e| e["terminalId"] == id && e["kind"] != "output");
            let response = events.next().expect("missing create response");
            assert_eq!(response["kind"], "response");
            assert!(response["error"].is_null(), "{response}");
            let exit = events.next().expect("missing shell exit after EOF");
            assert_eq!(exit["kind"], "exit");
            assert!(exit["exitCode"].is_number());
            assert!(events.next().is_none(), "duplicate terminal event for {id}");
        }
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn request_burst_over_queue_capacity_keeps_the_session_alive() {
        let directory = tempfile::tempdir().unwrap();
        let mut input = String::new();
        for index in 0..=MAX_PENDING * 2 {
            let command = json!({
                "requestId":index.to_string(), "terminalId":"burst",
                "kind":if index == 0 { "create" } else { "resize" },
                "cwd":directory.path(), "cols":80, "rows":24
            });
            input.push_str(&format!("{command}\n"));
        }
        let mut bytes = Vec::new();
        serve(input.as_bytes(), &mut bytes, fixture_shell)
            .await
            .unwrap();
        let mut count = 0;
        for response in bytes
            .split(|&byte| byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice::<Value>(line).unwrap())
            .filter(|event| event["kind"] == "response")
        {
            assert_eq!(response["requestId"], count.to_string());
            assert!(response["error"].is_null(), "{response}");
            count += 1;
        }
        assert_eq!(count, MAX_PENDING * 2 + 1);
    }

    #[tokio::test]
    async fn eof_must_not_report_success_when_the_final_response_was_not_delivered() {
        let (writer, _unread) = tokio::io::duplex(1);
        let request = b"{\"requestId\":\"1\",\"terminalId\":\"missing\",\"kind\":\"close\"}\n";
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            serve(request.as_slice(), writer, login_shell),
        )
        .await
        .expect("output drain must be bounded");
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("output stalled after EOF"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reused_id_cannot_receive_the_previous_shell_exit() {
        let directory = tempfile::tempdir().unwrap();
        let mut input = String::new();
        for (id, kind) in [
            ("first", "create"),
            ("closed", "close"),
            ("second", "create"),
        ] {
            let command = json!({"requestId":id, "kind":kind, "terminalId":"reused",
                "cwd":directory.path(), "cols":80, "rows":24});
            input.push_str(&format!("{command}\n"));
        }
        let mut bytes = Vec::new();
        serve(input.as_bytes(), &mut bytes, fixture_shell)
            .await
            .unwrap();
        let events: Vec<_> = bytes
            .split(|&byte| byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice::<Value>(line).unwrap())
            .filter(|event| event["kind"] != "output")
            .map(|event| {
                assert!(event["error"].is_null(), "{event}");
                event["requestId"].as_str().unwrap_or("exit").to_owned()
            })
            .collect();
        assert_eq!(events, ["first", "exit", "closed", "second", "exit"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn eof_while_response_delivery_is_blocked_still_reaps_the_job() {
        assert_cleanup_after_output_loss(OutputLoss::Backpressure).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn broken_output_with_stdin_open_still_reaps_the_job() {
        assert_cleanup_after_output_loss(OutputLoss::Disconnect).await;
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn cancelling_broker_does_not_detach_the_output_pump_or_its_job() {
        assert_cleanup_after_output_loss(OutputLoss::Cancel).await;
    }

    #[cfg(unix)]
    enum OutputLoss {
        Backpressure,
        Disconnect,
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        Cancel,
    }

    #[cfg(unix)]
    async fn assert_cleanup_after_output_loss(loss: OutputLoss) {
        let directory = tempfile::tempdir().unwrap();
        let (reader, mut input) = tokio::io::duplex(32 * 1024);
        // Leave the writer stalled on its first response while input is live.
        let (writer, output) = tokio::io::duplex(1);
        let broker = tokio::spawn(serve(reader, writer, fixture_shell));
        let create = json!({"requestId":"open", "kind":"create", "terminalId":"jobs",
            "cwd":directory.path(), "cols":80, "rows":24});
        let start = json!({"requestId":"start", "kind":"input", "terminalId":"jobs",
            "data":"sleep 300 & echo $! > child.pid\n"});
        input
            .write_all(format!("{create}\n{start}\n").as_bytes())
            .await
            .unwrap();
        let pid = read_job_pid(directory.path()).await;
        match loss {
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            OutputLoss::Cancel => {
                broker.abort();
                assert!(broker.await.unwrap_err().is_cancelled());
                assert_job_exited(pid).await;
                return;
            }
            OutputLoss::Disconnect => drop(output),
            OutputLoss::Backpressure => {
                // More than the output channel capacity, within the maximum number
                // of outstanding commands. EOF must remain observable.
                for id in 0..48 {
                    let resize = json!({"requestId":id.to_string(), "kind":"resize",
                    "terminalId":"jobs", "cols":91, "rows":24});
                    input
                        .write_all(format!("{resize}\n").as_bytes())
                        .await
                        .unwrap();
                }
                input.shutdown().await.unwrap();
            }
        }
        let result = tokio::time::timeout(Duration::from_secs(5), broker)
            .await
            .expect("stalled output must not strand the session")
            .unwrap();
        assert!(result.is_err(), "lost responses must be reported");
        assert_job_exited(pid).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closing_shell_kills_background_job_with_separate_process_group() {
        assert_background_cleanup(false).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closing_exited_shell_kills_reparented_nohup_job() {
        assert_background_cleanup(true).await;
    }

    #[cfg(unix)]
    async fn assert_background_cleanup(shell_exits: bool) {
        let directory = tempfile::tempdir().unwrap();
        let (events, mut output) = mpsc::channel(32);
        let drain = tokio::spawn(async move { while output.recv().await.is_some() {} });
        let mut terminals = HashMap::new();
        dispatch(
            &request("create", "jobs", directory.path(), None),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
        dispatch(
            &request(
                "input",
                "jobs",
                directory.path(),
                Some(if shell_exits {
                    "(nohup sleep 300 >/dev/null 2>&1 & echo $! > child.pid); exit\n"
                } else {
                    "sleep 300 & echo $! > child.pid\n"
                }),
            ),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
        let pid = read_job_pid(directory.path()).await;
        if shell_exits {
            tokio::time::timeout(Duration::from_secs(5), terminals["jobs"].handle.wait())
                .await
                .unwrap();
            assert_eq!(
                platform_pty::process_group::process_session_id(pid).unwrap(),
                terminals["jobs"].handle.process_group_id(),
                "the reparented job must still belong to the exited shell session",
            );
        }
        dispatch(
            &request("close", "jobs", directory.path(), None),
            &mut terminals,
            &events,
            fixture_shell,
        )
        .await
        .unwrap();
        assert_job_exited(pid).await;
        drop(events);
        drain.abort();
    }

    #[cfg(unix)]
    async fn read_job_pid(directory: &Path) -> u32 {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Ok(pid) = std::fs::read_to_string(directory.join("child.pid")) {
                    if let Ok(pid) = pid.trim().parse::<u32>() {
                        break pid;
                    }
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("background shell did not publish a child PID")
    }

    #[cfg(unix)]
    async fn assert_job_exited(pid: u32) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while platform_pty::process_group::process_session_id(pid)
                .unwrap()
                .is_some()
            {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("background job survived session teardown");
    }
}
