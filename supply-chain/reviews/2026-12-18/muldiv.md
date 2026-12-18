# muldiv 1.0.1

Single source review by Codex (AI). Registry SHA-256 `956787520e75e9bd233246045d19f42fb73242759cc57fba9611d940ae96d4b0` matched the App lockfile.

Reviewed the normalized manifest and sole Rust file including the implementation and test macros. The no_std library has no runtime dependencies, build script, unsafe code or I/O. Unsigned inputs widen to twice their width before multiplication. Even with the ceiling adjustment the numerator is bounded by (2^n - 1)^2 + 2^n - 2, below 2^(2n). Signed paths handle the minimum value as an unsigned magnitude, reverse floor and ceiling for negative results, and check representability before narrowing. Rounding uses nearest with ties away from zero. Zero denominators panic by contract and must be excluded by callers. Results outside the output range return None.

An independent offline consumer compared floor, ceiling and rounding against floating-point reference results for all 33,423,360 signed and unsigned 8-bit input triples with a nonzero divisor. It also checked 64-bit boundary and overflow cases and the zero-divisor panic. All four tests passed. Assessed safe-to-deploy for the documented arithmetic API.
