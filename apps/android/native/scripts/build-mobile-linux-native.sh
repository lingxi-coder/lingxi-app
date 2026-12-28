#!/usr/bin/env bash
# Build LingXi's FFI plus the Cargo-locked SDK's native-support-only payload.
set -euo pipefail
VARIANT=""
SKIP_JNI=false
SUPPORT_ONLY=false
ABIS="arm64-v8a,x86_64"
ABIS_SPECIFIED=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --variant) VARIANT="${2:?missing variant}"; shift 2 ;;
    --skip-jni) SKIP_JNI=true; shift ;;
    --support-only) SKIP_JNI=true; SUPPORT_ONLY=true; shift ;;
    --abis)
      [[ "${ABIS_SPECIFIED}" == false ]] || { echo "--abis may only be specified once" >&2; exit 2; }
      ABIS="${2:?missing ABI list}"
      ABIS_SPECIFIED=true
      shift 2
      ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "${VARIANT}" in
  play|direct) VARIANTS=("${VARIANT}") ;;
  both) VARIANTS=(play direct) ;;
  *) echo "usage: $0 --variant <play|direct|both> [--skip-jni|--support-only] [--abis <arm64-v8a[,x86_64]>]" >&2; exit 2 ;;
esac
if [[ -z "${ABIS}" || "${ABIS}" == ,* || "${ABIS}" == *, || "${ABIS}" == *,,* ]]; then
  echo "invalid ABI list: ${ABIS}" >&2
  exit 2
fi
IFS=',' read -r -a ABI_LIST <<< "${ABIS}"
VALIDATED_ABIS=""
for abi in "${ABI_LIST[@]}"; do
  case "${abi}" in
    arm64-v8a|x86_64) ;;
    *) echo "unsupported ABI: ${abi}" >&2; exit 2 ;;
  esac
  if [[ ",${VALIDATED_ABIS}," == *",${abi},"* ]]; then
    echo "duplicate ABI: ${abi}" >&2
    exit 2
  fi
  VALIDATED_ABIS="${VALIDATED_ABIS:+${VALIDATED_ABIS},}${abi}"
done
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${ANDROID_DIR}/../../.." && pwd)"
PYTHON="${PYTHON:-python3}"
PROFILE="${LINGXI_FFI_PROFILE:-release}"
case "${PROFILE}" in
  release|debug) ;;
  *) echo "ERROR: LINGXI_FFI_PROFILE must be release or debug" >&2; exit 2 ;;
esac
SDK_ROOT="$("$PYTHON" "${REPO_ROOT}/scripts/lib/mobile_linux_source.py" --root)"
# Both distributions consume one Maven coordinate for the SDK helpers. Build
# those helpers once per invocation and stage the exact same bytes for each
# variant; their Rust FFI libraries remain variant-specific below.
ARTIFACT_ROOT="${ANDROID_DIR}/app/build/mobileLinuxNative/shared/native-support"
if [[ "${VARIANT}" == both && -n "${LINGXI_ANDROID_JNILIBS_DIR:-}" ]]; then
  echo "--variant both requires distinct default JNI output directories" >&2
  exit 2
fi
if [[ -z "${ANDROID_NDK_HOME:-}" ]]; then
  NDK_BASE="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-${HOME}/Library/Android/sdk}}/ndk"
  [[ -d "${NDK_BASE}" ]] || { echo "Android NDK missing; set ANDROID_NDK_HOME" >&2; exit 1; }
  NDK_VERSION="$(ls -1 "${NDK_BASE}" | sort -V | tail -1)"
  [[ -n "${NDK_VERSION}" ]] || { echo "Android NDK missing" >&2; exit 1; }
  export ANDROID_NDK_HOME="${NDK_BASE}/${NDK_VERSION}"
fi
ARGS=(--ndk "${ANDROID_NDK_HOME}" --output-dir "${ARTIFACT_ROOT}"
  --cache-dir "${ANDROID_DIR}/app/build/mobileLinuxNative/cache" --abi all)
if [[ -n "${PROOT_SOURCE:-}" ]]; then ARGS+=(--proot-source "${PROOT_SOURCE}"); fi
bash "${SDK_ROOT}/scripts/build/build-android-native.sh" "${ARGS[@]}"
"$PYTHON" "${SDK_ROOT}/scripts/checks/verify-android-native.py" --artifact-dir "${ARTIFACT_ROOT}"
for distribution in play direct; do
  distribution_root="${ANDROID_DIR}/app/build/mobileLinuxNative/${distribution}/native-support"
  rm -rf "${distribution_root}"
  mkdir -p "$(dirname "${distribution_root}")"
  cp -R "${ARTIFACT_ROOT}" "${distribution_root}"
  "$PYTHON" "${SDK_ROOT}/scripts/checks/verify-android-native.py" --artifact-dir "${distribution_root}"
done
if [[ "${SKIP_JNI}" == false ]]; then
  for distribution in "${VARIANTS[@]}"; do
    "${SCRIPT_DIR}/build-jni.sh" --variant "${distribution}"
  done
fi
# Publish metadata-backed AARs outside the immutable SDK checkout. Their native
# helpers are packaged once through Gradle; LingXi owns only libandroid_aar.so.
SDK_VERSION="$("$PYTHON" -c 'import json,sys; print(json.load(open(sys.argv[1]))["sdk_version"])' "${REPO_ROOT}/docs/mobile-linux/mobile-linux-native-pins.json")"
"$PYTHON" "${SDK_ROOT}/scripts/release/publish-android.py" --native-artifacts "${ARTIFACT_ROOT}" \
  --maven-dir "${ANDROID_DIR}/build/mobileLinuxSdk/maven" \
  --build-dir "${ANDROID_DIR}/build/mobileLinuxSdk/gradle" --version "${SDK_VERSION}" --native-only
# Native support and Maven helpers above are shared by both distributions.
# Publish the same verified source identity beside each refreshed copy.
SDK_SOURCE_IDENTITY="$("$PYTHON" "${REPO_ROOT}/scripts/lib/mobile_linux_source.py" --json | "$PYTHON" -c 'import json,sys; d=json.load(sys.stdin); json.dump({k:d[k] for k in ("source","revision")},sys.stdout)')"
for distribution in shared play direct; do
  printf '%s\n' "${SDK_SOURCE_IDENTITY}" > "${ANDROID_DIR}/app/build/mobileLinuxNative/${distribution}/sdk-source.json"
done
# Remove obsolete helper copies and validate the requested FFI distributions.
if [[ "${SUPPORT_ONLY}" == false ]]; then
  for distribution in "${VARIANTS[@]}"; do
    jni_root="${LINGXI_ANDROID_JNILIBS_DIR:-${ANDROID_DIR}/app/build/jni/${distribution}/${PROFILE}}"
    for abi in arm64-v8a x86_64; do
      for name in libproot.so libproot-loader.so libmobile_linux_policy_launcher.so libpty_bridge.so libmksh.so libtoybox.so; do
        rm -f "${jni_root}/${abi}/${name}"
      done
    done
    # --abis narrows final validation. SDK helpers and build-jni own their build ABIs.
    "${SCRIPT_DIR}/verify-mobile-linux-native.sh" --variant "${distribution}" --jni-root "${jni_root}" --abis "${ABIS}"
  done
fi
