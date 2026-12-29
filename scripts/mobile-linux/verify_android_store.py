"""Offline guard for release identity and the final AGP merged manifest."""
import argparse
import json
import re
from pathlib import Path
import xml.etree.ElementTree as ET

ANDROID = "{http://schemas.android.com/apk/res/android}"
PLAY = "com.lingxi.code"
DIRECT = PLAY + ".direct"
DENIED = {
    "READ_MEDIA_IMAGES", "READ_MEDIA_VIDEO", "READ_EXTERNAL_STORAGE",
    "WRITE_EXTERNAL_STORAGE", "MANAGE_EXTERNAL_STORAGE", "READ_CONTACTS",
    "READ_CALENDAR", "ACCESS_FINE_LOCATION", "ACCESS_COARSE_LOCATION",
    "ACCESS_BACKGROUND_LOCATION", "FOREGROUND_SERVICE_MEDIA_PROJECTION",
    "REQUEST_INSTALL_PACKAGES", "QUERY_ALL_PACKAGES", "BIND_ACCESSIBILITY_SERVICE",
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def validate_identity(google, links, package, sha1, sha256):
    require(package in (PLAY, DIRECT), "Unexpected distribution package")
    require(re.fullmatch(r"[0-9a-fA-F]{40}", sha1) and re.fullmatch(r"[0-9a-fA-F]{64}", sha256),
            "Invalid public certificate digest")
    require(google["project_info"]["project_id"] == "lingxi-5e4b2", "Expected production Firebase")
    clients = [c for c in google["client"]
               if c["client_info"]["android_client_info"]["package_name"] == package]
    require(len(clients) == 1, "Missing or ambiguous Firebase application")
    oauth = [o for o in clients[0]["oauth_client"]
             if o.get("client_id", "").endswith(".apps.googleusercontent.com")]
    require(any(o["client_type"] == 3 for o in oauth), "Missing Google web client")
    require(any(o["client_type"] == 1 and o["android_info"]["package_name"] == package and
                o["android_info"]["certificate_hash"].lower() == sha1.lower()
                for o in oauth), "Missing Android OAuth client for the distribution certificate")
    fingerprint = ":".join(sha256[i:i+2] for i in range(0, 64, 2)).upper()
    require(any(isinstance(entry.get("relation"), list)
                and isinstance(entry["target"].get("sha256_cert_fingerprints"), list)
                and entry["target"]["namespace"] == "android_app"
                and entry["target"]["package_name"] == package
                and "delegate_permission/common.handle_all_urls" in entry["relation"]
                and fingerprint in entry["target"]["sha256_cert_fingerprints"]
                for entry in links), "Missing App Links entry for the distribution certificate")


def validate_manifest(root, package):
    require(root.get("package") == package and package in (PLAY, DIRECT), "Unexpected release package")
    require(int(root.find("uses-sdk").get(ANDROID + "targetSdkVersion", "0")) >= 36, "Target SDK below 36")
    app = root.find("application")
    require(app.get(ANDROID + "allowBackup") == "false", "Private backup enabled")
    for key in ("debuggable", "testOnly"):
        require(app.get(ANDROID + key, "false") == "false", f"Unexpected release {key}")
    for service in app.findall("service"):
        name = service.get(ANDROID + "name", "")
        require(not name.endswith(".LocalAppProcessService"), "Internal service in public release")
        if package == PLAY:
            require(not (name.endswith(".ScreenCaptureService") or ".computeruse." in name or
                         "mediaProjection" in service.get(ANDROID + "foregroundServiceType", "") or
                         service.get(ANDROID + "permission") == "android.permission.BIND_ACCESSIBILITY_SERVICE"),
                    f"Unexpected Play service {name}")
    if package == PLAY:
        for node in root:
            if node.tag.startswith("uses-permission"):
                name = node.get(ANDROID + "name", "")
                require(name not in {"android.permission." + p for p in DENIED}, f"Unexpected Play permission {name}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("package", choices=(PLAY, DIRECT))
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--manifest", type=Path)
    group.add_argument("--certificate-hashes", nargs=2)
    args = parser.parse_args()
    native = Path(__file__).resolve().parents[2] / "apps/android/native"
    if args.manifest:
        validate_manifest(ET.parse(args.manifest).getroot(), args.package)
    else:
        app = native / "app"
        # Avoid accidentally checking a different client than GoogleServicesTask.
        source = app / "src"
        variant = "play" if args.package == PLAY else "direct"
        production = {"release", variant, variant + "Release"}
        overrides = [p for p in source.rglob("google-services.json") if p.relative_to(source).parts[0] in production]
        require(not overrides, "Remove Firebase source-set overrides for production")
        google = json.loads((app / "google-services.json").read_text())
        links = json.loads((native / "../../web/public/.well-known/assetlinks.json").read_text())
        validate_identity(google, links, args.package, *args.certificate_hashes)


if __name__ == "__main__":
    try:
        main()
    except (OSError, TypeError, AttributeError, KeyError, ValueError, ET.ParseError) as exc:
        raise SystemExit(f"Android release blocked: {exc}") from None
