//! Byte comparisons against the sandbox status command of the signed macOS
//! CLI. Each case uses a fresh home and project. No provider is configured.
#![cfg(target_os = "macos")]

use serde_json::{json, Value};
use std::{fs, process::Command};

#[test]
fn sandbox_status_v3_matches_347_including_final_newline() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/sandbox-status-347.json")).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    let workers = std::thread::available_parallelism()
        .map_or(2, usize::from)
        .min(4);
    let mut failures = std::thread::scope(|scope| {
        let mut jobs = Vec::new();
        let expected = &fixture["stdout"];
        for worker in 0..workers {
            jobs.push(scope.spawn(move || {
                cases
                    .iter()
                    .enumerate()
                    .skip(worker)
                    .step_by(workers)
                    .filter_map(|(index, case)| {
                        compare_status(case, expected).map(|error| (index, error))
                    })
                    .collect::<Vec<_>>()
            }));
        }
        jobs.into_iter()
            .flat_map(|job| job.join().unwrap())
            .collect::<Vec<_>>()
    });
    failures.sort_by_key(|(index, _)| *index);
    let failures: Vec<_> = failures.into_iter().map(|(_, message)| message).collect();
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

fn compare_status(case: &Value, expected: &Value) -> Option<String> {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let cwd = root.path().join("project");
    let config = home.join(branding::DOT_DIR);
    let project = cwd.join(branding::DOT_DIR);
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
    let mut cli = Command::new(env!("CARGO_BIN_EXE_lingxi-cli"));
    cli.env_clear()
        .current_dir(&cwd)
        .env("HOME", &home)
        .env(branding::CONFIG_DIR_ENV, &config)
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
    let output = cli.args(["sandbox", "status"]).output().unwrap();
    let expected = expected[case["stdout"].as_str().unwrap()].as_str().unwrap();
    if !output.status.success() || output.stdout != expected.as_bytes() || !output.stderr.is_empty()
    {
        return Some(format!(
            "{}: {:?} {:?} {:?}",
            case["name"],
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    None
}

#[test]
fn sandbox_run_never_launches_the_requested_program_on_an_unsupported_host() {
    let temp = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_lingxi-cli"))
        .env_clear()
        .env("HOME", temp.path())
        .env(
            branding::CONFIG_DIR_ENV,
            temp.path().join(branding::DOT_DIR),
        )
        .env("PATH", "/usr/bin:/bin")
        .current_dir(temp.path())
        .args(["sandbox", "run", "/usr/bin/printf", "hello"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert_eq!(
        output.stderr,
        format!("The program was not started: it takes CLAUDE_CODE_EVAL_CONFINED=true, a {}TMPDIR and --setting-sources=user\n", branding::ENV_PREFIX).as_bytes()
    );
}

#[test]
fn sandbox_run_with_confined_inputs_still_refuses_an_unsupported_host() {
    let temp = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_lingxi-cli"))
        .env_clear()
        .env("HOME", temp.path())
        .env(
            branding::CONFIG_DIR_ENV,
            temp.path().join(branding::DOT_DIR),
        )
        .env("CLAUDE_CODE_EVAL_CONFINED", "true")
        .env(format!("{}TMPDIR", branding::ENV_PREFIX), temp.path())
        .current_dir(temp.path())
        .args([
            "--setting-sources=user",
            "sandbox",
            "run",
            "/usr/bin/printf",
            "hello",
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert_eq!(output.stderr, b"The program was not started: Windows sandbox install is only available on native Windows.\n");
}
