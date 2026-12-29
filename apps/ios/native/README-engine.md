# iOS in-process engine

The app calls the shared engine through generated UniFFI Swift bindings. `MobileEngineHandle.submit` delivers `ClientEvent` values through `IosEventListener`; account management uses `providerAccountsSnapshot` and `providerAccountCommand` on the same handle.

## Build matching bindings and native libraries

Use macOS with Xcode 27+, XcodeGen, the repository Rust toolchain and its iOS targets. Supply the official pinned GStreamer SDK through `LINGXI_GSTREAMER_SDK_IOS`; see [the SDK instructions](../../../scripts/ci/GSTREAMER_SDK.md). The build also verifies the Cargo-locked Mobile Linux native support and rootfs.

From `apps/ios/native`:

```sh
scripts/build-xcframework.sh
scripts/install-sherpa-runtime.sh
xcodegen generate
```

`Generated/` and `Frameworks/LingxiCodeFFI.xcframework` are ignored build outputs. Regenerate both when the Rust FFI or shared protocol changes. The default build contains ARM64 device and ARM64/x86_64 simulator slices. `LINGXI_ARM64_DEVICE_SIM_ONLY=1` builds both Apple Silicon execution targets for local verification; `LINGXI_SIM_ARM64_ONLY=1` produces a simulator-only artifact unsuitable for device delivery.

A simulator app also needs the bundled rootfs. The `--simulator-only` option of `build-linux-runtime.sh` stages native stubs only. For a clean Apple Silicon simulator build with the locked ARM64 toolchain archive, use the following sequence in place of the first command above. Then install the speech runtime and generate the Xcode project.

```sh
scripts/build-linux-runtime.sh --rootfs-archive "${LINGXI_IOS_ROOTFS_ARCHIVE:?set the pinned ARM64 archive path}"
scripts/verify-linux-runtime.sh
LINGXI_SIM_ARM64_ONLY=1 LINGXI_REUSE_STAGED_LINUX_RUNTIME=1 scripts/build-xcframework.sh
```

The script combines generated namespace module maps, deduplicates shared Swift scaffolding and initializes callback registration. These transformations preserve the generated ABI. To stage a complete pair before replacing the app inputs, set `LINGXI_GENERATED_DIR` and `LINGXI_FRAMEWORKS_DIR` to isolated output directories.

## Configure accounts

Configure Provider definitions and enabled model bindings in Settings, then add independent API key or supported OAuth accounts under that Provider. iOS OAuth uses a device code: open the verification page, approve the code and let the account-bound Host flow finish. Credentials go through the native secure-storage interface; the app does not obtain LLM credentials from environment variables.

The Host owns account priority, availability and model permissions. Swift displays the metadata-only `modelAvailability` projection. Discovery marks access unverified; successful model use confirms access. A model-specific denial affects that account/model pair. It does not authorize metered API billing for an OAuth account.

To validate a real model call, add an account through Settings and send a prompt using an eligible model. Never embed credentials in source, build arguments or test logs.

## Run native tests

Set `SIM` to the UUID of a dedicated simulator. From `apps/ios/native`, use the same two unit-host flags as the regression runner. The example builds once and exercises the in-process callback and cold resume without credentials.

```sh
DD="$(mktemp -d)"
DEST="platform=iOS Simulator,id=${SIM:?set SIM to an isolated simulator UUID}"
xcodebuild -project LingxiCode.xcodeproj -scheme LingxiCode -configuration StoreDebug \
  -derivedDataPath "$DD" -destination "$DEST" build-for-testing
TEST_RUNNER_LINGXI_ISOLATED_SIM_TEST=1 TEST_RUNNER_NATIVE_UNIT_HOST=1 \
  xcodebuild -xctestrun "$DD"/Build/Products/LingxiCode_*.xctestrun \
  -destination "$DEST" -parallel-testing-enabled NO test-without-building \
  -only-testing:LingxiCodeTests/EngineRoundtripTests/testKeylessSendPromptDeliversTerminalEvent \
  -only-testing:LingxiCodeTests/EngineRoundtripTests/testSharedKernelColdResumeRetainsHostBackedGuestWorkspaceAndTranscript
```

Scope both variables to the unit-test invocation. They prevent the default conversation from claiming the process kernel before the fixture and keep the real FFI available. UI tests need the normal app root. For a combined run, follow [the CI runner](../../../scripts/tests/run_goal_mobile_ci.py) and set `LINGXI_ISOLATED_SIM_TEST` and `NATIVE_UNIT_HOST` only in the `LingxiCodeTests` environment of a separate `.xctestrun` file.

The SDK permits one immutable kernel/rootfs configuration per app process. Run each filesystem-dependent positive method (`NativeSettingsEngineRoundtripTests/testKeylessLayerWritesReadBackAndSurviveEngineRebuild` and `NativeAdminEngineRoundtripTests/testKeylessAdminCatalogsAndCorrelatedHookValidationReturnThroughNativeCallbacks`) in a separate fresh `test-without-building` invocation with both unit-host flags. Keep every positive assertion; an unavailable simulator kernel does not prevent verified host-path translation.

`ProviderAccountsNativeUITests` launches the actual app with the host UI flag explicitly disabled and checks synthetic account creation, disabling, persistence after restart and deletion. It never invokes the account-test or prompt-send actions. Run this UI case with normal simulator signing (`CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-`); its real system Keychain requires the application entitlement packaging that unsigned source-only tests omit.

`ProviderAccountRepositoryTests` covers device-code flow, priority, model projections, stale responses and read-only recovery. `SecureStorageReplacementTests` covers isolated secure-storage replacement and real FFI account persistence/model projection with synthetic credentials. `NativeSettingsEngineRoundtripTests` checks empty-account startup and settings persistence. `EngineRoundtripTests` checks terminal events from an unconfigured model turn; it does not establish successful upstream authentication or inference.

Native test results require freshly matched bindings and libraries. Isolated Swift source tests do not establish native ABI or device acceptance. Real OAuth approval and physical-device acceptance are separate checks.
