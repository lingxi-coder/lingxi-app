# Validation and evidence boundaries

Understand what documentation checks, consumer compilation, mock tests, provider calls and device acceptance actually prove.

<a id="levels"></a>

## Evidence levels

| Check | Proves | Requires separate acceptance |
| --- | --- | --- |
| Content/type/export checks | Bilingual coverage, routes, anchors, deterministic outputs and valid renderer contracts | Truth of every runtime capability |
| Compiler consumer examples | Declared dependencies and actual public type/method access | Model credentials, provider response or device backend |
| Mock runtime tests | Specific lifecycle, error and cancellation contracts without a real service | Native input, real service and production behavior |
| Live provider/device/package test | The tested target, identity and scenario | Untested platforms, models, parity or broad release readiness |

<a id="docs"></a>

## Handbook and source freshness

docs:check validates referenced working-tree sources, the API catalog and both language exports. docs:check:content validates saved content/baselines without requiring sibling SDK checkouts, suitable for documentation CI. Checks do not rewrite tracked files.

### Deterministic source/content checks

```sh
cd lingxi-app/apps/web
npm run docs:sync
npm run docs:check
npm run docs:check:content
npm run docs:examples -- --workspace ../../..
```

Verification method: Environment validation

<a id="consumers"></a>

## Verify the copied consumer

The example validator extracts marked Rust blocks from the handbook, tests supported standalone examples with their complete manifests and verifies SDK source identities. Isolated local overlays are explicit. A fixed Git installation example is verified against the fixed commit separately; compilation against a newer local SDK is not evidence for that Git revision.

compile and mock tags describe validation methods, not a claim that every environment has passed them. Read the validator report for actual pass, failure and prerequisite information.

<a id="parity"></a>

## Parity and dated reports

Native compatibility reports belong to specific versions, distributions, settings and fixtures. Byte-level protocol claims require raw native/runtime comparisons. Old design milestones, aggregate test counts and a green website build do not establish current platform or parity acceptance.

<a id="report"></a>

## Recording outcomes

1. Record the source revision and dirty-input fingerprint, target and feature set.
2. Separate compilation, mock execution, service calls, packaging and device evidence.
3. Retain failures and environment prerequisites; do not turn missing tooling into a passing claim.
4. Re-run the focused checks affected by subsequent source changes.

## Sources and documentation baseline

[Source repository](https://github.com/lingxi-coder/lingxi-app)

- [lingxi-app/.github/workflows/ci.yml](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/.github/workflows/ci.yml) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [lingxi-app/scripts/check-all.sh](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/scripts/check-all.sh) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [lingxi-app/.github/workflows/documentation.yml](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/.github/workflows/documentation.yml) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [lingxi-app/apps/web/scripts/sync-docs.mjs](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/apps/web/scripts/sync-docs.mjs) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [lingxi-app/apps/web/scripts/generate-handbook.ts](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/apps/web/scripts/generate-handbook.ts) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [lingxi-app/apps/web/scripts/generate-doc-baseline.py](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/apps/web/scripts/generate-doc-baseline.py) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [lingxi-app/apps/web/scripts/check-doc-examples.py](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/apps/web/scripts/check-doc-examples.py) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [lingxi-app/apps/web/examples/sdk_tools.py](https://github.com/lingxi-coder/lingxi-app/blob/0b0a42797dca6f4669b8fc0568575be158e1cd29/apps/web/examples/sdk_tools.py) — Committed source (0b0a42797dca6f4669b8fc0568575be158e1cd29)
- [harness-runtime/crates/runtime/tests/sdk_surface.rs](https://github.com/lingxi-coder/harness-runtime/blob/eadd0f8641f14b9087b0f521a766d0dc97f01795/crates/runtime/tests/sdk_surface.rs) — Committed source (eadd0f8641f14b9087b0f521a766d0dc97f01795)
- [llm-client/tests/downstream-docs/src/lib.rs](https://github.com/lingxi-coder/llm-client/blob/1f61bec550ffaca5960c353bc29243384d1433f9/tests/downstream-docs/src/lib.rs) — Committed source (1f61bec550ffaca5960c353bc29243384d1433f9)
- [mobile-linux-runtime/scripts/check-all.sh](https://github.com/lingxi-coder/mobile-linux-runtime/blob/455b198a945b67bbfff0f9dbdceb1b629fdeb3e5/scripts/check-all.sh) — Committed source (455b198a945b67bbfff0f9dbdceb1b629fdeb3e5)

- lingxi-app: HEAD 0b0a42797dca6f4669b8fc0568575be158e1cd29; Referenced input fingerprint sha256:9022dfa702e7e346387aab6c622f0480d7a81f88ba0cbe679c2a21a9bf40d5b1
- harness-runtime: HEAD eadd0f8641f14b9087b0f521a766d0dc97f01795; Referenced input fingerprint sha256:bfecfbb42d2d2d239e6534931af1a9e0079f14f682d98794f778f9ca7fe6c932; Product pin eadd0f8641f14b9087b0f521a766d0dc97f01795
- llm-client: HEAD 1f61bec550ffaca5960c353bc29243384d1433f9; Referenced input fingerprint sha256:d793df6a7bfc09f0447d0d3dcb714428c2ae05bc593225a79bae76d8d259e98b; Product pin 1f61bec550ffaca5960c353bc29243384d1433f9
- mobile-linux-runtime: HEAD 455b198a945b67bbfff0f9dbdceb1b629fdeb3e5; Referenced input fingerprint sha256:a61556f07637e5ac65fc8fcd57dd3bc8aa43a2e77bcc2ed169840baf75bf4a35; Product pin 455b198a945b67bbfff0f9dbdceb1b629fdeb3e5

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
