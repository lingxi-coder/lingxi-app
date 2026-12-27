//! Binary entrypoint for `lingxi-cli`.
//!
//! See plan `docs/superpowers/plans/2026-05-25-m5-12-cli-binary.md`.

#![forbid(unsafe_code)]

mod im;

use cli::run_cli;

fn main() {
    #[cfg(any(unix, windows))]
    if harness_runtime::desktop::shell_supervisor::is_supervisor_invocation() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("shell supervisor runtime");
        let result = runtime.block_on(harness_runtime::desktop::shell_supervisor::run_supervisor(
            harness_runtime::desktop::supervisor_exit_sink,
        ));
        if let Err(error) = result {
            eprintln!("shell supervisor: {error}");
            std::process::exit(1);
        }
        return;
    }
    #[cfg(any(unix, windows))]
    if let Ok(executable) = std::env::current_exe() {
        harness_runtime::desktop::shell_supervisor::enable_supervisor(executable);
    }
    // `run_cli` is intentionally broad: it owns argv dispatch plus the full
    // startup pipeline, so its async state machine is much deeper than a
    // default Tokio worker stack can accommodate on macOS. Keep the process
    // entrypoint synchronous and construct that future on a dedicated,
    // explicitly sized stack. This changes no dispatch or exit-code behavior;
    // it only removes a platform-dependent stack limit from every CLI mode.
    let mut command = std::env::args_os().skip(1);
    if command.next().as_deref() == Some(std::ffi::OsStr::new("im")) {
        std::process::exit(im::run(command));
    }
    let args = std::env::args_os().collect();
    let worker = std::thread::Builder::new()
        .name("lingxi-cli-runtime".into())
        .stack_size(64 * 1024 * 1024)
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                // Unoptimized request futures exceed the shared 8 MiB stack.
                // Give debug workers the startup thread's stack budget.
                .thread_stack_size(if cfg!(debug_assertions) {
                    64 * 1024 * 1024
                } else {
                    harness_runtime::RUNTIME_THREAD_STACK_SIZE
                })
                .build()
                .expect("build CLI runtime");
            let code = runtime.block_on(run_cli(args));
            if code == cli::exit_codes::SIGINT {
                // The REPL has already drained the session. Tokio's stdin
                // read can remain blocked until the parent closes its pipe.
                runtime.shutdown_timeout(std::time::Duration::from_millis(250));
            }
            code
        })
        .expect("spawn CLI runtime thread");
    let code = worker.join().expect("CLI runtime thread panicked");
    std::process::exit(code);
}
