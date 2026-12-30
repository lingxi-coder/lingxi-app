#!/usr/bin/env python3
"""Check Mobile Linux distribution evidence against final packages and offline Cargo pins."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tomllib
from urllib.parse import urlsplit
from zipfile import BadZipFile, ZipFile

ROOT = Path(__file__).resolve().parents[2]
LIB = ROOT / "scripts/lib"
sys.path.insert(0, str(LIB))
from mobile_linux_source import inspect_sdk_metadata
from runtime_source import inspect_metadata

ANDROID = "docs/android/native-pins.json"
IOS = "native/ios/sources.json"
PINS = "docs/toolchains/runtime-pins.json"
ABIS = ("arm64-v8a", "x86_64")
IOS_LICENSES = ("OpenMinis-LICENSE", "iSH-LICENSE.md", "iSH-LICENSE.IOS", "libapps-LICENSE", "libarchive-COPYING")


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def unique(items):
    result = {}
    for name, value in items:
        require(name not in result, f"duplicate entry: {name}")
        result[name] = value
    return result


def parse(raw):
    return json.loads(raw, object_pairs_hook=unique)


def checked(path):
    require(path.is_file() and path.resolve() == path.absolute() and path.stat().st_size,
            f"missing, empty or linked file: {path}")
    return path


def digest(path):
    with checked(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def member(archive, name, sha256=None):
    entry = archive.getinfo(name)
    require(entry.file_size and not stat.S_ISLNK(entry.external_attr >> 16), f"empty or linked member: {name}")
    if sha256 is None:
        require(entry.file_size <= 16 * 1024 * 1024, f"oversized metadata: {name}")
        return archive.read(entry)
    with archive.open(entry) as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == sha256, f"package digest differs: {name}")


def revision(root):
    return subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()


def locked_sources():
    # Use the existing host inspectors with a single offline, locked graph. Never allow path patches.
    metadata = json.loads(subprocess.check_output(
        ["cargo", "metadata", "--offline", "--locked", "--all-features", "--format-version=1"], cwd=ROOT))
    deps = tomllib.loads((ROOT / "Cargo.toml").read_text())["workspace"]["dependencies"]
    sdk = inspect_sdk_metadata(metadata, deps["mobile-linux-api"], parse((LIB / "mobile-linux-packages.json").read_bytes()))
    runtime = inspect_metadata(metadata, deps["harness-runtime"], parse((LIB / "harness-runtime-packages.json").read_bytes()))
    for identity in (sdk, runtime):
        root = Path(identity["root"])
        require(revision(root) == identity["revision"], f"wrong upstream HEAD: {root}")
        subprocess.run(["git", "-C", str(root), "diff", "--quiet", "HEAD", "--"], check=True)
    return sdk, runtime, revision(ROOT)


def verify_rootfs(evidence, sdk, version, abi):
    release = sdk / "docs/mobile-linux/releases" / version / abi
    manifest = parse(checked(release / "rootfs-manifest.json").read_bytes())
    require(manifest["rootfs_version"] == version and manifest["abi"] == ("arm64" if abi == ABIS[0] else abi),
            f"wrong rootfs: {abi}")
    path = evidence / "sbom" / abi / "rootfs.spdx.json"
    require(digest(path) == digest(release / "rootfs.spdx.json"), f"wrong SDK SBOM: {abi}")
    spdx = parse(path.read_bytes())
    expected = unique((p["name"], (p["version"], p["license"])) for p in manifest["packages"])
    actual = unique((p["name"], (p["versionInfo"], p["licenseDeclared"])) for p in spdx["packages"])
    require(expected and actual == expected and spdx["spdxVersion"].startswith("SPDX-2."),
            f"rootfs package/version/license mismatch: {abi}")
    return manifest["archive"]


def verify_android(archive, aab, sdk, identity, rootfs, pins, version):
    prefix = ("base/" if aab else "") + "assets/mobile-linux/"
    native = parse(member(archive, prefix + "native-manifest.json"))
    require(parse(member(archive, prefix + "mobile-linux-sdk-source.json")) == identity
            and native["source_revision"] == identity["revision"] and native["source_dirty"] is False
            and native["source_pins_sha256"] == digest(sdk / ANDROID), "wrong Android native provenance")
    member(archive, prefix + "licenses/NOTICE.md", digest(sdk / "docs/mobile-linux/LICENSES/NOTICE.md"))
    member(archive, prefix + "runtime-pins.json", digest(sdk / PINS))
    for key in ("openminis", "proot"):
        item = pins["components"][key]
        member(archive, prefix + "licenses/" + item["license"] + ".txt", item["license_file_sha256"])
    for key in ("talloc-license", "talloc-notice"):
        item = pins["distribution_licenses"][key]
        member(archive, prefix + "licenses/" + item["filename"], item["sha256"])
    for abi, record in rootfs.items():
        base = prefix + "rootfs/" + abi + "/"
        name = base + record["filename"] + ".bin"
        require(archive.getinfo(name).file_size == record["size_bytes"], f"wrong Android rootfs size: {abi}")
        member(archive, name, record["sha256"])
        for filename in ("rootfs-manifest.json", "rootfs.spdx.json", "rootfs-build.lock.json", "apk-closure.json"):
            member(archive, base + filename, digest(sdk / "docs/mobile-linux/releases" / version / abi / filename))


def verify_ios(archive, sdk, identity, version, arm, native, pins, proof):
    apps = [name.removesuffix("Info.plist") for name in archive.namelist()
            if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", name)]
    require(len(apps) == 1, "expected one top-level iOS app")
    prefix = apps[0]
    runtime = parse(member(archive, prefix + "linux-runtime-manifest.json"))
    require(runtime["sdk_source"] == identity and runtime["source_archive_sha256"] == arm["sha256"]
            and runtime["rootfs_version"] == version and runtime["source_manifest_sha256"] == digest(sdk / IOS)
            and runtime["guest_abi"] == "aarch64" and runtime["platform"] == "ios", "wrong iOS rootfs provenance")
    require(proof["profile"] == "toolchain" and proof["architecture"] == "aarch64"
            and proof["archive_sha256"] == arm["sha256"] and proof["source_pins_sha256"] == digest(sdk / PINS),
            "wrong iOS archive verification")
    member(archive, prefix + "alpine-rootfs.zip", runtime["rootfs_zip_sha256"])
    require(native["source_revision"] == identity["revision"] and native["source_dirty"] is False
            and native["source_manifest_sha256"] == digest(sdk / IOS)
            and "iphoneos-arm64" in native["slices"] and native["configuration"] == "Release",
            "wrong iOS native provenance")
    artifacts = native["artifacts"]
    require(artifacts["source-provenance/sources.json"] == digest(sdk / IOS)
            and artifacts["licenses/OpenMinis-LICENSE"] == pins["sources"]["openminis"]["vendored_files"]["LICENSE"],
            "wrong iOS license provenance")
    for name in IOS_LICENSES:
        member(archive, prefix + "MobileLinuxLicenses/" + name, artifacts["licenses/" + name])


def verify_source(path, source, versions, sdk, runtime, ios_native):
    require(digest(path) == source["sha256"], "wrong corresponding-source digest")
    if source["kind"] == "offer":
        url = urlsplit(source["url"])
        text = path.read_text(encoding="utf-8")
        require(url.scheme == "https" and url.hostname and "." in url.hostname and not url.username
                and not url.hostname.endswith((".invalid", ".test", ".example", ".localhost"))
                and url.hostname not in ("example.com", "example.net", "example.org")
                and source["url"] in text and all(value in text for value in versions.values()),
                "source offer lacks delivery URL or pinned versions")
        return
    require(source["kind"] == "archive", "unsupported corresponding-source form")
    with ZipFile(path) as archive:
        unique((name, None) for name in archive.namelist())
        for prefix, root, files in (
            ("lingxi-app", ROOT, ("Cargo.lock", "Cargo.toml")),
            ("harness-runtime", runtime, ("Cargo.toml", "crates/runtime/src/lib.rs")),
            ("mobile-linux-runtime", sdk, ("Cargo.toml", "crates/mobile-linux-api/src/lib.rs", PINS, ANDROID, IOS)),
        ):
            for name in files:
                member(archive, prefix + "/" + name, digest(root / name))
        android_pins = parse((sdk / ANDROID).read_bytes())["components"]
        member(archive, "upstream/openminis.tar", android_pins["openminis"]["git_archive_sha256"])
        if "proot" in versions:
            member(archive, "upstream/proot.tar", android_pins["proot"]["git_archive_sha256"])
            member(archive, "upstream/talloc.tar.gz", android_pins["talloc"]["sha256"])
        if ios_native:
            originals = {"ish": {"LICENSE.md": "iSH-LICENSE.md", "LICENSE.IOS": "iSH-LICENSE.IOS"},
                         "libapps": {"LICENSE": "libapps-LICENSE"}, "libarchive": {"COPYING": "libarchive-COPYING"}}
            for component, names in originals.items():
                with archive.open(f"upstream/{component}.tar") as stream, tarfile.open(fileobj=stream, mode="r|") as tar:
                    seen = set()
                    for entry in tar:
                        if entry.isfile() and entry.name in names:
                            content = tar.extractfile(entry)
                            expected = ios_native["artifacts"]["licenses/" + names[entry.name]]
                            require(entry.name not in seen and hashlib.file_digest(content, "sha256").hexdigest() == expected,
                                    f"wrong upstream license: {component}/{entry.name}")
                            seen.add(entry.name)
                    require(tar.pax_headers.get("comment") == versions[component] and seen == names.keys(),
                            f"incomplete or wrong upstream archive: {component}")
        for platform, pin, key in (("android", ANDROID, "sdk_sources"), ("ios", IOS, "patches")):
            if ("proot" if platform == "android" else "ish") not in versions:
                continue
            ffi = f"apps/{platform}/ffi/src/lib.rs"
            member(archive, "lingxi-app/" + ffi, digest(ROOT / ffi))
            for relative, expected in parse((sdk / pin).read_bytes())[key].items():
                base = "native/android/" if platform == "android" else "native/ios/patches/"
                member(archive, "mobile-linux-runtime/" + base + relative, expected)


def verify(evidence, android=None, ios=None):
    require(android or ios, "provide --android, --ios or both")
    require(not evidence.is_symlink(), "linked evidence directory")
    evidence = evidence.resolve()
    delivery = parse(checked(evidence / "distribution.json").read_bytes())
    require(delivery["schema_version"] == 1, "unsupported distribution evidence")
    sdk_info, runtime_info, app_revision = locked_sources()
    sdk, runtime = Path(sdk_info["root"]), Path(runtime_info["root"])
    identity = {key: sdk_info[key] for key in ("revision", "source")}
    version = parse(checked(sdk / PINS).read_bytes())["rootfs_version"]
    versions = {"lingxi-app": app_revision, "mobile-linux-runtime": sdk_info["revision"],
                "harness-runtime": runtime_info["revision"], "alpine-rootfs": version}
    android_pins = parse(checked(sdk / ANDROID).read_bytes())
    ios_pins = parse(checked(sdk / IOS).read_bytes())
    required_licenses = {"openminis": android_pins["components"]["openminis"]["license"]}
    if ios:
        require(ios_pins["sources"]["openminis"]["revision"] == android_pins["components"]["openminis"]["commit"],
                "iOS OpenMinis source differs from the SDK GPL pin")
    if android:
        for key in ("openminis", "proot", "talloc"):
            item = android_pins["components"][key]
            versions[key] = item["version" if key == "talloc" else "commit"]
            required_licenses[key] = item["license"]
    if ios:
        for key in ("openminis", "ish", "libapps", "libarchive"):
            revision_id = ios_pins["sources"][key]["revision"]
            require(versions.setdefault(key, revision_id) == revision_id, f"inconsistent pin: {key}")
    for name, origin in {"NOTICE.md": "docs/mobile-linux/LICENSES/NOTICE.md", "LICENSE": "LICENSE",
                         "LICENSE-APACHE": "LICENSE-APACHE", "platform-pty-NOTICE": "crates/platform-pty/NOTICE"}.items():
        require(digest(evidence / "LICENSES" / name) == digest(sdk / origin), f"wrong SDK notice: {name}")

    def reviewed(name):
        path = evidence / name
        require(digest(path) == delivery["files"][name], f"release record differs: {name}")
        return path.read_text(encoding="utf-8")

    inventory = parse(reviewed("licenses.json"))
    licenses = unique((p["id"], p["license"]) for p in inventory["components"])
    require(inventory["schema_version"] == 1 and inventory["status"] == "approved", "license review missing")
    spdx = parse(reviewed("sbom/mobile-linux.spdx.json"))
    require(spdx["spdxVersion"].startswith("SPDX-2."), "expected aggregate SPDX 2.x")
    components = unique((p["name"], p) for p in spdx["packages"] if p["name"] in versions)
    for key, pin in versions.items():
        item = components[key]
        require(item["versionInfo"] == pin and item["licenseDeclared"] == licenses[key]
                and isinstance(licenses[key], str) and licenses[key].strip() not in ("", "NOASSERTION", "NONE")
                and licenses[key] == required_licenses.get(key, licenses[key]), f"wrong version or license: {key}")
    require(components["lingxi-app"]["licenseConcluded"] in ("GPL-3.0-only", "GPL-3.0-or-later"),
            "aggregate App SPDX must record the combined GPLv3 distribution")
    if ios:
        require(re.search(r"\bGPL-3\.0(?:-only|-or-later)?\b", licenses["ish"]), "missing iSH GPLv3 license declaration")
    require(licenses["typescript-native"] == parse((sdk / PINS).read_bytes())["typescript_native"]["license"],
            "wrong native TypeScript license")
    rootfs = {abi: verify_rootfs(evidence, sdk, version, abi) for abi in (ABIS if android else ABIS[:1])}
    source = delivery["source"]
    ios_native = parse(reviewed("ios/native-support-manifest.json")) if ios else None
    verify_source(evidence / ("SOURCE-OFFER.md" if source["kind"] == "offer" else "source.zip"),
                  source, versions, sdk, runtime, ios_native)
    for platform, package in (("android", android), ("ios", ios)):
        if not package:
            continue
        require(not package.is_symlink(), f"linked {platform} package")
        package = package.resolve()
        require(digest(package) == delivery[platform + "_sha256"], f"wrong final {platform} package")
        require(reviewed(f"LICENSES/{platform}-dependencies.txt").strip(), f"empty {platform} dependency notices")
        with ZipFile(package) as archive:
            unique((name, None) for name in archive.namelist())
            if platform == "android":
                require(package.suffix in (".apk", ".aab"), "expected .apk or .aab")
                verify_android(archive, package.suffix == ".aab", sdk, identity, rootfs, android_pins, version)
            else:
                require(package.suffix == ".ipa", "expected .ipa")
                verify_ios(archive, sdk, identity, version, rootfs[ABIS[0]],
                           ios_native, ios_pins,
                           parse(reviewed("ios/archive-verification.json")))
    return versions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence-dir", type=Path, required=True)
    parser.add_argument("--android", type=Path)
    parser.add_argument("--ios", type=Path)
    args = parser.parse_args()
    try:
        pins = verify(args.evidence_dir, args.android, args.ios)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, BadZipFile,
            subprocess.CalledProcessError, RuntimeError, EOFError, tarfile.TarError) as error:
        parser.exit(1, f"distribution-notices: {error}\n")
    print("Checked distribution evidence for", ", ".join(name for name in ("android", "ios") if getattr(args, name)))
    print(json.dumps(pins, sort_keys=True))


if __name__ == "__main__":
    main()
