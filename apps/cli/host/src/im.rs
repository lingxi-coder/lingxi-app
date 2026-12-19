//! The IM host runs outside the model process. Only the fixed, packaged
//! entrypoint may be launched, never a script discovered in the user's cwd.
use std::{env, ffi::OsString, process::Command};

pub fn run(args: impl Iterator<Item = OsString>) -> i32 {
    let Ok(exe) = env::current_exe() else {
        eprintln!("Cannot locate lingxi-cli");
        return 1;
    };
    let mut entry = exe.with_file_name("channels").join("main.mjs");
    if !entry.is_file() && cfg!(debug_assertions) {
        entry = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../channels/main.mjs");
    }
    if !entry.is_file() {
        eprintln!("Missing channels/main.mjs next to lingxi-cli. See apps/cli/channels/README.md");
        return 1;
    }
    let mut host = Command::new("bun");
    host.args(["--no-install", "--no-env-file"])
        .arg(entry)
        .args(args)
        .env(format!("{}IM_CLI", branding::ENV_PREFIX), exe);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = host.exec();
        eprintln!("Cannot start IM host (Bun required): {err}");
        1
    }
    #[cfg(not(unix))]
    match host.status() {
        Ok(status) => status.code().unwrap_or(1),
        Err(err) => {
            eprintln!("Cannot start IM host (Bun required): {err}");
            1
        }
    }
}
