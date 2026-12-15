//! Install a named, synthetic provider account in a test-only config directory.
pub fn install(home: &std::path::Path, key: &str) {
    assert!(home.is_absolute());
    assert_cmd::Command::cargo_bin("lingxi-cli")
        .unwrap()
        .env_clear()
        .current_dir(home)
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", home)
        .env(branding::CONFIG_DIR_ENV, home)
        .args([
            "provider",
            "accounts",
            "add",
            "anthropic",
            "--name",
            "Loopback",
            "--api-key-stdin",
        ])
        .write_stdin(key.to_owned())
        .assert()
        .success();
}
