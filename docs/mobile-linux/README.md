# MobileLinux release contract

Use [the distribution evidence check](distribution-notices.md) on each final mobile package.
[RC3 build instructions](build-from-release.md) document an earlier release. The current
Cargo-locked SDK selects Alpine `3.24.2-user3`. Resolve the SDK and its
`docs/toolchains/runtime-pins.json` again whenever Cargo pins change.

LingXi's Android or iOS combined distribution is GPLv3 when it includes the
OpenMinis-derived shell, PRoot, PTY bridge, or Alpine rootfs integration.
Original MIT and Apache-2.0 components retain their notices.

Native sources and toolchains belong to the Cargo-locked mobile Linux SDK. See
[RUNTIME-SOURCE-CONTRACT.md](RUNTIME-SOURCE-CONTRACT.md) for its resolver,
artifact ownership and validation. The inherited component baseline includes:

- OpenMinis `9cf3a855fecd27bb5735b84cacbd56852a3ab8dd`
- OpenMinis PRoot fork `8cf13e997cdc9472997aae19df8050c073c9a86c`
- talloc 2.4.2
- Active SDK rootfs: Alpine `3.24.2-user3` with Android arm64-v8a/x86_64 toolchain images and an iOS arm64 fakefs conversion of the ARM64 toolchain image

Android keeps one distribution dimension:

- `play` maps to **Store** and compiles out policy-sensitive high-risk offloads.
- `direct` maps to **Full** and compiles the complete permission-gated surface.

Both Android distributions use the PRoot MobileLinux runtime for Agent shell
commands and terminal sessions. A missing rootfs or unavailable runtime is
reported explicitly; there is no Android host-shell fallback.

## iOS (iSH ARM64)

iOS device builds use the pinned OpenMinis iSH ARM64 source and Alpine aarch64
fakefs rootfs. `apps/ios/native/scripts/build-linux-runtime.sh` reconstructs all
native-support framework and rootfs through the locked SDK; simulator slices
compile the same API and report unavailable without linking the iSH kernel.
The runtime is in-process Linux userspace emulation, not a Linux kernel or a
security boundary. Isolation remains the iOS app sandbox plus explicit fakefs
bind mounts. Release artifacts must include iSH's GPLv3 text, `LICENSE.IOS`,
the Alpine package notices/SBOM, and corresponding source for the exact pins.

Build and verification entrypoints:

```text
apps/android/native/scripts/verify-mobile-linux-pins.sh
apps/android/native/scripts/build-mobile-linux-native.sh --variant play
apps/android/native/scripts/build-mobile-linux-native.sh --variant direct
apps/android/native/scripts/verify-mobile-linux-native.sh --variant <play|direct>
apps/android/native/scripts/stage-mobile-linux-assets.sh --variant <play|direct> --input <evidence> --apk-dir <closure>
```

Native and rootfs outputs are generated under gitignored build/output
directories. Reference-tree `.so`, loader, and rootfs binaries are never copied
into a product artifact. `build-mobile-linux-native.sh` reconstructs PRoot,
its unbundled loader and network-policy launcher from pinned SDK source, then
builds the product UniFFI library for both supported ABIs.

A release evidence directory contains, per ABI:

```text
<abi>/<rootfs archive named by rootfs-manifest.json>
<abi>/rootfs-manifest.json
<abi>/rootfs-build.lock.json
<abi>/rootfs.spdx.json
<abi>/executable-allowlist.json
<abi>/apk-closure.json
<abi>/producer-inputs.json
<abi>/interpreter-alias-transformations.json
```

The Cargo-locked SDK is the source of rootfs archive identities. Its
`docs/toolchains/runtime-pins.json` selects `3.24.2-user3`, and the per-ABI
`docs/mobile-linux/releases/3.24.2-user3/<abi>/rootfs-manifest.json` records the
archive's exact size, SHA-256 and immutable file inventory. The source minirootfs
hash is a separate input identity.

The host file `scripts/lib/mobile-linux-rootfs-release.json` selects the release tag.
`fetch-sdk-rootfs.py` checks downloaded archive bytes against the locked SDK,
and staging compares all supplied evidence to those committed records.
The SDK validates lock, archive policy, inventory and original APK/source closure.

The [release preparation script](../../scripts/mobile-linux/prepare-sdk-release.py)
can rebuild Android support from the locked SDK if the published Maven bundle lags.
The published SDK manifest currently pins `43382a20`, while Cargo pins `455b198a`.
Do not use those prebuilt iOS resources for this revision. Build iOS support and the
toolchain image from the locked SDK via `apps/ios/native/scripts/build-linux-runtime.sh`.

Android archives are stored as
`rootfs.tar.gz.bin` to retain exact gzip bytes through asset merging. The final
APK verifier checks the packaged assets and native-support closure.
Keep the native manifests and the iOS archive verification receipt with the
candidate. The [distribution checklist](distribution-notices.md) details the
additional release evidence, including corresponding source.

Release deliverables must also include:

- `LICENSES/NOTICE.md` and the exact GPL/LGPL texts;
- `sbom/mobile-linux.spdx.json` plus the generated per-rootfs SBOM;
- complete corresponding source or a durable corresponding-source offer;
- all Android/Gradle dependency notices and the Alpine package-license list.

The former authorization documents remain as historical migration records.
The distribution choice is now GPLv3; they are no longer a substitute for the
source, notice, and SBOM release gates described above.
