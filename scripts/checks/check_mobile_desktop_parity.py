#!/usr/bin/env python3
"""Inventory Desktop's public wire surface against the two native source trees.

An occurrence is a review lead, never proof of a working feature. This check
fails for new gaps; it does not claim equivalence for similarly named methods.
Run after changing clientCommands.ts or the native runtime bindings.
"""
import argparse
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DESKTOP = ROOT / "apps/electron/src/shared/clientCommands.ts"
PROTOCOL = ROOT / "packages/bridge-client/src/protocol.generated.ts"
ANDROID = ROOT / "apps/android/native/app/src/main/java/com/lingxi/code"
IOS = ROOT / "apps/ios/native/Sources"

# The SDK owns these operations through handle methods or administration
# catalogs. Check the actual alternative entry points as well as the exception.
ALTERNATES = {
    "side_chat_create": ("createAndroidSideChat(", "createIosSideChat("),
    "side_chat_list": ("SideChatManager(", "SideChatCollection("),
    "side_chat_get": ("SideChatSource(", "makeSideChat("),
    "side_chat_end": (".endSideChat(", ".endSideChat("),
    "side_chat_submit": (".submitSideChat(", ".submitSideChat("),
    "cron_manage": (".createConfigured(", ".createConfigured("),
    "cron_result": ("MobileCronStoreHandle", "MobileCronStoreHandle"),
    "upsert_mcp_server": ('"save_server"', '"save_server"'),
    "remove_mcp_server": ('"remove_server"', '"remove_server"'),
    "skills": ("ClientEvent.SkillCatalog", ".skillCatalog("),
    "hooks": ("ClientCommand.HookAdmin", ".hookAdmin("),
}
# The native clients use a separate listener for each side conversation.
for suffix in ("permission", "submitted", "created", "snapshot", "event", "error", "ended"):
    ALTERNATES["side_chat_" + suffix] = ("SideChatSource(", "makeSideChat(")

# Keep these visible in the output. Do not hide new protocol variants by prefix.
LIMITS = {}

# A generic command/event match cannot catch missing handle exports. These
# operations are invoked directly by local clients, outside the wire enum.
NATIVE_OPERATIONS = (
    "captureWorkspaceMetadata", "renameWorkspaceSession", "touchWorkspaceSession",
    "turnFileSnapshots", "applyTurnFileAction", "withdrawQueuedPrompt",
    "createConfigured", "updateConfigured", "runCronTaskNowAt", "scheduledModelCatalog",
    "sessionAccount", "setSessionAccount", "botRoutines", "setBotRoutineWorkspace",
)
if json.loads((ROOT / "config/fusion-enabled.json").read_text()) is False:
    LIMITS.update(fusion_admin="Fusion disabled", fusion_catalog="Fusion disabled")


def native_text(root, suffix):
    return "\n".join(
        line for path in sorted(root.rglob(suffix))
        if "bindings" not in path.parts and not path.name.startswith("Generated")
        for line in path.read_text().splitlines()
        if not line.lstrip().startswith(("//", "/*", "*"))
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bindings", action="store_true", help="Also require freshly generated Swift and Kotlin methods")
    args = parser.parse_args()
    desktop = DESKTOP.read_text()
    protocol = PROTOCOL.read_text()
    android = native_text(ANDROID, "*.kt")
    ios = native_text(IOS, "*.swift")
    errors = []
    for platform in ("android", "ios"):
        shim = (ROOT / "apps" / platform / "ffi/src/remote.rs").read_text()
        for method in ("bot_routines", "set_bot_routine_workspace"):
            if not re.search(r"pub async fn " + method + r"\(", shim):
                errors.append(f"{platform}: missing remote client export: {method}")
    retired = ("createConfiguredWithExpiry", "updateConfiguredWithExpiry", "runCronTaskNow")
    for method in retired:
        for platform, source in (("Android", android), ("iOS", ios)):
            if re.search(r"\." + method + r"\s*\(", source):
                errors.append(f"{platform}: retired API still called: {method}")
    if args.bindings:
        for platform, root, suffix, keyword in (
            ("Android", ANDROID / "bindings", "*.kt", "fun"),
            ("iOS", IOS.parent / "Generated", "*.swift", "func"),
        ):
            bindings = "\n".join(path.read_text() for path in root.rglob(suffix))
            for method in retired:
                if re.search(r"\b" + keyword + r"\s+`?" + method + r"`?\s*\(", bindings):
                    errors.append(f"{platform}: retired method still exported: {method}")
            for operation in NATIVE_OPERATIONS:
                if not re.search(r"\b" + keyword + r"\s+`?" + operation + r"`?\s*\(", bindings):
                    errors.append(f"{platform}: generated bindings missing {operation}")
    for operation in NATIVE_OPERATIONS:
        for platform, source in (("Android", android), ("iOS", ios)):
            if not re.search(r"\." + operation + r"\s*\(", source):
                errors.append(f"{platform}: native operation not wired: {operation}")
    for kind in ("Command", "Event"):
        domain = kind.upper()
        block = desktop.split("export const CLIENT_" + domain + "_DISPOSITIONS = {")[1].split("} as const")[0]
        entries = dict(re.findall(r"^  (\w+): '(\w+)'", block, re.M))
        generated = protocol.split("const ALL_CLIENT_" + domain + "_TYPES:")[1].split("};")[0]
        wire = set(re.findall(r"^  (\w+): true,", generated, re.M))
        if not wire or set(entries) != wire:
            errors.append(f"{kind} disposition mismatch: {sorted(set(entries) ^ wire)}")
        exposed = sorted(key for key, disposition in entries.items() if disposition in {"exposed", "degraded"})
        print(f"{kind}: {len(wire)} declared, {len(exposed)} exposed or degraded on Desktop")
        for key in exposed:
            if key in LIMITS:
                print(f"  {key} — {LIMITS[key]}")
                continue
            pascal = "".join(part.title() for part in key.split("_"))
            kotlin = "Client" + kind + "." + pascal
            swift = "." + pascal[0].lower() + pascal[1:]
            alternate = ALTERNATES.get(key)
            for index, (platform, source, marker) in enumerate((
                ("Android", android, kotlin), ("iOS", ios, swift),
            )):
                if re.search(re.escape(marker) + r"\b", source):
                    continue
                if alternate and alternate[index] in source:
                    continue
                errors.append(f"{platform}: review {kind} {key} ({marker})")
    if errors:
        raise SystemExit("\n".join(errors))
    if args.bindings:
        print(f"Verified {len(NATIVE_OPERATIONS)} native calls and exports on both platforms.")
    print("No unclassified source gaps. Check behavior and platform limits separately.")


if __name__ == "__main__":
    main()
