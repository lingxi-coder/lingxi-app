//! Commander wraps the sandbox subcommands as a shared two-column table.
//! Keep the five pages isolated from clap's global help formatting.

pub(super) const SANDBOX: &str = r#"Usage: lingxi-cli sandbox [options] [command]

Options:
  -h, --help                         Display help for command

Commands:
  help [command]                     display help for command
  install                            Install the Windows sandbox user and
                                     network filters. Self-elevates (one UAC
                                     prompt). Prints a JSON {status, message}
                                     result and exits 0 only when status is
                                     "ok".
  run [options] <program> <args...>  Run a program in a Windows MXC container,
                                     with its input, output and exit status
                                     passed on.
  status                             Print the effective sandbox posture
                                     (enabled, its source, strict mode,
                                     filesystem policy, Bash auto-allow) and the
                                     Windows install state as one JSON line.
  uninstall [options]                Remove the Windows sandbox account and
                                     network filters from this PC, then list
                                     what stays behind; Windows may ask for
                                     administrator approval"#;

pub(super) const INSTALL: &str = r#"Usage: lingxi-cli sandbox install [options]

Install the Windows sandbox user and network filters. Self-elevates (one UAC
prompt). Prints a JSON {status, message} result and exits 0 only when status is
"ok".

Options:
  -h, --help  Display help for command"#;

pub(super) const RUN: &str = r#"Usage: lingxi-cli sandbox run [options] <program> <args...>

Run a program in a Windows MXC container, with its input, output and exit status
passed on.

Options:
  --env <name[=value]>  Set this environment variable for the program, or pass
                        it on (repeatable) (default: [])
  -h, --help            Display help for command"#;

pub(super) const STATUS: &str = r#"Usage: lingxi-cli sandbox status [options]

Print the effective sandbox posture (enabled, its source, strict mode,
filesystem policy, Bash auto-allow) and the Windows install state as one JSON
line.

Options:
  -h, --help  Display help for command"#;

pub(super) const UNINSTALL: &str = r#"Usage: lingxi-cli sandbox uninstall [options]

Remove the Windows sandbox account and network filters from this PC, then list
what stays behind; Windows may ask for administrator approval

Options:
  -h, --help  Display help for command
  --json      Print one JSON line: {status, message, leftBehind, filtersChecked}"#;
