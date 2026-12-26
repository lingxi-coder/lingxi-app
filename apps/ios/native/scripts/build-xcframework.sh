#!/usr/bin/env bash
#
# M10-P1b — build-xcframework.sh
#
# Reproduces the GITIGNORED iOS integration artifacts the XcodeGen project links
# against, so a fresh checkout can build the app after one `xcodegen generate`:
#
#   1. Host staticlib build of `ios-framework` (+ `uniffi-bindgen --library`) →
#      Swift bindings + FFI header + modulemap into  apps/ios/native/Generated/
#   2. Per-arch `staticlib` builds:
#        - aarch64-apple-ios          (device)
#        - aarch64-apple-ios-sim      (Apple-silicon simulator)
#        - x86_64-apple-ios           (Intel simulator)
#   3. lipo the two simulator slices into one fat sim archive.
#   4. `xcodebuild -create-xcframework` over { device slice, fat-sim slice },
#      each paired with the generated headers+modulemap →
#        apps/ios/native/Frameworks/LingxiCodeFFI.xcframework
#
# Idempotent: regenerated dirs are cleaned first; safe to re-run. Prints the
# output paths on success.
#
# No credentials are baked into the framework. Account commands persist
# independent credentials through the native secure-storage interface.

set -euo pipefail

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"                       # apps/ios/native
REPO_ROOT="$(cd "${IOS_DIR}/../../.." && pwd)"                     # worktree root
CARGO_DIR="${REPO_ROOT}"                           # Rust workspace
cd "${CARGO_DIR}"
# Honour an inherited CARGO_TARGET_DIR: cargo reads it from the environment, so
# hard-coding the shared dir here would make the script look for outputs
# somewhere cargo never wrote them. A private dir also keeps a long iOS release
# build from holding the shared target lock against every other checkout user.
CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${CARGO_DIR}/target}"
export CARGO_TARGET_DIR

CRATE="ios-framework"
LIB_STEM="ios_framework"            # cargo turns the `-` into `_`
STATICLIB="lib${LIB_STEM}.a"

# Cargo build profile for the device/sim staticlibs.
PROFILE="${LINGXI_FFI_PROFILE:-release}"
case "${PROFILE}" in
  release) PROFILE_DIR="release"; PROFILE_ARGS=(--release) ;;
  debug) PROFILE_DIR="debug"; PROFILE_ARGS=(--profile dev) ;;
  *) echo "ERROR: LINGXI_FFI_PROFILE must be release or debug" >&2; exit 1 ;;
esac

# Keep Rust's linker target and every vendored C/C++ dependency on the iOS
# 26.0 minimum in project.yml. Without this, current Xcode compiles C objects
# for the SDK default while rustc links for a different deployment target,
# which can introduce unavailable symbols such as ___chkstk_darwin.
if [[ "${IPHONEOS_DEPLOYMENT_TARGET:-26.0}" != "26.0" ]]; then
  echo "ERROR: this XCFramework must match the iOS 26.0 deployment target in project.yml" >&2
  exit 1
fi
export IPHONEOS_DEPLOYMENT_TARGET="26.0"

# Stage a complete matching bindings/framework pair without disrupting a live
# Xcode build; callers can promote both outputs after verification succeeds.
GEN_DIR="${LINGXI_GENERATED_DIR:-${IOS_DIR}/Generated}"
FRAMEWORKS_DIR="${LINGXI_FRAMEWORKS_DIR:-${IOS_DIR}/Frameworks}"
XCFRAMEWORK="${FRAMEWORKS_DIR}/LingxiCodeFFI.xcframework"

# Scratch area for the lipo'd fat-sim archive + assembled header dirs.
BUILD_DIR="${LINGXI_XCFRAMEWORK_BUILD_DIR:-${IOS_DIR}/build/xcframework}"

DEVICE_TARGET="aarch64-apple-ios"
SIM_TARGETS=("aarch64-apple-ios-sim" "x86_64-apple-ios")
# Bounded local validation can rebuild both current ARM64 execution targets
# without compiling the Intel simulator graph. The default retains all slices.
if [[ "${LINGXI_ARM64_DEVICE_SIM_ONLY:-0}" == "1" ]]; then
  SIM_TARGETS=("aarch64-apple-ios-sim")
fi
BUILD_TARGETS=("${DEVICE_TARGET}" "${SIM_TARGETS[@]}")
if [[ "${LINGXI_DEVICE_ONLY:-0}" == "1" ]]; then
  BUILD_TARGETS=("${DEVICE_TARGET}")
fi
# Local test runs on an Apple-silicon Mac need ONLY the arm64 simulator slice.
# Building the device + Intel-sim slices as well triples a from-scratch release
# build of the whole engine for no benefit, and the device slice is what drags
# in the Linux runtime below. Produces a simulator-only xcframework: good for
# `xcodebuild test`, NOT shippable.
if [[ "${LINGXI_SIM_ARM64_ONLY:-0}" == "1" ]]; then
  SIM_TARGETS=("aarch64-apple-ios-sim")
  BUILD_TARGETS=("${SIM_TARGETS[@]}")
fi

# Use the Xcode-toolchain lipo (xcrun resolves it) — avoids a stray `lipo` on
# PATH (e.g. anaconda) that does not understand Mach-O fat archives correctly.
LIPO=(xcrun lipo)
LIBTOOL=(xcrun libtool)

log() { printf '\033[1;34m[build-xcframework]\033[0m %s\n' "$*"; }

# ---------------------------------------------------------------------------
# 0. Preflight — tools + Rust targets
# ---------------------------------------------------------------------------
for tool in cargo rustc python3 xcrun xcodebuild; do
  command -v "${tool}" >/dev/null 2>&1 || { echo "ERROR: required tool not found: ${tool}" >&2; exit 1; }
done

# Validate and stage the same official GStreamer XCFramework that each Rust
# staticlib target links against. The app links its single copy separately;
# libGStreamer is intentionally not bundled into the LingxiCodeFFI archive.
if [[ "${LINGXI_FFI_BINDINGS_ONLY:-0}" != "1" ]]; then
  GST_FRAMEWORK_TARGET_ARGS=()
  for t in "${BUILD_TARGETS[@]}"; do GST_FRAMEWORK_TARGET_ARGS+=(--target "${t}"); done
  python3 "${REPO_ROOT}/scripts/lib/mobile_gstreamer_cargo.py" stage-ios \
    --destination "${FRAMEWORKS_DIR}/GStreamer.xcframework" \
    "${GST_FRAMEWORK_TARGET_ARGS[@]}"
fi

# The SDK native-support framework contains no Rust core. LingXiCodeFFI below
# remains the only Rust/UniFFI implementation in the application.
LINUX_RUNTIME_BUILD="${SCRIPT_DIR}/build-linux-runtime.sh"
if [[ "${LINGXI_FFI_BINDINGS_ONLY:-0}" != "1" ]]; then
if [[ "${LINGXI_FFI_REUSE_NATIVE_SUPPORT_ONLY:-0}" == "1" ]]; then
  # Library-only verification can reuse the SDK's verified native support
  # without staging a guest rootfs. Device app packaging still checks rootfs
  # in project.yml and verify-linux-runtime.sh; this does not bypass either.
  SDK_OUTPUT="${LINGXI_IOS_NATIVE_SUPPORT_OUTPUT:-${IOS_DIR}/build/mobile-linux-sdk}"
  SDK_IDENTITY="$(python3 "${REPO_ROOT}/scripts/lib/mobile_linux_source.py" --json --verify-native ios --artifact-dir "${SDK_OUTPUT}")"
  diff -qr "${SDK_OUTPUT}/MobileLinuxNativeSupport.xcframework" "${FRAMEWORKS_DIR}/MobileLinuxNativeSupport.xcframework"
  python3 - "${SDK_IDENTITY}" "${SDK_OUTPUT}" "${BUILD_TARGETS[@]}" <<'CHECK_NATIVE_SUPPORT'
import json, pathlib, sys
output = pathlib.Path(sys.argv[2])
resolved = json.loads(sys.argv[1])
recorded = json.loads((output / "sdk-source.json").read_text())
if any(recorded[key] != resolved[key] for key in ("source", "revision")):
    raise SystemExit("native support SDK revision differs from Cargo.lock; rebuild it")
manifest = json.loads((output / "native-support-manifest.json").read_text())
required = {
    "aarch64-apple-ios": "iphoneos-arm64",
    "aarch64-apple-ios-sim": "iphonesimulator-arm64",
    "x86_64-apple-ios": "iphonesimulator-x86_64",
}
if any(required[target] not in manifest.get("slices", []) for target in sys.argv[3:]):
    raise SystemExit("staged native support is missing a required execution slice")
CHECK_NATIVE_SUPPORT
elif [[ "${LINGXI_SIM_ARM64_ONLY:-0}" == "1" && "${LINGXI_REUSE_STAGED_LINUX_RUNTIME:-0}" == "1" ]]; then
  SDK_OUTPUT="${LINGXI_IOS_NATIVE_SUPPORT_OUTPUT:-${IOS_DIR}/build/mobile-linux-sdk}"
  SDK_IDENTITY="$(python3 "${REPO_ROOT}/scripts/lib/mobile_linux_source.py" --json --verify-native ios --artifact-dir "${SDK_OUTPUT}")"
  diff -qr "${SDK_OUTPUT}/MobileLinuxNativeSupport.xcframework" "${FRAMEWORKS_DIR}/MobileLinuxNativeSupport.xcframework"
  python3 - "${SDK_IDENTITY}" "${SDK_OUTPUT}" <<'CHECK_SIM_SUPPORT'
import json, pathlib, sys
output = pathlib.Path(sys.argv[2])
resolved = json.loads(sys.argv[1])
recorded = json.loads((output / "sdk-source.json").read_text())
if any(recorded[key] != resolved[key] for key in ("source", "revision")):
    raise SystemExit("native support SDK revision differs from Cargo.lock; rebuild it")
manifest = json.loads((output / "native-support-manifest.json").read_text())
if "iphonesimulator-arm64" not in manifest.get("slices", []):
    raise SystemExit("staged native support is missing the arm64 simulator slice")
CHECK_SIM_SUPPORT
elif [[ "${LINGXI_SIM_ARM64_ONLY:-0}" == "1" ]]; then
  "${LINUX_RUNTIME_BUILD}" --simulator-only
elif [[ "${LINGXI_REUSE_STAGED_LINUX_RUNTIME:-0}" == "1" ]]; then
  "${SCRIPT_DIR}/verify-linux-runtime.sh"
else
  "${LINUX_RUNTIME_BUILD}"
fi
fi
SIMULATOR_SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"

# Resolve the toolchain cargo/rustc actually use here (the workspace pins one via
# rust-toolchain.toml), and check the iOS std targets are installed FOR THAT
# toolchain — `rustup target list --installed` without `--toolchain` reports the
# default toolchain's targets, which can differ from the pinned one.
ACTIVE_TOOLCHAIN="$(cd "${CARGO_DIR}" && rustup show active-toolchain 2>/dev/null | awk '{print $1}')"
if [[ -n "${ACTIVE_TOOLCHAIN}" ]]; then
  # --manifest-path does not select a rustup toolchain. Keep every cargo and
  # bindgen invocation on the workspace-selected toolchain even when this
  # script was launched from outside the Rust workspace.
  export RUSTUP_TOOLCHAIN="${ACTIVE_TOOLCHAIN}"
  INSTALLED_TARGETS="$(rustup target list --toolchain "${ACTIVE_TOOLCHAIN}" --installed 2>/dev/null || true)"
  MISSING=()
  for t in "${BUILD_TARGETS[@]}"; do
    if [[ -n "${INSTALLED_TARGETS}" ]] && ! grep -qx "${t}" <<<"${INSTALLED_TARGETS}"; then
      MISSING+=("${t}")
    fi
  done
  if [[ ${#MISSING[@]} -gt 0 ]]; then
    log "Installing missing Rust std targets for ${ACTIVE_TOOLCHAIN}: ${MISSING[*]}"
    rustup target add --toolchain "${ACTIVE_TOOLCHAIN}" "${MISSING[@]}"
  fi
fi

# ---------------------------------------------------------------------------
# 1. Host staticlib + Swift bindings (uniffi-bindgen --library)
# ---------------------------------------------------------------------------
shared_sim=""
if [[ "${IOS_SHARED_FFI:-0}" == "1" ]]; then
  # The producer verified the native dependencies and merged mbedTLS before
  # publishing. Keep the full binding checks below, including callback setup.
  shared_sim="$(python3 scripts/ci/shared_ios_ffi.py restore "${GEN_DIR}")"
  [[ -s "${shared_sim}" ]] || { echo "Missing shared ARM64 simulator archive" >&2; exit 1; }
  LINGXI_REUSE_GENERATED_BINDINGS=1
  mkdir -p "${CARGO_TARGET_DIR}"  # The goal suite needs no further Cargo builds.
fi
# A constrained local build can preserve bindings generated by the exact same
# Rust sources while rebuilding only the target static libraries. This avoids a
# second host graph solely for bindgen. The normal/fresh-checkout path remains
# the default and always regenerates.
if [[ "${LINGXI_REUSE_GENERATED_BINDINGS:-0}" == "1" ]]; then
  for required in \
    "${GEN_DIR}/client.swift" \
    "${GEN_DIR}/clientFFI.h" \
    "${GEN_DIR}/harness_runtime.swift" \
    "${GEN_DIR}/LingxiCodeBindings.swift"; do
    [[ -f "${required}" ]] || {
      echo "ERROR: generated-binding reuse requested but file is missing: ${required}" >&2
      exit 1
    }
  done
  log "Reusing validated Swift bindings in ${GEN_DIR} …"
else
  if [[ -n "${LINGXI_FFI_METADATA_LIBRARY:-}" ]]; then
    # UniFFI reads object metadata without executing target code. A freshly
    # built device archive can therefore supply its own matching bindings,
    # avoiding an additional host runtime build during device-only acceptance.
    HOST_LIBRARY_PATH="${LINGXI_FFI_METADATA_LIBRARY}"
    BINDGEN_PATH="${LINGXI_BINDGEN_PATH:-${CARGO_TARGET_DIR}/debug/uniffi-bindgen}"
    log "Reading binding metadata from ${HOST_LIBRARY_PATH} …"
  else
    log "Building host staticlib and standalone bindings generator…"
    cargo rustc --locked --manifest-path "${CARGO_DIR}/Cargo.toml" -p "${CRATE}" --lib --crate-type staticlib
    cargo build --locked --manifest-path "${CARGO_DIR}/Cargo.toml" -p native-bindgen --bin uniffi-bindgen
    HOST_LIBRARY_PATH="${CARGO_TARGET_DIR}/debug/${STATICLIB}"
    BINDGEN_PATH="${CARGO_TARGET_DIR}/debug/uniffi-bindgen"
  fi
  [[ -s "${HOST_LIBRARY_PATH}" ]] || { echo "ERROR: host archive not produced: ${HOST_LIBRARY_PATH}" >&2; exit 1; }

  log "Generating Swift bindings into ${GEN_DIR} …"
  rm -rf "${GEN_DIR}"
  mkdir -p "${GEN_DIR}"
  # The preceding builds produce the host library and matching generator.
  # Invoke it directly so generation does not queue a second Cargo build.
  [[ -x "${BINDGEN_PATH}" ]] || { echo "ERROR: bindings generator not produced: ${BINDGEN_PATH}" >&2; exit 1; }
  "${BINDGEN_PATH}" generate \
  --library "${HOST_LIBRARY_PATH}" \
  --language swift \
  --out-dir "${GEN_DIR}"
fi

# UniFFI 0.28 emits, per FFI namespace: <name>.swift, <name>FFI.h, <name>FFI.modulemap.
# Merge the per-namespace modulemaps into a single `module.modulemap` so a single
# Clang module wraps every generated header for the xcframework + Swift importer.
MODULEMAP="${GEN_DIR}/module.modulemap"
shopt -s nullglob
NAMESPACE_MODULEMAPS=("${GEN_DIR}"/*FFI.modulemap)
if [[ ${#NAMESPACE_MODULEMAPS[@]} -gt 0 ]]; then
  : > "${MODULEMAP}"
  for mm in "${NAMESPACE_MODULEMAPS[@]}"; do
    cat "${mm}" >> "${MODULEMAP}"
    printf '\n' >> "${MODULEMAP}"
    rm -f "${mm}"
  done
elif [[ ! -s "${MODULEMAP}" ]]; then
  # A previous reuse invocation may have already consumed the per-namespace
  # files. Reconstruct the same flat module map from the generated headers
  # instead of silently packaging an empty map (which makes every FFI symbol
  # disappear from Swift at module-emission time).
  : > "${MODULEMAP}"
fi

# Every generated header needs a module, whether or not uniffi emitted a
# modulemap for its namespace. It does not always: the run that produced
# `ios_frameworkFFI.h` emitted no `ios_frameworkFFI.modulemap`, so the merge
# above wrote three modules for four headers. The miss is SILENT — the Swift
# file's `#if canImport(ios_frameworkFFI)` simply evaluates false, the import is
# skipped, and the build fails hundreds of lines later with "cannot find type
# 'RustBuffer' in scope", naming neither the module nor the modulemap.
for header in "${GEN_DIR}"/*FFI.h; do
  module="$(basename "${header}" .h)"
  grep -q "^module ${module} {" "${MODULEMAP}" 2>/dev/null && continue
  printf 'module %s {\n  header "%s"\n  export *\n}\n\n' \
    "${module}" "$(basename "${header}")" >> "${MODULEMAP}"
done
shopt -u nullglob
[[ -s "${MODULEMAP}" ]] || {
  echo "ERROR: generated module.modulemap is empty" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# 1b. Single-Swift-module dedup pass
# ---------------------------------------------------------------------------
# UniFFI 0.28 `--library` mode emits ONE self-contained `.swift` per namespace
# (client / client / harness_runtime / ios_framework). The iOS
# app compiles all four into ONE Swift module — which UniFFI itself REQUIRES for
# cross-namespace (external) type access: a throwing method in `harness_runtime`
# (`MobileEngineHandle.submit`) references `FfiConverterTypeClientError` /
# `FfiConverterTypeClientCommand` that are DEFINED in `client` with no
# explicit Swift import (UniFFI docs, types/remote_ext_types.md: "all generated
# .swift files must be compiled together in a single module").
#
# But each file ALSO emits its own copy of the shared runtime scaffolding
# (RustBuffer/Data readers+writers, the `FfiConverter` / `FfiConverterRustBuffer`
# protocols, `rustCall`, `UniffiHandleMap`, `UniffiInternalError`, …) marked
# `private`/`fileprivate` (file-scoped) so the copies don't COLLIDE in one
# module. That compiles for every namespace in isolation, but breaks the ONE
# cross-file reference that matters: `harness_runtime.swift` calling
# `FfiConverterTypeClientError.lift` — a `public` converter type whose `lift`
# witness comes from `client.swift`'s `private protocol
# FfiConverterRustBuffer`, so it is "inaccessible due to 'private' protection"
# from another file. (Swift error: harness_runtime.swift … 'lift' is inaccessible.)
#
# Fix (deterministic, no engine/bindgen-semantics change): keep the shared
# scaffolding in ONE canonical file and make it module-visible; strip the
# duplicate scaffolding from the others so module-internal references resolve to
# the single canonical copy. The scaffolding block is bounded EXACTLY by
# UniFFI's stable markers: it runs from the first line AFTER the per-namespace
#   `#if canImport(<ns>FFI) … #endif`
# import block, up to (but excluding) the line `// Public interface members
# begin here.`. The per-file `#if canImport(<ns>FFI)` import is PRESERVED in
# every file (each namespace still imports its own C/FFI module), and every
# below-marker per-namespace helper (`uniffiEnsureInitialized`, the async
# future callbacks, the checksum `initializationResult`) stays file-local.
#
# Canonical file = client.swift: it defines the cross-referenced
# `ClientCommand` / `ClientError`, so its namespace's `ffi_client_
# rustbuffer_*` symbols (used by the shared `RustBuffer` extension) are the ones
# the deduped scaffolding calls — all present in the linked staticlib.
log "Deduplicating shared Swift scaffolding into a single module…"
CANON="client"
MARKER="// Public interface members begin here."

# Sanity: every generated file must carry the marker (else the bindgen output
# changed shape and this surgery would be unsafe — fail loudly rather than
# emit a silently-broken module).
for sw in "${GEN_DIR}"/*.swift; do
  grep -qF "${MARKER}" "${sw}" || {
    echo "ERROR: dedup: marker not found in ${sw}; bindgen output shape changed" >&2
    exit 1
  }
done

for sw in "${GEN_DIR}"/*.swift; do
  stem="$(basename "${sw}" .swift)"
  tmp="${sw}.dedup"
  if [[ "${stem}" == "${CANON}" ]]; then
    # Canonical: drop the leading `private `/`fileprivate ` from TOP-LEVEL
    # (column-0) scaffolding decls ABOVE the marker so the kept copy is
    # module-internal and the `public` converter types' inherited `lift`/`lower`
    # witnesses are reachable from the other namespaces' files. Lines from the
    # marker onward are emitted verbatim.
    awk -v marker="${MARKER}" '
      index($0, marker) == 1 { seen_marker = 1 }
      !seen_marker && /^(private|fileprivate) (final )?(func|protocol|struct|enum|class|extension|let|var|typealias) / {
        sub(/^(private|fileprivate) /, "")
      }
      { print }
    ' "${sw}" > "${tmp}"
  else
    # Non-canonical: delete the scaffolding block — everything from the line
    # AFTER the `#endif` that closes the `#if canImport(<ns>FFI)` import up to
    # the line BEFORE the marker. The import block (and the marker + all
    # below-marker namespace code) is preserved verbatim.
    awk -v marker="${MARKER}" '
      index($0, marker) == 1 { in_scaffold = 0 }                 # marker ends the strip region
      in_scaffold { next }                                       # drop scaffolding lines
      { print }
      !done_import && $0 ~ /^#endif$/ { in_scaffold = 1; done_import = 1 }  # first #endif = end of canImport block
    ' "${sw}" > "${tmp}"
  fi
  mv "${tmp}" "${sw}"
done

# ---------------------------------------------------------------------------
# 1c. Async-foreign-future scaffolding dedup (BELOW-marker)
# ---------------------------------------------------------------------------
# UniFFI emits a small async-foreign-future support block — including the
# MODULE-INTERNAL `protocol UniffiForeignFutureTask { func cancel() }` and its
# `extension Task: UniffiForeignFutureTask {}` conformance — ONCE PER NAMESPACE
# that exports an async callback interface. With >1 such namespace in the single
# Swift module (M10-P3a added `IosEventListener` in `ios_framework` alongside the
# pre-existing `ClientEventListener` in `client`), those two
# non-`private` declarations COLLIDE: "invalid redeclaration of
# 'UniffiForeignFutureTask'" / "ambiguous for type lookup". They sit BELOW the
# `// Public interface members begin here.` marker, so the §1b pass (which only
# touches the above-marker runtime block) does not catch them.
#
# Fix (deterministic, no bindgen-semantics change): keep this protocol + its
# `Task` conformance in exactly ONE keeper file and delete BOTH lines from every
# other file. The two declarations are identical across namespaces and
# module-internal, so module-internal references resolve to the single kept copy.
# Prefer client.swift as the keeper when it contains the exact shared
# declaration; otherwise keep the first file that actually emits it. The
# per-namespace `private UNIFFI_FOREIGN_FUTURE_HANDLE_MAP`, the `private`
# `uniffiTraitInterfaceCallAsync*` helpers, and the namespaced
# `uniffiForeignFutureHandleCount<Ns>()` are file-local / uniquely named and are
# left untouched.
log "Deduplicating async-foreign-future task protocol into a single module copy…"
# Newer UniFFI output may namespace the client copy
# (`ClientAdapterUniffiForeignFutureTask`) while leaving the ios_framework copy
# unnamespaced. Only files containing the exact shared declaration participate
# in this pass; if there is a single copy, keep it where bindgen emitted it.
FUTURE_PROTOCOL_FILES=()
for sw in "${GEN_DIR}"/*.swift; do
  if grep -q '^protocol UniffiForeignFutureTask ' "${sw}"; then
    FUTURE_PROTOCOL_FILES+=("${sw}")
  fi
done

if [[ ${#FUTURE_PROTOCOL_FILES[@]} -gt 1 ]]; then
  FUTURE_KEEPER="${FUTURE_PROTOCOL_FILES[0]}"
  for sw in "${FUTURE_PROTOCOL_FILES[@]}"; do
    if [[ "$(basename "${sw}" .swift)" == "client" ]]; then
      FUTURE_KEEPER="${sw}"
      break
    fi
  done

  for sw in "${FUTURE_PROTOCOL_FILES[@]}"; do
    [[ "${sw}" == "${FUTURE_KEEPER}" ]] && continue
    tmp="${sw}.fdedup"
    # Strip the `protocol UniffiForeignFutureTask { … }` block (column-0
    # `protocol` line through its closing column-0 `}`) and the
    # immediately-following `extension Task: UniffiForeignFutureTask {}`
    # one-liner. Other lines are emitted verbatim.
    awk '
      /^protocol UniffiForeignFutureTask / { in_proto = 1; next }
      in_proto && /^}/                     { in_proto = 0; next }
      in_proto                             { next }
      /^extension Task: UniffiForeignFutureTask \{\}/ { next }
      { print }
    ' "${sw}" > "${tmp}"
    mv "${tmp}" "${sw}"
  done
fi

# ---------------------------------------------------------------------------
# 1d. Force callback-vtable registration before synchronous FFI calls
# ---------------------------------------------------------------------------
# UniFFI registers a `callback_interface`'s foreign vtable inside its namespace's
# `private` lazy `initializationResult`, which is forced ONLY by that namespace's
# `uniffiEnsureIosFrameworkInitialized()` — called from async FFI calls or the SYNCHRONOUS
# `makeRustCall`/`rustCallWithError` paths' callers. The generated synchronous
# engine constructors lower `IosEventListener` without first forcing init, and
# `IosNativeMediaHost.init` lowers audio, camera, and media-device callbacks the
# same way. Without this call, the first Rust callback dereferences an unset
# foreign pointer. (The pre-P4 EngineModule link smoke only called a C
# contract-version function, never constructed an app media host.)
#
# Fix (deterministic, no bindgen/engine-semantics change): force the same
# one-time namespace initialization before these synchronous constructors lower
# callback interfaces. Idempotent: skipped if a marker is already present.
log "Forcing callback-vtable initialization in synchronous UniFFI constructors…"
IOSF="${GEN_DIR}/LingxiCodeBindings.swift"
[[ -f "${IOSF}" ]] || { echo "ERROR: ${IOSF} missing after bindgen" >&2; exit 1; }
inject_uniffi_init() {
  local signature="$1"
  local marker="$2"
  local label="$3"
  if ! grep -qF "${signature}" "${IOSF}"; then
    echo "ERROR: ${label} not found in ${IOSF}; bindgen output shape changed" >&2
    exit 1
  fi
  if ! grep -qF "${marker}" "${IOSF}"; then
    tmp="${IOSF}.initpatch"
    awk -v signature="${signature}" -v marker="${marker}" '
      index($0, signature) == 1 {
        print
        print "    uniffiEnsureIosFrameworkInitialized() // " marker " register callback vtables before lowering"
        next
      }
      { print }
    ' "${IOSF}" > "${tmp}"
    grep -qF "${marker}" "${tmp}" || {
      echo "ERROR: failed to inject uniffiEnsureIosFrameworkInitialized() into ${label}" >&2
      exit 1
    }
    mv "${tmp}" "${IOSF}"
  fi
}
inject_uniffi_init \
  "public convenience init(audio: IosAudioService, camera: IosCamera, mediaDevices: IosMediaDevicePorts," \
  "M10-P4:IosNativeMediaHost" \
  "IosNativeMediaHost.init"
for constructor in buildIosEngineWithConfig buildIosAudioProviderHost; do
  inject_uniffi_init \
    "public func ${constructor}(" \
    "M10-P4:${constructor}" \
    "${constructor}"
done
for marker in M10-P4:IosNativeMediaHost M10-P4:buildIosEngineWithConfig M10-P4:buildIosAudioProviderHost; do
  count="$(grep -Fc "uniffiEnsureIosFrameworkInitialized() // ${marker} " "${IOSF}")"
  [[ "${count}" == "1" ]] || {
    echo "ERROR: expected exactly one UniFFI initialization marker ${marker}; found ${count}" >&2
    exit 1
  }
done

# MobileCronAdmission owns a callback from the harness_runtime namespace.
# The shared rustCall helper above initializes only the client namespace, so a
# synchronous construction followed by an immediate release must initialize
# the callback's vtable even if no harness async operation has run yet.
HARNESSF="${GEN_DIR}/harness_runtime.swift"
[[ -f "${HARNESSF}" ]] || { echo "ERROR: ${HARNESSF} missing after bindgen" >&2; exit 1; }
HARNESS_MARKER="M10-P4:MobileCronAdmission"
if ! grep -qF "${HARNESS_MARKER}" "${HARNESSF}"; then
  tmp="${HARNESSF}.initpatch"
  awk -v marker="${HARNESS_MARKER}" '
    /^open class / { target = index($0, "open class MobileCronAdmission:") == 1 }
    target && /^public convenience init\(owner:/ {
      print
      print "    uniffiEnsureHarnessRuntimeInitialized() // " marker " register callback vtable before lowering"
      next
    }
    { print }
  ' "${HARNESSF}" > "${tmp}"
  mv "${tmp}" "${HARNESSF}"
fi
awk -v marker="${HARNESS_MARKER}" '
  /^open class / { target = index($0, "open class MobileCronAdmission:") == 1 }
  target && /^public convenience init\(owner:/ {
    constructors++
    if (getline > 0 && index($0, "    uniffiEnsureHarnessRuntimeInitialized() // " marker " ") == 1) patched++
  }
  END { exit !(constructors == 1 && patched == 1) }
' "${HARNESSF}" || {
  echo "ERROR: expected one MobileCronAdmission constructor with harness callback initialization" >&2
  exit 1
}
awk '
  /^private let initializationResult: InitializationResult = \{/ { initialization = 1; initializers++; next }
  initialization && /^\}\(\)$/ { initialization = 0 }
  initialization && /^    uniffiCallbackInitMobileCronOwnerAdmission\(\)$/ { registrations++ }
  END { exit !(initializers == 1 && registrations == 1) }
' "${HARNESSF}" || {
  echo "ERROR: harness namespace does not register the MobileCronOwnerAdmission callback" >&2
  exit 1
}

SWIFT_COUNT="$(find "${GEN_DIR}" -maxdepth 1 -type f -name '*.swift' -print | wc -l | tr -d ' ')"
[[ "${SWIFT_COUNT}" -gt 0 ]] || { echo "ERROR: no Swift bindings generated in ${GEN_DIR}" >&2; exit 1; }
log "Swift bindings: ${SWIFT_COUNT} .swift file(s) + headers + module.modulemap (single-module deduped)"

if [[ "${LINGXI_FFI_BINDINGS_ONLY:-0}" == "1" ]]; then
  log "Bindings-only generation completed; target archives are not rebuilt."
  exit 0
fi

# ---------------------------------------------------------------------------
# 2. Per-arch staticlib builds
# ---------------------------------------------------------------------------
run_ios_cargo() {
  local target="$1"
  shift
  python3 "${REPO_ROOT}/scripts/lib/mobile_gstreamer_cargo.py" run ios --target "${target}" -- "$@"
}

for t in "${BUILD_TARGETS[@]}"; do
  if [[ "${t}" == "aarch64-apple-ios-sim" && -n "${shared_sim}" ]]; then
    log "Reusing verified ${t} slice and Swift bindings"
    continue
  fi
  if [[ "${LINGXI_REUSE_RUST_STATICLIBS:-0}" == "1" ]]; then
    # A single-target archive can be compiled once, then paired with fresh bindings
    # after reclaiming its rebuildable dependency cache on a small host disk.
    # Always inspect the exact archive; never pair it with reused bindings.
    arch_lib="${CARGO_TARGET_DIR}/${t}/${PROFILE_DIR}/${STATICLIB}"
    [[ ${#BUILD_TARGETS[@]} == 1 && "${LINGXI_REUSE_GENERATED_BINDINGS:-0}" != "1" &&
       -f "${arch_lib}" && ! -L "${arch_lib}" && -n "${LINGXI_FFI_METADATA_LIBRARY:-}" ]] || {
      echo "ERROR: archive reuse requires a single-target build and fresh bindings from its metadata archive" >&2; exit 1;
    }
    cmp -s "${arch_lib}" "${LINGXI_FFI_METADATA_LIBRARY}" || {
      echo "ERROR: prebuilt target archive differs from the archive used to generate bindings" >&2; exit 1;
    }
    log "Reusing already built ${t} archive with bindings generated from the same bytes"
    continue
  fi
  log "Building staticlib (${PROFILE}) for ${t} …"
  if [[ "${t}" == "aarch64-apple-ios-sim" ]]; then
    # rquickjs-sys 0.6 passes Rust's `*-ios-sim` triple directly to libclang,
    # but Apple clang spells the same target `*-ios<version>-simulator`.
    # A later --target argument wins, and the explicit SDK supplies libc
    # headers to bindgen without changing Rust's target or the resulting slice.
    simulator_bindgen_args="--target=arm64-apple-ios${IPHONEOS_DEPLOYMENT_TARGET}-simulator -isysroot ${SIMULATOR_SDK}"
    BINDGEN_EXTRA_CLANG_ARGS="${BINDGEN_EXTRA_CLANG_ARGS:-} ${simulator_bindgen_args}" \
      run_ios_cargo "${t}" cargo rustc --locked --manifest-path "${CARGO_DIR}/Cargo.toml" -p "${CRATE}" --features uniffi --lib --crate-type staticlib \
        --target "${t}" "${PROFILE_ARGS[@]}"
  elif [[ "${t}" == "x86_64-apple-ios" ]]; then
    simulator_bindgen_args="--target=x86_64-apple-ios${IPHONEOS_DEPLOYMENT_TARGET}-simulator -isysroot ${SIMULATOR_SDK}"
    BINDGEN_EXTRA_CLANG_ARGS="${BINDGEN_EXTRA_CLANG_ARGS:-} ${simulator_bindgen_args}" \
      run_ios_cargo "${t}" cargo rustc --locked --manifest-path "${CARGO_DIR}/Cargo.toml" -p "${CRATE}" --features uniffi --lib --crate-type staticlib \
        --target "${t}" "${PROFILE_ARGS[@]}"
  else
    # Target integration needs only this archive. Host-side UniFFI
    # introspection still builds its archive in step 1.
    run_ios_cargo "${t}" cargo rustc --locked --manifest-path "${CARGO_DIR}/Cargo.toml" -p "${CRATE}" --features uniffi --lib --crate-type staticlib \
        --target "${t}" "${PROFILE_ARGS[@]}"
  fi
  arch_lib="${CARGO_TARGET_DIR}/${t}/${PROFILE_DIR}/${STATICLIB}"
  [[ -f "${arch_lib}" ]] || { echo "ERROR: staticlib not produced: ${arch_lib}" >&2; exit 1; }
done

# ---------------------------------------------------------------------------
# 3. Merge native static dependencies, then lipo the simulator slices
# ---------------------------------------------------------------------------
rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}"

# Rust `staticlib` archives do not absorb native archives linked with
# `static:-bundle`. mbedtls-sys deliberately uses that mode for normal Rust
# binaries, so package its three target-specific archives beside the Rust
# objects before handing the result to Xcode.
resolve_mbedtls_out() {
  local target="$1"
  local candidates=()
  local selected candidate archive candidate_mtime selected_mtime representative minos
  shopt -s nullglob
  candidates=("${CARGO_TARGET_DIR}/${target}/${PROFILE_DIR}/build"/mbedtls-sys-*/out)
  shopt -u nullglob
  [[ ${#candidates[@]} -gt 0 ]] || {
    echo "ERROR: mbedTLS archives not found for ${target}" >&2
    return 1
  }
  selected="${candidates[0]}"
  selected_mtime="$(stat -f '%m' "${selected}")"
  for candidate in "${candidates[@]:1}"; do
    candidate_mtime="$(stat -f '%m' "${candidate}")"
    if (( candidate_mtime > selected_mtime )); then
      selected="${candidate}"
      selected_mtime="${candidate_mtime}"
    fi
  done
  for archive in libmbedtls.a libmbedx509.a libmbedcrypto.a; do
    [[ -f "${selected}/${archive}" ]] || {
      echo "ERROR: missing ${selected}/${archive}" >&2
      return 1
    }
  done
  # Cargo intentionally retains build-hash directories when an environment
  # input changes. The newest OUT_DIR is the one produced (or selected from
  # cache) by the immediately preceding target build; older directories may be
  # byte-different precisely because their deployment target was different.
  # Verify the selected C objects instead of either rejecting valid cache
  # history or accidentally merging a stale archive.
  representative="$(find "${selected}" -maxdepth 1 -type f -name '*.o' -print -quit)"
  [[ -n "${representative}" ]] || {
    echo "ERROR: no mbedTLS object available for deployment-target validation: ${selected}" >&2
    return 1
  }
  minos="$(xcrun vtool -show-build "${representative}" 2>/dev/null | awk '$1 == "minos" { print $2; exit }')"
  [[ "${minos}" == "${IPHONEOS_DEPLOYMENT_TARGET}" ]] || {
    echo "ERROR: mbedTLS ${target} object targets iOS ${minos:-unknown}; expected ${IPHONEOS_DEPLOYMENT_TARGET}" >&2
    return 1
  }
  printf '%s\n' "${selected}"
}

for t in "${BUILD_TARGETS[@]}"; do
  if [[ "${t}" == "aarch64-apple-ios-sim" && -n "${shared_sim}" ]]; then
    continue
  fi
  arch_lib="${CARGO_TARGET_DIR}/${t}/${PROFILE_DIR}/${STATICLIB}"
  mbedtls_out="$(resolve_mbedtls_out "${t}")"
  combined_dir="${BUILD_DIR}/${t}"
  mkdir -p "${combined_dir}"
  "${LIBTOOL[@]}" -static -no_warning_for_no_symbols -o "${combined_dir}/${STATICLIB}" \
    "${arch_lib}" \
    "${mbedtls_out}/libmbedtls.a" \
    "${mbedtls_out}/libmbedx509.a" \
    "${mbedtls_out}/libmbedcrypto.a"
done

DEVICE_LIB="${BUILD_DIR}/${DEVICE_TARGET}/${STATICLIB}"
FAT_SIM_LIB="${BUILD_DIR}/${STATICLIB}"

if [[ "${LINGXI_DEVICE_ONLY:-0}" != "1" ]]; then
  sim_inputs=()
  for t in "${SIM_TARGETS[@]}"; do
    if [[ "${t}" == "aarch64-apple-ios-sim" && -n "${shared_sim}" ]]; then
      sim_inputs+=("${shared_sim}")
    else
      sim_inputs+=("${BUILD_DIR}/${t}/${STATICLIB}")
    fi
  done
  log "lipo-ing simulator slices → ${FAT_SIM_LIB}"
  if [[ ${#sim_inputs[@]} == 1 ]]; then
    # There is no architecture merge for one slice. APFS cloning avoids
    # a second physical archive during local simulator validation.
    cp -c "${sim_inputs[0]}" "${FAT_SIM_LIB}"
  else
    "${LIPO[@]}" -create "${sim_inputs[@]}" -output "${FAT_SIM_LIB}"
  fi
fi

# ---------------------------------------------------------------------------
# 4. Assemble headers + modulemap, then create the xcframework
# ---------------------------------------------------------------------------
HEADERS_DIR="${BUILD_DIR}/Headers"
rm -rf "${HEADERS_DIR}"
mkdir -p "${HEADERS_DIR}"
shopt -s nullglob
for h in "${GEN_DIR}"/*.h; do cp "${h}" "${HEADERS_DIR}/"; done
shopt -u nullglob
cp "${MODULEMAP}" "${HEADERS_DIR}/module.modulemap"

# Idempotent: -create-xcframework refuses to overwrite an existing output.
rm -rf "${XCFRAMEWORK}"
mkdir -p "${FRAMEWORKS_DIR}"

log "Creating ${XCFRAMEWORK} …"
if [[ "${LINGXI_SIM_ARM64_ONLY:-0}" == "1" ]]; then
  xcodebuild -create-xcframework \
    -library "${FAT_SIM_LIB}" -headers "${HEADERS_DIR}" \
    -output "${XCFRAMEWORK}"
elif [[ "${LINGXI_DEVICE_ONLY:-0}" == "1" ]]; then
  xcodebuild -create-xcframework \
    -library "${DEVICE_LIB}" -headers "${HEADERS_DIR}" \
    -output "${XCFRAMEWORK}"
else
  xcodebuild -create-xcframework \
    -library "${DEVICE_LIB}" -headers "${HEADERS_DIR}" \
    -library "${FAT_SIM_LIB}" -headers "${HEADERS_DIR}" \
    -output "${XCFRAMEWORK}"
fi

[[ -d "${XCFRAMEWORK}" ]] || { echo "ERROR: xcframework not produced: ${XCFRAMEWORK}" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------
log "OK"
echo "Swift bindings : ${GEN_DIR}"
echo "XCFramework    : ${XCFRAMEWORK}"
