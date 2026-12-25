# Product dependency source review

`cargo vet check --locked` is a hard CI gate, separate from cargo-audit and
cargo-deny. The store combines published reviews, pinned third-party
snapshots, local source reviews and trusted publishers. Zero known
vulnerabilities does not certify source review.

## Versions without a review

On 2026-12-24, 283 locked versions had neither a review nor a trusted
publisher. `config.toml` lists them as exemptions. An exemption here means
"not reviewed yet". It is no judgement of the package, and the remarks in the
review reports still apply. The check passes for exactly these versions and
fails for every other one, so a new or updated package still needs a review.

The list may only get shorter. `scripts/check-curated-audits.py` compares it
with [the versions of that day](reviews/2026-12-24/unreviewed.txt) and rejects
every other entry. Closing a gap requires a source review (including justified
version deltas) or an existing trustworthy audit record.

Fifteen of the versions are forks and copies that Cargo takes from Git, so
their entries name a commit. When a pin in the root `Cargo.toml` moves, replace
the commit in `config.toml` as well. Some copies of harness-runtime have a
review in their README file there.

## Trusted publishers

The store trusts a publisher for a package only if Mozilla or the Bytecode
Alliance trusts the same publisher for the same package, and it copies the
dates of that entry. See [the entries and their origin](reviews/2026-12-24/trusted-publishers.md).

## Commands

With cargo-vet 0.10:

```sh
cargo vet check --locked
cargo vet inspect <package> <version>
# After an actual review. This also takes the version off the list above.
cargo vet certify <package> <version> --criteria safe-to-deploy
# Refresh the imported records.
cargo vet check
```

The imports lock file pins the imported evidence used by CI. Do not run
`cargo vet regenerate imports`: it drops pinned records that the script below
requires.

## Reviewing evidence

Run `python3 scripts/verify_reviewed_import.py` with Python 3.11 or later
to verify the December snapshot and its locked records. See
[the selection notes](reviews/2026-12-23/README.md) for upstream provenance.
The [local review reports](reviews/) describe individual versions, delta
baselines, tests and limitations. Entries attributed to Codex (AI) or
Claude (AI) are automated-agent reviews. They carry no human sign-off.

Use `cargo vet check --locked` for the current coverage gap. Snapshot
integrity checks alone do not establish coverage of the dependency graph.
