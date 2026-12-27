//! Exit-code coverage for argv parse errors + cwd validation + REPL entry.
//!
//! Locks per plan M5-12 Task 0 step 2.  M5-13 updated the REPL stub to real
//! behaviour: an empty stdin now exits 0 (EOF) instead of 64 (`NOT_IMPLEMENTED`).

use assert_cmd::Command;
use predicates::prelude::*;
use session::session_path;

#[test]
fn debug_logging_omits_prompt_and_inline_credentials() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("debug.log");
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("LINGXI_CONFIG_DIR", home.path())
        .env("RUST_LOG", "cli=debug")
        .arg("--debug-file")
        .arg(&path)
        .args([
            "--settings",
            r#"{"env":{"API_KEY":"private-key-123"}}"#,
            "--bg",
            "-p",
            "private-prompt-456",
        ])
        .assert()
        .code(1)
        .stderr(predicate::str::contains("argv parsed"))
        .stderr(predicate::str::contains("private-").not());
    let log = std::fs::read_to_string(path).unwrap();
    assert!(log.contains("argv parsed"));
    assert!(!log.contains("private-"));
}

#[test]
fn relative_subagent_prompt_respects_cwd_and_rejects_nul_without_panicking() {
    let home = tempfile::tempdir().unwrap();
    let project = home.path().join("project");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(project.join("prompt.txt"), "private-text\0suffix").unwrap();
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .current_dir(home.path())
        .env("LINGXI_CONFIG_DIR", home.path())
        .args([
            "--cwd",
            "project",
            "--append-subagent-system-prompt-file",
            "prompt.txt",
        ])
        .assert()
        .code(1)
        .stderr(predicate::str::contains("cannot contain NUL"))
        .stderr(predicate::str::contains("private-text").not());
}

#[test]
fn wrapper_ignores_excluded_user_settings_but_honors_explicit_settings() {
    let home = tempfile::tempdir().unwrap();
    let malformed = r#"{"processWrapper":"'unterminated"}"#;
    std::fs::write(home.path().join("settings.json"), malformed).unwrap();
    for (flags, expected) in [
        (vec!["--restricted"], "Invalid session ID"),
        (vec!["--setting-sources", "project"], "Invalid session ID"),
        (vec!["--setting-sources", "user"], "invalid shell quoting"),
        (
            vec!["--restricted", "--settings", malformed],
            "invalid shell quoting",
        ),
    ] {
        Command::cargo_bin("lingxi-cli")
            .unwrap()
            .current_dir(home.path())
            .env("LINGXI_CONFIG_DIR", home.path())
            .env_remove("LINGXI_CODE_PROCESS_WRAPPER")
            .env_remove("CLAUDE_CODE_PROCESS_WRAPPER")
            .args(flags)
            .args(["--session-id", "bad"])
            .assert()
            .code(1)
            .stderr(predicate::str::contains(expected));
    }
}

#[test]
fn empty_headless_continue_enforces_the_fresh_session_permission_guard() {
    let home = tempfile::tempdir().unwrap();
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .current_dir(home.path())
        .env("LINGXI_CONFIG_DIR", home.path())
        .args([
            "-p",
            "--continue",
            "--restricted",
            "--dangerously-skip-permissions",
            "noop",
        ])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(
            "bypassPermissions not supported in restricted mode",
        ));
    assert!(!home.path().join("projects").exists());
}

#[test]
fn invalid_session_flags_fail_before_processing_file_references() {
    let home = tempfile::tempdir().unwrap();
    for (args, expected) in [
        (["--session-id", "bad"], "Invalid session ID"),
        (["--output-format", "stream-json"], "requires --verbose"),
    ] {
        Command::cargo_bin("lingxi-cli")
            .unwrap()
            .env("LINGXI_CONFIG_DIR", home.path())
            .args(["-p", "noop"])
            .args(args)
            .args(["--file", "invalid-reference"])
            .assert()
            .code(1)
            .stderr(predicate::str::contains(expected));
    }
}

#[test]
fn fresh_session_id_rejects_internal_display_prefix_before_runtime() {
    let home = tempfile::tempdir().unwrap();
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("LINGXI_CONFIG_DIR", home.path())
        .args([
            "--bare",
            "-p",
            "noop",
            "--session-id",
            "sess:11111111-1111-4111-8111-111111111111",
        ])
        .assert()
        .code(1)
        .stdout(predicate::eq(""))
        .stderr(predicate::eq(
            "Error: Invalid session ID. Must be a valid UUID.\n",
        ));
    assert!(!home.path().join("projects").exists());
}

/// Byte-parity with claude-code/commander: every usage error (unknown flag,
/// invalid choice, missing arg, cross-flag gate) exits 1, NOT the BSD
/// `EX_USAGE` 2. Flipped 2026-06-25 (ARGV_ERROR 2 → 1).
#[test]
fn unknown_flag_exits_1() {
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .arg("--nonexistent-flag")
        .assert()
        .code(1);
}

#[test]
fn invalid_agents_configuration_exits_before_runtime() {
    for (raw, detail) in [
        ("{bad", "invalid JSON: JSON Parse error: Expected '}'"),
        (
            r#"{"x":{"description":3,"prompt":"p"}}"#,
            "x.description: Invalid input: expected string, received number",
        ),
        (
            r#"{"x":{"description":"d","prompt":"p","hooks":{"PreToolUse":[{"foo":"bar"}]}}}"#,
            "x.hooks.PreToolUse.0.hooks: Invalid input: expected array, received undefined",
        ),
        (
            r#"{"x":{"description":"d","prompt":"p","mcpServers":[{"srv":123}]}}"#,
            "x.mcpServers.0: Invalid input",
        ),
    ] {
        Command::cargo_bin("lingxi-cli")
            .unwrap()
            .args(["-p", "noop", "--agents", raw, "--output-format", "json"])
            .assert()
            .code(1)
            .stdout(predicate::eq(""))
            .stderr(predicate::eq(format!(
                "Error: Invalid --agents configuration:\n{detail}\n"
            )));
    }
}

#[test]
fn cwd_to_nonexistent_path_exits_1() {
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .args(["--cwd", "/this/does/not/exist/at/all/zzz"])
        .arg("hello")
        .assert()
        .code(1)
        .stderr(predicate::str::contains("--cwd path does not exist"));
}

/// M5-13: the REPL is real now.  Empty stdin → EOF → exits 0.
/// The `"> "` prompt appears on stderr; stdout gets the EOF newline.
#[test]
fn empty_prompt_with_no_resume_enters_repl_and_exits_0_on_eof() {
    let home = tempfile::tempdir().unwrap();
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("ANTHROPIC_API_KEY", "sk-ant-test-fake")
        .env("LINGXI_CONFIG_DIR", home.path())
        .write_stdin("") // immediate EOF
        .assert()
        .code(0)
        .stderr(predicate::str::contains("> "));
}

#[test]
fn resume_with_invalid_uuid_exits_1() {
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("ANTHROPIC_API_KEY", "sk-test-fake")
        .args(["--resume", "not-a-uuid"])
        .assert()
        .code(1);
}

/// M7-12: `--resume` with no id is now wired. Under `--no-tui` it routes to
/// the M5-08 stdio picker (deterministic regardless of CI TTY state); with no
/// sessions in the cwd's project dir the picker prints the locked
/// "No conversations found to resume." line and exits 0. The test runs in a
/// fresh temp `$LINGXI_CONFIG_DIR` so the loader sees an empty project dir.
#[test]
fn resume_without_value_no_tui_empty_dir_exits_0() {
    let tmp = tempfile::tempdir().unwrap();
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("ANTHROPIC_API_KEY", "sk-test-fake")
        .env("LINGXI_CONFIG_DIR", tmp.path())
        .args(["--resume", "--no-tui"])
        .assert()
        .code(0)
        .stdout(predicate::str::contains(
            "No conversations found to resume.",
        ));
}

/// (M3 cc2.1.198) `--bg`/`--background` × `--print`/`-p` is rejected UP FRONT:
/// one byte-locked line on stderr (no `Error:` prefix — the binary's
/// `handleBgFlag` writes `${error}\n` directly), exit 1 (`process.exitCode=1`).
/// Note the em dash. The reject fires before any runtime/session work, so no
/// API key / config dir is needed.
#[test]
fn bg_with_print_rejected_up_front_exits_1() {
    let locked = "--bg and --print conflict: --print never starts the interactive session that `lingxi-cli agents` attaches to, so the job would be unattachable. The prompt is the positional \u{2014} drop --print: `lingxi-cli --bg '<task>'`.";
    for args in [
        vec!["--bg", "--print", "task"],
        vec!["--background", "-p", "task"],
    ] {
        Command::cargo_bin("lingxi-cli")
            .unwrap()
            .args(&args)
            .assert()
            .code(1)
            .stderr(predicate::eq(format!("{locked}\n")));
    }
}

/// (M3 cc2.1.198) `--no-session-persistence` outside `--print` hard-errors with
/// the byte-locked line (`Es("Error: --no-session-persistence can only be used
/// with --print mode.")`) and exit 1, before any turn runs.
#[test]
fn no_session_persistence_without_print_exits_1() {
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("ANTHROPIC_API_KEY", "sk-test-fake")
        .args(["--no-session-persistence", "hi"])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(
            "Error: --no-session-persistence can only be used with --print mode.",
        ));
}

/// (M4 cc2.1.198) A truthy `--prompt-suggestions` outside `--print` +
/// `--output-format=stream-json` hard-errors with the byte-locked `Es(...)`
/// line and exit 1 (verified live on the real 2.1.198 binary).
#[test]
fn prompt_suggestions_without_stream_json_exits_1() {
    let locked = "Error: --prompt-suggestions requires --print and --output-format=stream-json (prompt_suggestion messages are only surfaced in stream-json output).";
    // Same shape as the live probe against the real binary: the bare flag
    // presets "true" (the following `-p` is dash-prefixed, so neither
    // commander nor clap binds it as the optional value); text output trips
    // the gate.
    let home = tempfile::tempdir().unwrap();
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("ANTHROPIC_API_KEY", "sk-test-fake")
        .env("LINGXI_CONFIG_DIR", home.path())
        .args([
            "--prompt-suggestions",
            "-p",
            "hi",
            "--output-format",
            "text",
        ])
        .assert()
        .code(1)
        .stderr(predicate::eq(format!("{locked}\n")));
    // A FALSY value skips the gate entirely (binary argParser returns boolean
    // false → `a.promptSuggestions && …` short-circuits); the run proceeds to
    // the REPL and exits 0 on EOF.
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("ANTHROPIC_API_KEY", "sk-test-fake")
        .env("LINGXI_CONFIG_DIR", home.path())
        .args(["--prompt-suggestions", "false"])
        .write_stdin("")
        .assert()
        .code(0);
}

/// (M4 cc2.1.198) `--prompt-suggestions` with an out-of-choices value renders
/// commander's invalid-choice line (the existing `commander_error` InvalidValue
/// translation) — byte-verified against the real binary:
/// `error: option '--prompt-suggestions [value]' argument 'maybe' is invalid.
/// Allowed choices are true, false, 1, 0, yes, no, on, off.`, exit 1.
#[test]
fn prompt_suggestions_invalid_choice_matches_commander() {
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .args(["--prompt-suggestions", "maybe", "hi"])
        .assert()
        .code(1)
        .stderr(predicate::eq(
            "error: option '--prompt-suggestions [value]' argument 'maybe' is invalid. Allowed choices are true, false, 1, 0, yes, no, on, off.\n",
        ));
}

/// (M4 cc2.1.198) An unknown `--effort` value warns on stderr (byte-locked
/// `u4i` warning, em dash included — verified live) and is IGNORED: the run
/// continues (here into the REPL, exit 0 on EOF) instead of erroring.
#[test]
fn effort_unknown_value_warns_and_continues() {
    let home = tempfile::tempdir().unwrap();
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("ANTHROPIC_API_KEY", "sk-test-fake")
        .env("LINGXI_CONFIG_DIR", home.path())
        .args(["--effort", "banana"])
        .write_stdin("")
        .assert()
        .code(0)
        .stderr(predicate::str::contains(
            "Warning: Unknown --effort value 'banana' \u{2014} ignoring it and using the default effort. Valid values: low, medium, high, xhigh, max.",
        ));
}

/// (M4 cc2.1.198) `--from-pr <value>` routes to the resume picker with a PR
/// filter. Under `--no-tui` with an empty project dir the stdio picker prints
/// the locked empty-state line and exits 0 (the PR filter finds no PR-linked
/// sessions — lingxi metadata carries no prNumber yet).
#[test]
fn from_pr_no_tui_empty_dir_exits_0() {
    let tmp = tempfile::tempdir().unwrap();
    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("ANTHROPIC_API_KEY", "sk-test-fake")
        .env("LINGXI_CONFIG_DIR", tmp.path())
        .args(["--from-pr", "123", "--no-tui"])
        .assert()
        .code(0)
        .stdout(predicate::str::contains(
            "No conversations found to resume.",
        ));
}

#[test]
fn session_id_collision_in_other_project_exits_1() {
    let home = tempfile::tempdir().unwrap();
    let source_project = tempfile::tempdir().unwrap();
    let launch_project = tempfile::tempdir().unwrap();
    let session_id = "11111111-2222-3333-4444-555555555555";
    let transcript_path = session_path(
        home.path(),
        &source_project.path().display().to_string(),
        session_id,
    );
    std::fs::create_dir_all(transcript_path.parent().unwrap()).unwrap();
    std::fs::write(&transcript_path, "").unwrap();

    Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env("LINGXI_CONFIG_DIR", home.path())
        .current_dir(launch_project.path())
        .args(["--session-id", session_id, "hello"])
        .assert()
        .code(1)
        .stderr(predicate::str::contains(format!(
            "Error: Session ID {session_id} is already in use."
        )));
}
