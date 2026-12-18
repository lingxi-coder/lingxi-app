# Source review of procedural macros

Codex (AI) performed a single review of the exact registry packages below. No second reviewer. The scope includes the normalized Cargo manifests and all shipped Rust sources. Neither crate has a build script. The macro support libraries, compiler, application inputs and expanded application code need separate assessment. Offline macOS ARM64 consumer probes used the locked archive hashes.

## asn1-rs-impl 0.2.0

SHA-256 `7b18050c2cd6fe86c3a76584ef5e0baf286d038cda203eb6223df2cc413565f7`.

Reviewed both procedural macros and the shipped tests. The OID path parses decimal u128 components, checks the absolute prefix, combines its bounded first pair and encodes subsequent groups in base 128 with seven-bit shifts. The integer path parses a u64 and drops high zero bytes. Both generate only arrays of numeric literals or diagnostics. There is no host I/O, unsafe code or direct interpolation of arbitrary tokens into the array. The absolute form rejects second components over 39 even for root 2. Integer zero expands to an empty array. Consumers must respect those literal conventions, including the distinction from a complete DER INTEGER encoding. Probes verified the shipped 1.2.840.113549 and 1234 examples, relative 128.127.0 and zero. Assessed safe-to-deploy for this package.

## wasm-bindgen-macro 0.2.122

SHA-256 `916151b09da36bd82f6615cbf3a419e2f0ba23a03c6160e8e92eb6bd4aa1dec6`.

Reviewed all four entry points and the comment-only worker.js doctest asset. Each entry converts token streams and delegates expansion to the exact 0.2.122 support dependency, passing back generated tokens or quoted diagnostics. The link error uses a typed String expression. The wrapper performs no filesystem, network, unsafe or process operations. A nondefault debug cfg prints generated code to compiler output, so builds handling private source must keep it off. The strict feature forwards to the support dependency. The host probe compiled a bound struct and impl and checked its getter. No browser execution was inferred. Assessed safe-to-deploy for the wrapper alone.

## substring 1.4.5

SHA-256 `42ee6433ecef213b2e72f587ef64a2f5943e7cd16fbd82dbe8bc07486c534c86`.

Reviewed the build script, library and inline tests. The script asks autocfg to emit the Rust 1.6 version condition. The unchecked slice is bounded by two successive nth calls on a single forward char_indices iterator. Both offsets are UTF-8 boundaries or the string length. Exhaustion leaves the iterator exhausted. The early return for end <= start makes end - start - 1 representable. The second offset cannot precede the first. Indices count scalar values, not grapheme clusters. A consumer compared against chars().skip().take() for 484 pairs across empty, ASCII, mixed Unicode and control strings, including usize::MAX. Assessed safe-to-deploy.
