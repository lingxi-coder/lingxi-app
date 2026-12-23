# App library source review, 2026-12-22

Codex (AI), one reviewer. I compared each exact crates.io archive SHA-256 to the App Cargo.lock and verified the bytes of each regular file, the absence of links and the equality of extracted and archived file lists excluding Cargo's local .cargo-ok. I inspected both manifests and all deployed Rust sources, including conditional platform code. No procedural macros, build scripts or bundled native code in these packages. My assessment for each is safe-to-deploy with the stated constraints. I used a standalone offline consumer with the App lock as input on macOS ARM64, rustc 1.98.1. Downstream code, the toolchain, transitive crates and native OS implementations need separate review.

## sansio 1.0.1

Archive SHA-256 `c62751faa8bc286982334a082fe125184a29fc89d17775766e4f891b7d726980`.

The sole no_std library src/lib.rs has no third-party dependency. It defines a protocol trait with associated read, write, event, time and error types, and forwarding implementations for mutable references and Box, both supporting unsized implementations. Each method directly delegates through the contained value without extra queues, timing, parsing or I/O. Default event handling and timeouts return success and discard input. Polling these defaults returns None. Default close returns success without flushing. The consumer must implement any stronger contract. There is no unsafe code. The logo URL is documentation metadata. I passed a mutable reference and then a boxed trait object to a generic consumer, checking read and write delivery, error propagation, empty queues, default event and timeout handling, and close.

## line-clipping 0.3.8

Archive SHA-256 `e752191d037c44ad111a8caa762921926658402f01cc1253f7bef2020ece4f5e`.

I reviewed src/lib.rs, cohen_sutherland.rs and sutherland_hodgman.rs. The no_std crate owns polygon vertices in an allocated vector and operates on f64 coordinates without unsafe code or I/O. The line algorithm rejects endpoints sharing an exterior half-plane, otherwise clips the first exterior endpoint to one boundary and recomputes that region. With ordered finite windows and ordinary finite coordinates, crossing a vertical edge requires differing x values, and similarly for y on horizontal edges. The loop has no independent iteration cap. The polygon algorithm passes over four edges in order, starting each pass with the previous vertex set to the last and explicitly handling empty input. Each input edge emits at most two points per pass. It does not split disconnected pieces into multiple polygons.

Use bounded display coordinates, ordered windows and bounded vertex counts. Inputs are not validated and NaN, overflow, underflow or rounding near corners can invalidate geometric assumptions. This is no exact geometric predicate. I checked 1,185,921 directed segments on the quarter-unit grid from -4 through 4 per coordinate against independent parametric interval clipping to the square centered at zero with bounds -1 and 1. I checked acceptance or rejection outside a 1e-10 tangent tolerance and both endpoints of every accepted segment to 1e-10. Empty polygon and clipping an enclosing rectangle to all four corners passed too.

## terminal_size 0.4.4

Archive SHA-256 `230a1b821ccbd75b185820a1f1ff7b14d21da1e442e22c0863ea5f08771a8874`.

I read src/lib.rs, unix.rs, windows.rs and examples/get_size.rs. The package queries stdout, stderr and stdin in that order. Unix checks terminal status and queries dimensions via rustix, rejecting failed or zero-sized results. The test invokes stty separately from the library. On Windows the wrapper borrows standard handles and passes a fully initialized, writable screen buffer structure to GetConsoleScreenBufferInfo. It rejects the -1 sentinel before the query and returns None on query failure. The temporary borrow assumes ordinary process standard handles that remain live during the query, including the detached-console null case allowed by BorrowedHandle. The window arithmetic assumes normal ordered console coordinates with dimensions representable in signed 16 bits. Deprecated unsafe raw entry points require live caller-provided descriptors or handles. The underlying resource is borrowed without taking ownership. Other platforms return None from the general query.

I tested on Unix using a regular file, both ordinary and deprecated borrowed descriptor paths with continued descriptor usability, and a pseudoterminal attached separately to each of the three standard streams. All three yielded 107 columns by 33 rows for a configured terminal and None for a zero-column terminal. Windows and fallback branches were source-reviewed only.
