# Product dependency source review

`cargo vet check --locked` is a hard CI gate, separate from cargo-audit and
cargo-deny. The store combines published reviews, pinned third-party
snapshots and local source reviews. There are no exemptions or publisher-trust rules.

On 2026-09-30, 700 locked dependencies lack safe-to-deploy review coverage. Closing the gate
requires actual source reviews (including justified version deltas) or existing
trustworthy audit records. Zero known vulnerabilities does not certify source
review. Run `cargo vet regenerate imports` when intentionally updating imported
records, then `cargo vet check --locked` to verify exact version coverage.

## Reviewing evidence

Run `python3 scripts/verify_reviewed_import.py` with Python 3.11 or later
to verify the December snapshot and its locked records. See
[the selection notes](reviews/2026-12-23/README.md) for upstream provenance.
The [local review reports](reviews/2026-12-22/) describe individual versions,
delta baselines, tests and limitations. Entries attributed to Codex (AI)
are automated-agent reviews. They carry no human sign-off.

Use `cargo vet check --locked` for the current coverage gap. Snapshot
integrity checks alone do not establish coverage of the dependency graph.
