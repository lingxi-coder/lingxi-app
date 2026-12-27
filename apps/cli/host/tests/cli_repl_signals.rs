//! Signal-driven REPL tests. Keep the parent input pipe open through exit.
#![cfg(unix)]

use nix::sys::signal::{kill, Signal};
use nix::unistd::Pid;
use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

struct Repl {
    child: Child,
    prompts: mpsc::Receiver<()>,
    _home: tempfile::TempDir,
}

impl Drop for Repl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Repl {
    fn start() -> Self {
        let home = tempfile::tempdir().unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_lingxi-cli"))
            .current_dir(home.path())
            .env("HOME", home.path())
            .env(branding::CONFIG_DIR_ENV, home.path())
            .env("ANTHROPIC_API_KEY", "sk-ant-test-signals-fake")
            .args([
                "--bare",
                "--strict-mcp-config",
                "--setting-sources",
                "",
                "--no-tui",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let (tx, prompts) = mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = [0u8; 1024];
            let mut line_start = true;
            let mut marker = false;
            while let Ok(count) = stderr.read(&mut buf) {
                if count == 0 {
                    break;
                }
                for &byte in &buf[..count] {
                    if marker && byte == b' ' && tx.send(()).is_err() {
                        return;
                    }
                    marker = line_start && byte == b'>';
                    line_start = byte == b'\n';
                }
            }
        });
        let repl = Self {
            child,
            prompts,
            _home: home,
        };
        repl.wait_for_prompt();
        repl
    }

    fn wait_for_prompt(&self) {
        self.prompts
            .recv_timeout(Duration::from_secs(30))
            .expect("missing REPL prompt");
    }

    fn interrupt(&self) {
        let pid = Pid::from_raw(i32::try_from(self.child.id()).unwrap());
        kill(pid, Signal::SIGINT).unwrap();
    }

    fn expect_exit(&mut self, code: i32) {
        // Child::wait closes piped stdin, which would hide a stuck stdin reader.
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                assert_eq!(status.code(), Some(code));
                return;
            }
            assert!(
                Instant::now() < deadline,
                "REPL did not exit with stdin open"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

#[test]
fn double_sigint_at_idle_exits_130() {
    let mut repl = Repl::start();
    repl.interrupt();
    repl.wait_for_prompt();
    repl.interrupt();
    repl.expect_exit(130);
}

#[test]
fn single_sigint_does_not_exit() {
    let mut repl = Repl::start();
    repl.interrupt();
    repl.wait_for_prompt();
    repl.child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(b"/exit\n")
        .unwrap();
    repl.expect_exit(0);
}
