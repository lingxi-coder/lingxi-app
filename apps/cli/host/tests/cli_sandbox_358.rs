//! macOS command bytes, including stream selection, exit codes and final LF.
//! The ignored test verifies the same fixtures against the signed reference.
#![cfg(target_os = "macos")]

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, process::Command};

const FIXTURE: &str = include_str!("fixtures/sandbox-status-358.json");

struct Binary<'a> {
    path: &'a Path,
    dot_dir: &'a Path,
    config_env: &'a str,
    temp_env: String,
    name: &'a str,
}

fn lingxi() -> Binary<'static> {
    Binary {
        path: Path::new(env!("CARGO_BIN_EXE_lingxi-cli")),
        dot_dir: Path::new(branding::DOT_DIR),
        config_env: branding::CONFIG_DIR_ENV,
        temp_env: format!("{}TMPDIR", branding::ENV_PREFIX),
        name: "lingxi-cli",
    }
}

#[test]
fn sandbox_status_v3_matches_358_including_final_newline() {
    compare_status(&lingxi());
}

#[test]
fn sandbox_unsupported_commands_never_launch_the_requested_program() {
    compare_unsupported(&lingxi());
}

#[test]
fn sandbox_help_matches_358_except_the_executable_name() {
    compare_help(&lingxi());
}

#[test]
#[ignore = "Set SANDBOX_358_CLAUDE to the signed macOS arm64 2.1.358 executable"]
fn sandbox_358_reference() {
    let exe = std::env::var_os("SANDBOX_358_CLAUDE").unwrap();
    let path = Path::new(&exe).canonicalize().unwrap();
    let mut hash = Sha256::new();
    std::io::copy(&mut fs::File::open(&path).unwrap(), &mut hash).unwrap();
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    assert_eq!(
        format!("{:x}", hash.finalize()),
        fixture["darwinArm64Sha256"].as_str().unwrap()
    );
    assert!(Command::new("/usr/bin/codesign")
        .arg("--verify")
        .arg(&path)
        .status()
        .unwrap()
        .success());
    let reference = Binary {
        path: &path,
        dot_dir: Path::new(branding::NATIVE_AGENT_DIRECTORY)
            .parent()
            .unwrap(),
        config_env: "CLAUDE_CONFIG_DIR",
        temp_env: "CLAUDE_CODE_TMPDIR".into(),
        name: "claude",
    };
    compare_status(&reference);
    compare_unsupported(&reference);
    compare_help(&reference);
}

fn command(binary: &Binary<'_>, root: &Path, case: &Value) -> Command {
    let home = root.join("home");
    let cwd = root.join("project");
    let config = home.join(binary.dot_dir);
    let project = cwd.join(binary.dot_dir);
    fs::create_dir_all(&config).unwrap();
    fs::create_dir_all(&project).unwrap();
    for (name, path) in [
        ("user", config.join("settings.json")),
        ("project", project.join("settings.json")),
        ("local", project.join("settings.local.json")),
    ] {
        if let Some(value) = case.get(name) {
            fs::write(path, json!({"sandbox": value}).to_string()).unwrap();
        }
    }
    let mut cli = Command::new(binary.path);
    cli.env_clear()
        .current_dir(&cwd)
        .env("HOME", &home)
        .env(binary.config_env, &config)
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .env("DISABLE_AUTOUPDATER", "1")
        .env("PATH", "/usr/bin:/bin:/opt/homebrew/bin");
    if let Some(env) = case["env"].as_object() {
        for (key, value) in env {
            cli.env(key, value.as_str().unwrap());
        }
    }
    if let Some(flag) = case.get("flag") {
        cli.arg("--settings")
            .arg(json!({"sandbox":flag}).to_string());
    }
    cli
}

fn compare_status(binary: &Binary<'_>) {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    let workers = std::thread::available_parallelism()
        .map_or(2, usize::from)
        .min(4);
    std::thread::scope(|scope| {
        let expected = &fixture["stdout"];
        for worker in 0..workers {
            scope.spawn(move || {
                for case in cases.iter().skip(worker).step_by(workers) {
                    let root = tempfile::tempdir().unwrap();
                    let output = command(binary, root.path(), case)
                        .args(["sandbox", "status"])
                        .output()
                        .unwrap();
                    let bytes = expected[case["stdout"].as_str().unwrap()]
                        .as_str()
                        .unwrap()
                        .as_bytes();
                    assert!(
                        output.status.success()
                            && output.stderr.is_empty()
                            && output.stdout == bytes,
                        "{}: {output:?}",
                        case["name"]
                    );
                }
            });
        }
    });
}

fn compare_unsupported(binary: &Binary<'_>) {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let check = |cli: &mut Command, args: &[&str], key: &str| {
        let output = cli.arg("sandbox").args(args).output().unwrap();
        let expected = &fixture["unsupported"][key];
        let stderr = expected["stderr"]
            .as_str()
            .unwrap()
            .replace("CLAUDE_CODE_TMPDIR", &binary.temp_env);
        assert_eq!(output.status.code(), Some(1), "{cli:?}");
        assert_eq!(
            output.stdout,
            expected["stdout"].as_str().unwrap().as_bytes(),
            "{cli:?}"
        );
        assert_eq!(output.stderr, stderr.as_bytes(), "{cli:?}");
    };
    let run = ["run", "/usr/bin/printf", "hello"];
    for (args, key) in [
        (&["install"][..], "install"),
        (&["uninstall"][..], "uninstall"),
        (&["uninstall", "--json"][..], "uninstallJson"),
        (&run[..], "run"),
        (&run[..1], "missingProgram"),
        (&run[..2], "missingArgs"),
        (&["run", "--env"][..], "missingEnv"),
    ] {
        let root = tempfile::tempdir().unwrap();
        check(&mut command(binary, root.path(), &Value::Null), args, key);
    }
    for (confined, settings, key) in [
        ("0", Value::Null, "run"),
        ("false", Value::Null, "run"),
        ("2", Value::Null, "run"),
        ("1", Value::Null, "disabled"),
        ("true", Value::Null, "disabled"),
        ("TRUE", Value::Null, "disabled"),
        ("yes", Value::Null, "disabled"),
        ("on", Value::Null, "disabled"),
        ("1", json!({"project":{"enabled":true}}), "disabled"),
        ("1", json!({"user":{"enabled":true}}), "userEnabled"),
        ("1", json!({"flag":{"enabled":true}}), "userEnabled"),
    ] {
        let root = tempfile::tempdir().unwrap();
        let mut cli = command(binary, root.path(), &settings);
        cli.arg("--setting-sources=user")
            .env("CLAUDE_CODE_EVAL_CONFINED", confined)
            .env(&binary.temp_env, root.path());
        check(&mut cli, &run, key);
    }
    let root = tempfile::tempdir().unwrap();
    let mut cli = command(binary, root.path(), &Value::Null);
    cli.arg("--setting-sources=user")
        .env("CLAUDE_CODE_EVAL_CONFINED", "1")
        .env(&binary.temp_env, "");
    check(&mut cli, &run, "run");
}

fn compare_help(binary: &Binary<'_>) {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    for (name, digest) in fixture["helpSha256"].as_object().unwrap() {
        // A bare sandbox command sends its help to stderr and fails.
        let bare = (name == "sandbox").then_some("");
        for flag in ["-h", "--help", "help"].into_iter().chain(bare) {
            let root = tempfile::tempdir().unwrap();
            let mut cli = command(binary, root.path(), &Value::Null);
            cli.arg("sandbox");
            if flag == "help" {
                cli.arg(flag);
            }
            if name != "sandbox" {
                cli.arg(name);
            }
            if !flag.is_empty() && flag != "help" {
                cli.arg(flag);
            }
            let output = cli.output().unwrap();
            let bytes = if flag.is_empty() {
                assert_eq!(output.status.code(), Some(1), "{cli:?}");
                assert!(output.stdout.is_empty(), "{cli:?}: {output:?}");
                output.stderr
            } else {
                assert!(
                    output.status.success() && output.stderr.is_empty(),
                    "{cli:?}: {output:?}"
                );
                output.stdout
            };
            let help = String::from_utf8(bytes).unwrap();
            let normalized =
                help.replacen(&format!("Usage: {} ", binary.name), "Usage: claude ", 1);
            assert_eq!(
                format!("{:x}", Sha256::digest(normalized.as_bytes())),
                digest.as_str().unwrap(),
                "{cli:?}: {help:?}"
            );
        }
    }
}
