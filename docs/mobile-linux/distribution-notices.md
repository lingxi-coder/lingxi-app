# Mobile Linux release notices and corresponding source

Run this offline check from the App checkout that produced the release. Supply one
package or both. Use Python 3.11+, Git, and the already installed Rust toolchain
and Cargo cache. Run separately for packages from different builds.

```sh
python3 scripts/mobile-linux/verify-distribution-notices.py \
  --evidence-dir "$RELEASE_EVIDENCE" --android "$FINAL_AAB" --ios "$FINAL_IPA"
```

The Android input can also be a dual-ABI APK. The iOS input is an exported
device IPA. A missing file, unresolved pin or mismatch exits nonzero. The check
does not need signing keys or store access. It does not publish, fetch dependencies,
unpack files to disk, execute the SDK's scripts or prepare missing evidence.

## Inputs and delivery record

Use a dedicated release directory outside the source checkouts. Supply regular,
nonempty files. Keep the reviewed record with the package in the release system.
The record itself needs an independent trust anchor, such as the signed release
attestation. A hash in an editable directory cannot authenticate its author.

| Relative path | Required evidence |
| --- | --- |
| `distribution.json` | The version 1 review record described below |
| `LICENSES/NOTICE.md` | Exact SDK `docs/mobile-linux/LICENSES/NOTICE.md` |
| `LICENSES/LICENSE`, `LICENSES/LICENSE-APACHE` | Original SDK license texts |
| `LICENSES/platform-pty-NOTICE` | SDK `crates/platform-pty/NOTICE` |
| `LICENSES/android-dependencies.txt` | Complete reviewed notices from the actual Android release dependency graph, including Gradle dependencies, for Android |
| `LICENSES/ios-dependencies.txt` | Complete reviewed notices from the actual iOS release dependency graph, for iOS |
| `licenses.json` | Approved product component inventory, described below |
| `sbom/mobile-linux.spdx.json` | Aggregate release SPDX 2.x inventory |
| `sbom/arm64-v8a/rootfs.spdx.json` | Exact active SDK arm64 toolchain input SBOM and Alpine package license list, required for either platform |
| `sbom/x86_64/rootfs.spdx.json` | Same for x86_64 when checking Android |
| `ios/native-support-manifest.json` | iOS device Release build output under `apps/ios/native/build/mobile-linux-sdk/` |
| `ios/archive-verification.json` | Toolchain conversion receipt under `apps/ios/native/build/linux-runtime/openminis/`. Preserve it at the producer before CI transfers the app inputs |
| `SOURCE-OFFER.md` or `source.zip` | Reviewed corresponding-source delivery, as below |

Set `distribution.json` field `schema_version` to the integer 1. Record
`android_sha256` and/or `ios_sha256` over the actual final package bytes. Use
lowercase hex SHA-256 throughout. In its `files` object map the following relative
paths to their reviewed digests.

- `licenses.json` and `sbom/mobile-linux.spdx.json`
- The dependency notice file for each platform being checked
- Both `ios/` records when checking iOS

The remaining notice and rootfs files are compared directly with the locked SDK.
The separate `source` object records `kind`, `sha256` and the offer URL if applicable.
Do not edit an approval record to make it match changed release inputs. Repeat the
review on the replacement package and retain the new record.

## Component and package checks

The checker uses `cargo metadata --locked --offline --all-features` with the host
source inspectors. It requires the pinned Git identities for Harness and the SDK
and checks their HEAD and tracked changes. The App revision is the current HEAD.
Run from a clean release tree. The checkout provenance and signing checks for the
App remain separate.

Use the product `licenses.json` schema with `schema_version` 1, `status` set to
`approved` by the reviewer and a `components` array of unique `id` and `license`
pairs. Include `typescript-native` using the active SDK toolchain license.
For the following IDs, use the same IDs as SPDX package `name`, provide the
matching `licenseDeclared`, and use these `versionInfo` values.

| Component ID | Version |
| --- | --- |
| `lingxi-app`, `harness-runtime`, `mobile-linux-runtime` | Exact respective Git commits |
| `alpine-rootfs` | SDK `docs/toolchains/runtime-pins.json` field `rootfs_version` |
| `openminis` | SDK OpenMinis commit |
| `proot` and `talloc` for Android | SDK `docs/android/native-pins.json` component commit and version respectively |
| `ish`, `libapps`, `libarchive` for iOS | SDK `native/ios/sources.json` source revisions |

Keep each package's original license. Record the reviewed combined GPLv3
distribution decision in `lingxi-app`'s `licenseConcluded` per the
[release contract](README.md). Supply all other shipped
components and notices in the actual inventories. The tool checks the listed
component subset and compares each rootfs package name, version and license to
the SDK release manifest. It does not audit the full dependency graph.

The Android package must contain the SDK notice, the exact GPL 2 and 3 texts,
the LGPL 3 text and talloc attribution under `assets/mobile-linux/licenses/`
(with `base/` in an AAB). Its SDK identity, native build provenance, active pins,
both rootfs archives, manifests, APK closures, locks and SPDX files are checked.
The iOS package must carry the five SDK originals under `MobileLinuxLicenses/`,
including `iSH-LICENSE.md` and `iSH-LICENSE.IOS`. The checker compares them to
the device native build inventory and checks the embedded runtime manifest and
fakefs ZIP digest against the recorded conversion inputs. The ARM64 SBOM
describes the source toolchain image. Validate the converted filesystem and any
additional packages separately.

## Corresponding source and review

Choose the reviewed delivery method for this release.

- **Offer.** Set `source.kind` to `offer`, `source.sha256` to the digest of
  `SOURCE-OFFER.md` and `source.url` to its HTTPS delivery URL. Include the URL
  and all applicable version values above in the offer. The reviewer must confirm
  access, availability over time, terms and completeness. The offline check does
  not contact the URL.
- **Archive.** Set `source.kind` to `archive` and `source.sha256` to the digest of
  `source.zip`. Include the full source trees under `lingxi-app/`, `harness-runtime/`
  and `mobile-linux-runtime/`. Preserve the SDK patches, build inputs and the
  appropriate original source archives under `upstream/`. Use the pinned
  `git archive --format=tar` outputs `openminis.tar`, Android `proot.tar`, and
  iOS `ish.tar`, `libapps.tar`, `libarchive.tar` without a directory prefix.
  Include the pinned Android `talloc.tar.gz`. Include the corresponding Alpine
  package sources, patches, other dependencies and build instructions. The tool
  samples manifests and Rust entry points, verifies SDK-pinned native files and
  patch digests, compares Android upstream hashes and checks iOS tar revision
  metadata and original licenses against the native inventory.

The check establishes consistency of the selected files. Release owners still
need to verify the exact build, all source and notice coverage, access by users
of each distribution channel, and legal review of licensing and store terms.
A passing fixture, a historical authorization file or a passing check alone
does not establish distribution rights.
