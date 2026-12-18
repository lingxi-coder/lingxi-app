# strum 0.28.0

Single source review by Codex (AI). Registry SHA-256 `9628de9b8791db39ceda2b119bbe13134770b56c138ec1d3af810d045c04f9bd` checked against the App lock.

Reviewed the normalized Cargo manifest and both Rust files. No build script. The library defines trait contracts for iteration, discriminants, variant metadata, messages and properties. Its concrete error has one variant with static display text. The additional attributes module is documentation. The declarative macro emits documentation re-exports. The optional derive and phf features forward to separate packages. There is no unsafe code, system I/O or input-dependent allocation in the library implementation.

An offline macOS ARM64 consumer using derive checked reverse enumeration, variant count, parsing success and failure, and the error message. Assessed safe-to-deploy for strum itself. This record does not certify strum_macros, phf or downstream trait implementations.
