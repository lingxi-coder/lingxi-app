# Desktop update reminders

Packaged Desktop checks `https://lingxios.net/desktop-updates.json` 20 seconds
after launch and every six hours. Waking from sleep also checks when the last
attempt was at least six hours ago. Development runs do not poll the network.
The URL is configured in `config/product-config.json`.

A newer stable version with an exact `process.platform` / `process.arch` match
shows a blue download button at the bottom of the navigation rail. Opening it
shows the installed and available versions. Download opens the package URL in
the user's default browser. Installation remains manual for the existing
ZIP / tar.gz distribution. Nothing quits the app or interrupts active tasks.
“Remind me tomorrow” hides that version for 24 hours, including across restarts;
a newer version can still appear. Closing the popover keeps the button visible.
Network and malformed-manifest failures are recorded in Desktop diagnostics
without presenting an error popup or clearing a previously discovered update.

## Direct distribution candidates

Run the commands below from `apps/electron` on a clean native release host.
Use the same approved App commit, locked dependencies, pinned Harness source,
portable SDK and stable three-part Desktop version on every host. Retain the
commit, build logs, platform, architecture, version, final SHA-256 file and
build metadata together. Direct builds reject mock credentials, development
channels, runtime overrides, validation builds and reused sidecars.

The generic `package:desktop` matrix produces test artifacts. Its macOS
jobs use mock credentials and ad hoc signing. The Flare wrapper defaults to
Apple Development and the isolated development namespace. Only a successful
direct command with matching final metadata (`distribution` equal to
`direct`) and a fresh hash qualifies for installation testing. Discard all
intermediate ZIPs and pending metadata after any failure. Use separate clean
workspaces for test and release builds because they can share output paths.

### macOS arm64 and x64

Build and test each architecture on matching hardware with native Node,
Rust, Swift, Electron and Bun tools. The wrapper rejects translated Intel
processes on Apple silicon. The requested CPU slice must be present in
the signed binaries, including the Broker, Audio Helper and Crashlytics.

Keep the Flare wrapper for both development and release. Production selects
the single valid Developer ID Application identity for Flare App, Inc.
(`AZ4AX7J833`) by certificate hash. Set the absolute paths of the Desktop,
Broker and Audio Helper Developer ID profiles in
`LINGXI_MAC_PROVISIONING_PROFILE`, `LINGXI_MAC_BROKER_PROVISIONING_PROFILE`
and `LINGXI_MAC_AUDIO_PROVISIONING_PROFILE`. They must authorize the matching
production IDs, all devices and that signing certificate without debugging.
There is no development registration fallback on this channel. Configure
`LINGXI_MAC_NOTARY_PROFILE` with an existing notarytool Keychain profile
name. Keep credentials and profiles outside source control.

```sh
npm run package:mac:flare -- --channel production --print-config
npm run package:mac:flare -- --channel production --check
```

The first command prints configuration without consulting signing assets.
The second checks local tools, identity and profiles. It does not test
notary authentication. On a release host authorized to sign and submit to
Apple, run `npm run package:mac:flare -- --channel production --notarize`.
The wrapper retains release path remapping, inside-out signing and
`verify:package` static and runtime checks. It checks nested signatures,
Hardened Runtime, secure timestamps and restricted entitlements, submits
the verified ZIP to Apple, requires acceptance, staples the app and builds
a fresh ZIP. The extracted final copy must match staging and pass signature,
ticket and Gatekeeper checks. Use the final hash and submission ID from
`build-metadata.json` in the versioned app container.

Production smoke and credential stability checks require an operator on
an isolated test Mac user account. They use the production Keychain namespace
and a fresh app profile. The verifier waits up to five minutes for the
operator to review the native terms before starting the renderer checks.
Keep the app focused to review the separate AI disclosure for the test
provider on loopback. Declining or timing out stops verification. The
verifier never responds to the dialogs or supplies a consent record.

Confirm a quarantined browser download launches on a clean Mac, including
offline ticket validation. Exercise production Broker storage and upgrades,
voice permissions, IM automation, native modules, helpers and quit cleanup.
Collect independent acceptance evidence on native Intel and Apple silicon
Macs. This procedure covers website downloads only. Mac App Store
distribution needs separate sandbox, entitlement and product review.

### Windows and Linux x64

Use the matching command on each release host. Set `PYTHON` to the Python
executable if the host lacks a `python3` command. Both commands build the
public Bridge, Team host and worker, and CLI using locked Cargo inputs. They
run the package audit and keyless sidecar smoke, then compare the extracted
archive with the staged payload. Build metadata is under `dist`.

* Windows requires SignTool and PowerShell, a certificate in the signing
  user's store selected by `LINGXI_WINDOWS_SIGNING_THUMBPRINT`, and an HTTPS
  RFC 3161 endpoint in `LINGXI_WINDOWS_TIMESTAMP_URL`. Run
  `npm run package:desktop:direct -- --platform win32 --arch x64`. Verify
  the approved publisher thumbprint against the release record. The gate
  checks timestamped Authenticode signatures on the branded launcher and
  four first-party executables in the ZIP. Third-party code and the ZIP
  itself are outside that Authenticode coverage. Check SmartScreen, protocol
  registration and removal, and credential storage on clean machines.
* Linux requires GnuPG with an authorized signing key. Set
  `LINGXI_LINUX_SIGNING_FINGERPRINT` to the full fingerprint of the exact
  signing key or subkey. Run
  `npm run package:desktop:direct -- --platform linux --arch x64`.
  Keep the verified detached `.asc` alongside the tarball and SHA-256.
  Provide the trusted public key fingerprint independently. Check supported
  distributions, shared libraries, sandbox startup, Secret Service and
  desktop protocol registration and removal under an ordinary user.

For each target record clean install, upgrade and rollback with existing
accounts and workspaces, protocol launch, credential persistence, and
shutdown without surviving control processes. A successful build alone
does not establish this acceptance. Publish only targets with their own
verified evidence and download URL.

## Publishing

The website serves `apps/web/public/desktop-updates.json`. Its initial empty
`releases` array intentionally advertises no packages. Deploy the website with
this file before shipping a Desktop build that reads it. Add a release entry
only after the corresponding package is uploaded and its download verified:

```json
{
  "schemaVersion": 1,
  "releases": [
    {
      "version": "0.2.0",
      "platform": "darwin",
      "arch": "arm64",
      "downloadUrl": "https://lingxios.net/packages/0.2.0/darwin-arm64.zip"
    }
  ]
}
```

The URL above illustrates the schema; it does not identify a published package.
Use the real HTTPS download URL. The manifest recognizes `darwin/arm64`,
`darwin/x64`, `win32/x64` and `linux/x64`. Each eligible target can publish independently. Missing
platforms never receive a link to another platform's package. Use the actual
Desktop `apps/electron/package.json` version and bump it for each release.
Versions follow SemVer; prerelease entries, equal/older versions, invalid URLs
and packages for other architectures are ignored. Build metadata does not
affect precedence.

The feed requires HTTPS, does not follow redirects, omits credentials, has a
15-second timeout and a 256 KiB body limit. The main process owns the URL and
the selected package. Only registered top-level Desktop windows may read or
operate its IPC API. The renderer cannot supply a URL to open. Reminder
preferences are stored separately from application data in
`desktop-update-reminder.json` under Electron's `userData` directory.
