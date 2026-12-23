# App build helper source review, 2026-12-22

Codex (AI), single reviewer. For each published version I compared the archive SHA-256 to the App lock, confirmed regular files only, and checked the full file list and bytes against the local extracted source except Cargo's .cargo-ok. I inspected the active Cargo configuration and library code, including feature gates. There is no active build script or unsafe Rust in any of these libraries. I judge each safe-to-deploy as a helper for ordinary bounded, developer-controlled build inputs under the limitations below. This is not approval for processing unrestricted remote input. I ran independent Cargo consumers offline on macOS ARM64 with rustc 1.98.1. I did not audit development tooling, other packages, consumers or the compiler here.

## derive_more 2.1.1

Archive SHA-256 `d751e9e49156b02b44f9c1815bcb94b984cdcc4396ecc32521c739452808b134`.

I read src/lib.rs and the add, as, as_dyn_error, cmp, convert, fmt, ops, str and try_unwrap modules. This is a facade, with derive expansion performed by the exact-version derive_more-impl dependency. The crate conditionally re-exports traits and derive names, includes a packaged README in documentation under selected features and rejects builds with no derive selected. Its internal helpers enforce Eq through a marker, forward error references with lifetime bounds and obtain shared and mutable references by identity or AsRef and AsMut. Raw pointer types only mark conversion types in PhantomData. No pointer dereference or transmutation. The formatting helper propagates write failures and indents split lines. Error values can own the original input and formatting can expose that input via Debug. There is no independent runtime I/O or initialization. I exercised the full feature with conversion, shared and mutable access, compact and pretty debug formatting, display, addition, and mismatched and unit enum operation errors. The separate macro implementation and consumer-defined traits require their own assessment.

## cargo-platform 0.3.3

Archive SHA-256 `dd0061da739915fae12ea00e16397555ed4371a6bb285431aab930f61b0aa4ba`.

I read src/lib.rs, cfg.rs and error.rs. The tokenizer uses character byte offsets, ASCII identifier rules and quoted strings without escape processing. The parser accepts named targets or nested cfg expressions with predicates, boolean literals and all, any or not. It checks required punctuation and unused tails, returning errors that include original input. Matching is pure and warnings are appended to a caller-provided vector. Paths in warning text are displayed without opening them. Serialization uses the display form and deserialization parses a string. There is no subprocess execution. Keep expression depth and length bounded as parsing, traversal and dropping deeply nested structures can exhaust resources. The accepted name syntax is broader than an installed target list. Equality and hashing of identifiers ignore the raw marker, while derived ordering includes it. Avoid mixing raw and equivalent plain names as ordered keys.

I checked a nested expression with a trailing comma against matching and empty sets, key matching, JSON round trip, named-target lookup, warnings for test and feature predicates, malformed strings and identifiers, invalid target syntax and the raw versus plain ordering difference.

## convert_case 0.10.0

Archive SHA-256 `633458d4ef8c78b72454de2d54fd6ab2e60f9e02be22f3c6104cdc8a4e0fceb9`.

I read src/lib.rs, boundary.rs, case.rs, converter.rs and pattern.rs. The no_std library allocates grapheme offsets and borrowed clusters, checks empty input before indexing, then splits into slices using offsets from unicode-segmentation. Built-in delimiters consume one grapheme and case or digit transitions split before the next one without consuming it. The built-in acronym rule uses three clusters. Patterns perform Unicode case mapping on words, with a first-scalar special case for capitalization, before joining. The macros resolve through the convert_case name at the call site. No file, environment or process access.

Only use trusted non-overlapping boundary descriptions with correct grapheme offsets. The custom API does not check offset arithmetic or reject overlapping matches, which can panic when slicing. In particular delim_boundary joins suffixes repeatedly and uses a byte length as a grapheme count. I would restrict that helper to single ASCII delimiters. Case conversions can expand, conflate distinct strings or depend on segmentation, so they should not define identity for authorization. I checked default acronym and digit splits, a snake to camel macro conversion, German uppercase expansion, preserved Chinese text and selected digit boundaries, then exercised all enumerated case styles on empty, punctuation, combining, emoji and mixed-script examples.
