# App binary data helpers, 2026-12-22

Single review by Codex (AI). I checked both crates.io SHA-256 values against the App Cargo.lock and verified the archive entries are regular files with the same bytes and file set as Cargo's extracted sources, excluding .cargo-ok. I inspected both manifests, the library source and the generated trait bodies. Neither has a build script or independently opens files, connects to a network or runs processes. The conclusion for each is safe-to-deploy subject to the contracts and limitations below. I ran offline tests on macOS ARM64 with rustc 1.98.1. No Miri, 32-bit or big-endian host execution is claimed.

## scroll 0.12.0

Archive SHA-256 `6ab8598aa408498679922eff7fa985c25d58a90771bd6be794434c5277eab1a6`.

I read src/lib.rs, ctx.rs, endian.rs, error.rs, greater.rs, lesser.rs, leb128.rs, pread.rs and pwrite.rs. I checked the fixed widths of all primitive macro invocations. Every integer and floating-point raw copy has a length check or assertion and transfers the exact byte width through u8 pointers between the slice and a distinct local array or integer. Floating-point values use bit representations. Byte and C string writers check capacity before copying, relying on the disjointness of shared input and mutable output. A borrowed CStr uses the slice up to and including the first zero, ensuring a single terminator and no interior NUL. Text uses checked UTF-8 conversion. The array reader initializes MaybeUninit slots in order. The failure path drops only the prefix before the error index, and conversion to initialized elements occurs only after the loop completes. A panicking custom element parser can leak initialized elements. The LEB128 readers check the terminal byte at bit 63 before a continuation could shift beyond the word width.

Fallible slice operations check the starting offset but trust sizes reported by custom contexts. Failed writes can leave a partial prefix. Delimiter mode for str counts a delimiter byte even if none was present, so consumption can exceed input by one. Callers needing a terminator must check separately. Infallible Cread and Cwrite assume valid offsets and sufficient buffers. IOread and IOwrite use a fixed 256-byte scratch space with the supplied reader or writer. Larger types can panic. Bound type sizes, including stack arrays, and prefer fallible operations for untrusted data.

The no_std library compiled without features. The std unit suite passed 43 tests with two unused fixture warnings. My consumer checked unaligned signed i128 extremes and bit-preserving floats including NaN, bad offsets, invalid UTF-8, missing and present C terminators, missing delimiter consumption and rejection of a subsequent read, signed and unsigned LEB128 including overlong failures, and exact destructor counts for successful and incomplete arrays of a custom non-Copy type.

## scroll_derive 0.12.1

Archive SHA-256 `1783eabc414609e28a5ba76aee5ddd52199f7107a0b24c2e9746a1ecc34a683d`.

The proc macro src/lib.rs parses structs and generates named or indexed field access. Pread and Pwrite track a local offset, propagate errors via the scroll traits and support per-field context expressions. Arrays in generated writes iterate elements, and a borrowed slice uses unit context. SizeWith sums field sizes and multiplies literal array lengths by element sizes without checked arithmetic. IOread and IOwrite instead advance by Rust type sizes. The generated array reader creates an initialized array via conversion from zero before populating elements. There is no unsafe block in either the macro implementation or the emitted templates.

Use fixed layouts with representable sizes and compatible serialized and Rust widths for the infallible traits. Unsupported inputs such as unit structs or nonliteral array sizes in some derives can fail or panic at compile time. Context expressions are trusted source code, may be evaluated per element and can have effects. This review does not certify custom traits or the syn, quote and proc-macro2 dependencies.

I exercised all five derives on a struct containing ordinary, forced-big-endian and array fields. Byte expectations, slice and stream round trips passed for both endian contexts. I exercised a tuple struct, verified calculated sizes and checked fallible reads and writes at each shorter length with the read offset unchanged on failure.
