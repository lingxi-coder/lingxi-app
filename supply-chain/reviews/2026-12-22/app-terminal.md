# App terminal and macro source review, 2026-12-22

Codex (AI), single reviewer. I compared each crates.io SHA-256 with the App lock and compared the archived regular files and file list with the extracted sources, excluding Cargo's local .cargo-ok. I inspected the published and original manifests, feature choices and deployed Rust source including the optional paths below. None contains unsafe Rust, bundled binaries or an active build script. The conclusion for each is safe-to-deploy under the API assumptions described here. These are package reviews. Dependencies, the toolchain, examples, test code, the calling application and real terminal support are outside that conclusion. The probes used offline consumer builds with rustc 1.98.1 on macOS ARM64.

## signal-hook-mio 0.2.5

Archive SHA-256 `b75a19a7a740b25bc7944bdee6172368f988763b744e3d4dfe753f6b4ece40cc`.

The sole library src/lib.rs generates a wrapper around signal-hook's SignalDelivery. A Unix stream pair connects the signal handler to a readable event source. Creation and signal registration errors propagate to the caller. Registration, reregistration and deregistration operate on the read end with the supplied poll registry, token and interest. The 0.6 branch uses mio-uds and Evented with a shared receiver. The 0.7, 0.8 and 1.0 branches use mio UnixStream and Source with a mutable receiver. The wrapper opens no remote connection. Pending retrieval and any custom signal extraction belong to signal-hook. Only use valid catchable signals, account for process-wide handler effects and coalescing, and observe the backend's signal-safety requirements.

I exercised the 1.0 adapter with mio 1.2.0 in an isolated child process. It installed SIGUSR1, added SIGUSR2, registered a readable token, raised each signal in the child itself, changed the token between calls and deregistered. The expected token, matching pending signal and subsequent empty pending iterator were verified both times. Older feature branches were read only.

## ratatui 0.30.2

Archive SHA-256 `3274ba0a2c5e1bcad2a2005d20f4dc59dad26b2eb0940fb094500dba4099d57d`.

I reviewed src/lib.rs, prelude.rs, widgets.rs, both widget reference modules and init.rs. Most of the facade re-exports types and optional backends, layout, widgets and macros. The reference widget implementations delegate through borrowed widgets and frame buffers. String references write at the given origin limited by area width. None skips rendering. Callers must supply valid buffer areas. The documentation image URLs are metadata.

The optional Crossterm initialization helpers have explicit global effects. They chain a process panic hook, enable raw mode, and in the ordinary initialization path enter the alternate screen. The options path sets raw mode without that screen switch. Restoration disables raw mode and requests exit from the alternate screen. Restoration errors are either returned or reported on stderr. The convenience run function restores after a normal callback return. Initialization can fail partway. Hooks are not removed, repeated initialization nests hooks, and hook-based cleanup cannot guarantee restoration on abort. Consumers should own terminal lifecycle and handle partial failures.

With default features off as in the App lock's dependency subset, I tested a Paragraph draw into TestBackend. An additional build with unstable-widget-ref enabled checked that an optional string in a two-column area rendered its second character at the expected cell. No process-wide terminal initialization was performed.

## ratatui-crossterm 0.1.2

Archive SHA-256 `567584a3b0e6a8203c23de40b4861497266725eb5363dbfd18a1edd603cca9f0`.

I reviewed src/lib.rs, including version selection, the writer wrapper, drawing, cursor, clearing, window queries, style conversion and scrolling. The adapter prioritizes Crossterm 0.29, falls back to 0.28 and rejects a build without either. Output goes through the supplied writer and Crossterm commands. Cursor and window queries use the process terminal. The draw loop skips adjacent position changes, computes style differences, restores intensity after bold or dim changes, prints cell symbols verbatim and queues resets after a successful pass. The mappings for richer attributes are lossy, for example several underline styles become one. Scrolling converts row numbers with saturating arithmetic and queues a region reset after nonzero scroll. Legacy WinAPI scrolling reports unsupported.

Callers must restrict cell contents to trusted display data or sanitize terminal control sequences, keep coordinates in normal terminal bounds (adjacency checks add one to the previous u16 x), and handle partial writes which can leave an altered terminal. I used Crossterm 0.29.0, a byte vector and a failing fixed-size writer. I checked rendered symbols, the normal-intensity reset, both scroll directions with region resets, named, indexed, RGB and reset color round trips, and propagation of write failure. No Windows execution or 0.28 build.

## indoc 2.0.7

Archive SHA-256 `79cf5c93f93228cf8efb3ba362535fb11199ac548a09ce117c9b1adc3030d706`.

I read src/lib.rs, error.rs, expr.rs and unindent.rs. The registry package excludes build.rs despite listing rustversion in build dependencies. These proc macros use compiler tokens and local strings without reading files, environment variables or sockets. The write destination and concatenation expressions are separated with a token-based comma parser that tracks generic syntax, not a complete Rust parser. Unindent strips the minimum nonblank leading space or tab count after the first line. Removing ASCII indentation at line boundaries preserves UTF-8. The expansion constructs a literal or delegates to a call-site formatting, output or concatenation macro with the caller's remaining tokens. Ordinary parse errors construct compile_error with spans. Consumers must control the compile-time input and macro names in scope.

I checked multiline Unicode strings, raw bytes, C strings, formatting capture, writing to a String and concatenation. Both output macros ran with redirected output. A negative compile probe confirmed a diagnostic limitation. Passing the bare identifier r instead of a literal reaches a quote-search unwrap after a prefix check and the compiler reports a proc macro panic. This invalid source is rejected at compile time. No generated binary or runtime parser results from that failed invocation.
