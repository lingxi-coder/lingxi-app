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

- [lingxi-app/.github/workflows/ci.yml](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/.github/workflows/ci.yml) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/scripts/check-all.sh](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/scripts/check-all.sh) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/.github/workflows/documentation.yml](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/.github/workflows/documentation.yml) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/scripts/sync-docs.mjs](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/scripts/sync-docs.mjs) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/scripts/generate-handbook.ts](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/scripts/generate-handbook.ts) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/scripts/generate-doc-baseline.py](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/scripts/generate-doc-baseline.py) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/scripts/check-doc-examples.py](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/scripts/check-doc-examples.py) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [lingxi-app/apps/web/examples/sdk_tools.py](https://github.com/lingxi-coder/lingxi-app/blob/ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d/apps/web/examples/sdk_tools.py) — Committed source (ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d)
- [harness-runtime/crates/runtime/tests/sdk_surface.rs](https://github.com/lingxi-coder/harness-runtime/blob/004a70245f7dc0ecbd60bf5fee252d837f02aaa3/crates/runtime/tests/sdk_surface.rs) — Committed source (004a70245f7dc0ecbd60bf5fee252d837f02aaa3)
- [llm-client/tests/downstream-docs/src/lib.rs](https://github.com/lingxi-coder/llm-client/blob/9e6bf2f9cb5293623746f5bc2dd022cbec5776b5/tests/downstream-docs/src/lib.rs) — Committed source (9e6bf2f9cb5293623746f5bc2dd022cbec5776b5)
- [mobile-linux-runtime/scripts/check-all.sh](https://github.com/lingxi-coder/mobile-linux-runtime/blob/e3aa9fae09eabcb49ceec11fb077280cfb3e88b1/scripts/check-all.sh) — Committed source (e3aa9fae09eabcb49ceec11fb077280cfb3e88b1)

- lingxi-app: HEAD ae4296f1a6d4e38421f56e7a7dd82303dfbe4a8d; Referenced input fingerprint sha256:ba8fc2376a02120c5ddbdb705eeab6d7b527b5bbccaf76e76150dc7d58aed9d8
- harness-runtime: HEAD 004a70245f7dc0ecbd60bf5fee252d837f02aaa3; Referenced input fingerprint sha256:abf37c4a68c7b2e21eb3172ec5c7522369b8153235a2b6ee36314a9a7eabad5b; Product pin 004a70245f7dc0ecbd60bf5fee252d837f02aaa3
- llm-client: HEAD 9e6bf2f9cb5293623746f5bc2dd022cbec5776b5; Referenced input fingerprint sha256:943abca75dcdd980331889eb85a5c37bb2dfaa53e3d735e297dddc98fd93a523; Product pin 9e6bf2f9cb5293623746f5bc2dd022cbec5776b5
- mobile-linux-runtime: HEAD e3aa9fae09eabcb49ceec11fb077280cfb3e88b1; Referenced input fingerprint sha256:9189201a5576752d7ae338640bb04c2cff45f29fbdce87318940ae7ac4d7c245; Product pin e3aa9fae09eabcb49ceec11fb077280cfb3e88b1

<!-- Generated from apps/web/src/data/docs. Do not edit this file directly. -->
