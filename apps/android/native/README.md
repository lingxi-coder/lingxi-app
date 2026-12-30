# 灵犀 (LingXi) — Android client

Current SDK/rootfs release and clean-machine build steps: [build from RC3](../../../docs/mobile-linux/build-from-release.md).

The Android app uses Jetpack Compose and Material 3. Local conversations use
the Rust engine through generated UniFFI bindings. Remote conversations use
the selected desktop. Signed-in features such as Teams and Inbox contact
network services.

| Distribution | Release application ID | Debug application ID |
|---|---|---|
| Play | `com.lingxi.code` | `com.lingxi.code.debug` |
| Direct | `com.lingxi.code.direct` | `com.lingxi.code.direct.debug` |

For isolated Inbox acceptance, build `:app:assemblePlayDebug -PlingxiInboxQa=true`.
This uses the registered Firebase app `com.lingxi.code.inboxqa.debug`, labelled
`LingXi Inbox QA`, with separate app data. Release variants are disabled in this
mode. Use disposable accounts; installing the QA package does not require
uninstalling, clearing, or signing out of the normal app.

## Surfaces

The drawer opens separate Chat and Code session lists, Teams, Friends, Bots,
scheduled tasks, notifications and settings. The conversation surface handles
streamed responses, model selection, attachments and voice input.

The DataStore-backed `AppearanceStore` persists theme and accent choices.
See `theme/DesignTokens.kt` for the Android palette and typography.

## Requirements

| Tool | Version |
|---|---|
| JDK | 17 |
| Python | 3.11+ as `python3` for SDK source resolution and test fixtures |
| Gradle | 9.6.1 (via the checked-in wrapper — use `./gradlew`) |
| Android Gradle Plugin | 9.4.1 |
| Kotlin | 2.4.21 |
| compileSdk / targetSdk | 37 / 36 |
| minSdk | 29 |

The Android SDK location is read from `local.properties`
(`sdk.dir=$ANDROID_HOME`). That file is environment-specific and is **not**
checked in; create it if it is missing:

```bash
echo "sdk.dir=$ANDROID_HOME" > local.properties
```

## Build

All commands run from `apps/android/native/`.

On a fresh checkout or after an FFI change, build the native payload and
regenerate the Kotlin bindings for the distribution you are testing. A stale
binding can cause unresolved Kotlin methods even in device-free unit tests.
Use `--variant direct` for Direct or `--variant both` to prepare both builds.

```bash
bash scripts/build-mobile-linux-native.sh --variant play
# Assemble a Play debug APK.
./gradlew :app:assemblePlayDebug
```

### Public release checks

Use `:app:bundlePlayRelease` for Play. The build requires the ignored
`.signing/release-signing.properties` PKCS12 configuration, a production
`app/google-services.json` with the Android and web OAuth clients, and
`apps/web/public/.well-known/assetlinks.json` matching the distribution
certificate. Remove source-set Firebase overrides from the production checkout.
Pass the following Gradle project properties, without placing private keys or
passwords on the command line.

- `lingxiVersionName` and `lingxiVersionCode` identify the actual release.
- `lingxiPreviousVersionCode` is the maximum already uploaded code for this
  package, or `0` for a verified first upload.
- `lingxiPlaySigningCertificate` points to the public Play App Signing DER/PEM
  certificate for Play. Direct uses its local signing certificate.

`:app:verifyPlayReleaseIdentity` and `:app:verifyDirectReleaseIdentity` run
without building the native payload. Packaging also checks the merged manifest.
Confirm the same results on a signed bundle and delivered splits before upload.
Dataset QA remains confined to a separate Stage APK. Internal builds bypass the
production consent UI for automation and cannot send production safety reports.

## Run

### Android Studio
1. Open the `apps/android/native/` folder in Android Studio (Giraffe or newer).
2. Let Gradle sync, then select the `app` run configuration.
3. Choose a device/emulator (API 29+) and press Run.

### Command line (emulator or device)
```bash
# Start an emulator (or plug in a device with USB debugging), then:
./gradlew :app:installPlayDebug
adb shell am start -n com.lingxi.code.debug/com.lingxi.code.MainActivity
```

## Tests

### JVM unit tests — the CI gate (device-free)

The headless CI gate is **both distribution variants' assemble and unit-test
tasks**. The flavor dimension makes the abbreviated `assembleDebug` and
`testDebugUnitTest` task names ambiguous, so use the explicit variant names.
These JVM tests cover session ownership, network recovery, notifications,
draft persistence, settings and rendering models.

```bash
./gradlew :app:assembleDirectDebug :app:assemblePlayDebug \
  :app:testDirectDebugUnitTest :app:testPlayDebugUnitTest
```

For a focused Direct regression run covering reconnects, push notifications
and remote drafts, select the relevant test classes.

```bash
./gradlew :app:testDirectDebugUnitTest \
  --tests 'com.lingxi.code.push.FirestoreRecoveryTest' \
  --tests 'com.lingxi.code.inbox.NotificationsPerformanceTest' \
  --tests 'com.lingxi.code.remote.RemoteSessionHolderTest'
```

HTML reports: `app/build/reports/tests/testDirectDebugUnitTest/index.html` and
`app/build/reports/tests/testPlayDebugUnitTest/index.html`.

### Instrumented Compose UI tests

The Compose UI tests in `app/src/androidTest/` run on a **connected device
or running emulator**. Select the distribution matching the native payload.

```bash
# With an emulator/device connected:
./gradlew :app:connectedPlayDebugAndroidTest
# Direct distribution
./gradlew :app:connectedDirectDebugAndroidTest
```

`AppFlowUiTest` checks production drawer destinations, back navigation,
project recovery and composer visibility when the keyboard opens.

Icon-only affordances are tagged via `components/UiTags.kt`; everything else is
found by its visible label.

## Module layout

```
app/src/main/java/com/lingxi/code/
  MainActivity.kt        single Activity host (edge-to-edge, theme wiring)
  RootScreen.kt          ModalNavigationDrawer + conversation + voice overlay
  components/            shared UI atoms (icons, toggle, pill, UiTags)
  conversation/          ChatScreen, composer, message bubbles, ConversationSource seam
  drawer/                session home and recent sessions
  model/                 domain models and session catalog
  inbox/                 message state, notification receipts and draft storage
  remote/                remote desktop connections and sessions
  teams/                 team membership and conversation state
  settings/              settings NavHost, pages, and the SettingsStore
  theme/                 DesignTokens (oklch→sRGB), Theme, AppearanceStore
  voice/                 immersive voice-flow overlay + hold gesture
app/src/test/            JVM unit tests (CI gate)
app/src/androidTest/     instrumented Compose UI tests (need an emulator)
```

## Localization

UI copy comes from [`resources/translations/`](../../../resources/translations/README.md), not
from hand-edited `res/values*/strings.xml` — those are generated by
`resources/translations/generate.py` from the canonical `*.json` locale files
and get overwritten on every run. To add or change a string, edit the JSON
source and regenerate; see that README for extraction conventions
(placeholder formats, what NOT to extract, how a plain `ViewModel`/callback
with no `Context` reaches localized text via the
`ConversationStrings`/`DefaultConversationStrings`-style resolver seam).
`theme/AppLanguageStore.kt` owns the persisted app-language override and the
`attachBaseContext` locale wrap.
