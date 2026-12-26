#!/usr/bin/env python3
"""Generate iOS/Android localization resources from canonical translation JSON sources."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
from collections import Counter
from pathlib import Path

LOCALES = ["zh-Hans", "zh-Hant", "en", "ja", "ko"]
BASE_LOCALE = "zh-Hans"

ANDROID_VALUES_DIRS = {
    "zh-Hans": "values",
    "zh-Hant": "values-zh-rTW",
    "en": "values-en",
    "ja": "values-ja",
    "ko": "values-ko",
}

# The Desktop and Web Teams UI (packages/teams and the hosts that render it) reads its text from the same catalog, through
# a generated key type and one text module per language.
TEAMS_TEXT_FILE = Path("packages") / "teams" / "i18n.generated.ts"
# `tw_` keys are text only Desktop and Web need: the bundle carries them, the iOS and Android outputs do not.
DESKTOP_WEB_ONLY_PREFIX = "tw_"
TEAMS_TEXT_LOCALES = ["en", "zh-Hans", "zh-Hant", "ja", "ko"]
# The shared Teams and Inbox packages are scanned whole. A host file (a Web page, an Electron component) is scanned when it imports packages/teams/i18n.
TEAMS_TEXT_OWN_ROOTS = ["packages/teams", "packages/inbox"]
TEAMS_TEXT_ROOTS = [*TEAMS_TEXT_OWN_ROOTS, "apps/web/src", "apps/electron/src/renderer"]
_TEAMS_TEXT_IMPORT = re.compile(r"""from\s+['"][^'"]*packages/teams/i18n(?:\.js)?['"]""")
# A key is referenced as the first argument of t(...) or tk(...), or as any string literal in one of the families packages/teams owns.
# Only plain identifiers can be referenced: a parameterised string is its `_fmt` sibling, whose value has positional %1$s / %1$d.
_TEAMS_CALL_KEY = re.compile(r"""(?<![\w.$])(?:t|tk)\(\s*(['"])([a-z][a-z0-9_]*)\1""")
_TEAMS_FAMILY_KEY = re.compile(r"""(['"])((?:teams|friends|services|tw)_[a-z0-9_]+)\1""")
# iOS placeholders (%@, %lld) belong to the iOS key; the plain key a web view references uses %1$s and %1$d.
_TEAMS_IOS_PLACEHOLDER = re.compile(r"%(?:\d+\$)?(?:ll|@)")

# Android format placeholder: %[<arg>$][flags][width][.precision]<conversion>
_ANDROID_PLACEHOLDER = re.compile(r"%%|%(\d+\$)?[-+#0,]*\d*(\.\d+)?[a-zA-Z]")

# Valid Android resource names (iOS-style interpolation keys like
# "settings_provider_default %@" are iOS-only and skipped for Android).
_ANDROID_NAME = re.compile(r"[a-zA-Z_][a-zA-Z0-9_]*\Z")

# Compare arguments rather than token order so positional translations can
# reorder words. Escaped percent signs do not consume a formatting argument.
_FORMAT_ARGUMENT = re.compile(r"%%|%(?:(\d+)\$)?[-+#0 ,]*\d*(?:\.\d+)?(hh|ll|h|l|L|z|j|t)?([@diuoxXfFeEgGaAcCsSp])")


def _format_arguments(text: str) -> Counter:
    arguments = Counter()
    next_index = 1
    for match in _FORMAT_ARGUMENT.finditer(text):
        if match.group() == "%%":
            continue
        position, length, conversion = match.groups()
        index = int(position) if position else next_index
        if not position:
            next_index += 1
        arguments[(index, (length or "") + conversion)] += 1
    return arguments


def _string_variants(value) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict) and isinstance(value.get("plural"), dict):
        return [text for text in value["plural"].values() if isinstance(text, str)]
    return []


def _mkdir(path: Path) -> None:
    try:
        path.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise ValueError(f"error: cannot write {path}: {exc}")


def _write_text(path: Path, text: str) -> None:
    try:
        with path.open("w", encoding="utf-8", newline="\n") as output:
            output.write(text)
    except OSError as exc:
        raise ValueError(f"error: cannot write {path}: {exc}")


def load_locales(directory: Path | str) -> dict[str, dict]:
    directory = Path(directory)
    locales: dict[str, dict] = {}
    for locale in LOCALES:
        path = directory / f"{locale}.json"
        if path.is_file():
            with open(path, encoding="utf-8-sig") as f:
                try:
                    locales[locale] = json.load(f)
                except json.JSONDecodeError as exc:
                    raise ValueError(f"error: {path} is not valid JSON: {exc}")
        else:
            locales[locale] = {}
    return locales


def validate_consistency(locales: dict[str, dict]) -> str | None:
    base = locales.get(BASE_LOCALE)
    if not isinstance(base, dict):
        return f"{BASE_LOCALE}: not an object"
    base_keys = set(base)
    problems = []
    for locale, strings in locales.items():
        if locale == BASE_LOCALE:
            continue
        if not isinstance(strings, dict):
            problems.append(f"{locale}: not an object")
            continue
        keys = set(strings)
        if not keys:
            continue
        base_info = base.get("__info_plist__")
        locale_info = strings.get("__info_plist__")
        if isinstance(base_info, dict) and isinstance(locale_info, dict) and base_info and locale_info:
            missing_inner = sorted(set(base_info) - set(locale_info))
            extra_inner = sorted(set(locale_info) - set(base_info))
            if missing_inner or extra_inner:
                detail = []
                if missing_inner:
                    detail.append("__info_plist__ missing keys: " + ", ".join(missing_inner))
                if extra_inner:
                    detail.append("__info_plist__ extra keys: " + ", ".join(extra_inner))
                problems.append(f"{locale}: " + "; ".join(detail))
        missing = sorted(base_keys - keys)
        extra = sorted(keys - base_keys)
        if missing or extra:
            detail = []
            if missing:
                detail.append("missing keys: " + ", ".join(missing))
            if extra:
                detail.append("extra keys: " + ", ".join(extra))
            problems.append(f"{locale}: " + "; ".join(detail))
        for key in base_keys & keys:
            source_variants = _string_variants(base[key])
            if not source_variants:
                continue
            expected = _format_arguments(source_variants[0])
            if any(_format_arguments(text) != expected for text in _string_variants(strings[key])):
                problems.append(f"{locale}: {key}: formatting arguments differ from {BASE_LOCALE}")
    return "; ".join(problems) if problems else None


def _localizations_for(locales: dict[str, dict], scope: str | None, key: str) -> dict:
    """Build the xcstrings localizations map for a key, skipping empty locales."""
    result = {}
    for locale in LOCALES:
        source = locales.get(locale)
        if not isinstance(source, dict):
            continue
        if scope:
            section = source.get(scope)
            value = section.get(key) if isinstance(section, dict) else None
        else:
            value = source.get(key)
        if isinstance(value, dict) and "plural" in value:
            result[locale] = {"variations": {"plural": {
                quantity: {"stringUnit": {"state": "translated", "value": text}}
                for quantity, text in value["plural"].items()
            }}}
        elif value:
            result[locale] = {"stringUnit": {"state": "translated", "value": value}}
    return result


def write_ios(locales: dict[str, dict], out_dir: Path | str) -> None:
    """Emit UI and system property-list string catalogs into out_dir."""
    out_dir = Path(out_dir)
    _mkdir(out_dir)
    base = locales.get(BASE_LOCALE, {})
    strings = {}
    info_strings = {}
    for key in base:
        if key.startswith(DESKTOP_WEB_ONLY_PREFIX):
            continue
        if key == "__info_plist__":
            info = base["__info_plist__"]
            if not isinstance(info, dict):
                continue
            for plist_key in info:
                localizations = _localizations_for(locales, "__info_plist__", plist_key)
                if localizations:
                    info_strings[plist_key] = {"localizations": localizations}
        else:
            localizations = _localizations_for(locales, None, key)
            if localizations:
                strings[key] = {"localizations": localizations}
    catalog = {
        "sourceLanguage": BASE_LOCALE,
        "version": "1.0",
        "strings": dict(sorted(strings.items())),
    }
    _write_text(out_dir / "Localizable.xcstrings", json.dumps(catalog, ensure_ascii=False, indent=2) + "\n")
    # System permission dialogs and the launcher name read the InfoPlist table,
    # not Localizable. Compiling this catalog emits <locale>.lproj/InfoPlist.strings.
    info_catalog = {
        "sourceLanguage": BASE_LOCALE,
        "version": "1.0",
        "strings": dict(sorted(info_strings.items())),
    }
    _write_text(out_dir / "InfoPlist.xcstrings", json.dumps(info_catalog, ensure_ascii=False, indent=2) + "\n")


def _xml_escape_text(s: str) -> str:
    return (
        s.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("'", "\\'")
        .replace('"', '\\"')
        .replace("%", "%%")
        # A literal newline in the XML text node is legal XML but not what
        # Android's string-resource format expects: the two-character escape
        # `\n` is required for it to render as a line break rather than
        # collapsing per XML whitespace rules. Source JSON values use real
        # newline characters (e.g. mcp_transport_description_prefix), so they
        # must be re-encoded here rather than passed through.
        .replace("\n", "\\n")
    )


def _android_escape(value: str) -> str:
    """Escape a string for Android strings.xml.

    Source values are plain text. A literal '%' is doubled to '%%' so Android
    renders it literally. Exception: '%' followed by an optional argument index,
    flags, width/precision, and a letter is treated as a format placeholder and
    left intact (e.g. "%1$d", "%s"). Already escaped "%%" stays escaped once.
    A literal percent directly before a letter
    (e.g. "100%x") therefore stays "100%x" and would be formatted at runtime —
    author such literals as "100%%x" in the source JSON instead.
    """
    out = []
    last = 0
    for m in _ANDROID_PLACEHOLDER.finditer(value):
        out.append(_xml_escape_text(value[last : m.start()]))
        out.append(m.group(0))
        last = m.end()
    out.append(_xml_escape_text(value[last:]))
    return "".join(out)


def write_android(locales: dict[str, dict], out_dir: Path | str) -> None:
    """Emit strings.xml variants into out_dir (only for non-empty locales)."""
    out_dir = Path(out_dir)
    _mkdir(out_dir)
    base = locales.get(BASE_LOCALE, {})
    keys = [k for k in base if k != "__info_plist__" and not k.startswith(DESKTOP_WEB_ONLY_PREFIX) and _ANDROID_NAME.match(k)]
    for locale in LOCALES:
        source = locales.get(locale, {})
        values = {}
        for key in keys:
            value = source.get(key) if isinstance(source, dict) else None
            if isinstance(value, dict):
                # Android plurals are a <plurals> resource, which this generator
                # does not write; keep plural keys iOS-only (a key with a space).
                raise ValueError(f"error: {locale}.json: {key} is a plural; plurals are iOS-only")
            if value:
                values[key] = value
        if not values:
            continue
        target = out_dir / ANDROID_VALUES_DIRS.get(locale, f"values-{locale}")
        _mkdir(target)
        lines = ['<?xml version="1.0" encoding="utf-8"?>', "<resources>"]
        for key, value in values.items():
            lines.append(f'    <string name="{key}">{_android_escape(value)}</string>')
        lines.append("</resources>")
        _write_text(target / "strings.xml", "\n".join(lines) + "\n")


def _teams_text_sources(repo_root: Path) -> list[Path]:
    """The TypeScript files whose references decide which keys the Teams text bundle carries."""
    files: list[Path] = []
    for root_name in TEAMS_TEXT_ROOTS:
        root = repo_root / root_name
        if not root.is_dir():
            continue
        for path in sorted(root.rglob("*")):
            if path.suffix not in (".ts", ".tsx") or "node_modules" in path.parts:
                continue
            if path.name.endswith((".test.ts", ".test.tsx", ".d.ts", ".generated.ts")):
                continue
            if root_name in TEAMS_TEXT_OWN_ROOTS or _TEAMS_TEXT_IMPORT.search(path.read_text(encoding="utf-8")):
                files.append(path)
    return files


def scan_teams_keys(repo_root: Path | str) -> dict[str, list[str]]:
    """Catalog key -> where it is referenced (`file:line`), over the Teams UI sources."""
    repo_root = Path(repo_root)
    refs: dict[str, list[str]] = {}
    for path in _teams_text_sources(repo_root):
        text = path.read_text(encoding="utf-8")
        for pattern in (_TEAMS_CALL_KEY, _TEAMS_FAMILY_KEY):
            for match in pattern.finditer(text):
                where = f"{path.relative_to(repo_root).as_posix()}:{text.count(chr(10), 0, match.start()) + 1}"
                found = refs.setdefault(match.group(2), [])
                if where not in found:
                    found.append(where)
    return refs


def _ts_string(value: str) -> str:
    escaped = (
        value.replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n").replace("\r", "\\r")
        .replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    )
    return f"'{escaped}'"


def render_teams_text(locales: dict[str, dict], refs: dict[str, list[str]], types_file: str = TEAMS_TEXT_FILE.name) -> dict[Path, str]:
    """Generate the shared key types and independent language modules."""
    problems = []
    for key in sorted(refs):
        where = ", ".join(refs[key][:3]) + (", ..." if len(refs[key]) > 3 else "")
        if not isinstance(locales.get("en", {}).get(key), str):
            problems.append(f"{key} ({where}) is not in en.json")
            continue
        for locale in TEAMS_TEXT_LOCALES:
            value = locales.get(locale, {}).get(key)
            if not isinstance(value, str) or not value:
                problems.append(f"{key} ({where}) has no plain text in {locale}.json")
            elif _TEAMS_IOS_PLACEHOLDER.search(value):
                problems.append(f"{key} ({where}) uses an iOS placeholder in {locale}.json; reference the `_fmt` key, whose value has %1$s")
    if problems:
        raise ValueError("error: the Teams UI references catalog keys that cannot be bundled: " + "; ".join(problems))
    header = "// Generated by resources/translations/generate.py. Do not edit: change resources/translations/*.json and run it again."
    lines = [
        header,
        "",
        "export type TeamsLocale = " + " | ".join(_ts_string(locale) for locale in TEAMS_TEXT_LOCALES) + ";",
        "",
    ]
    keys = sorted(refs)
    if keys:
        lines.append("export type TeamsKey =")
        lines.extend(f"  | {_ts_string(key)}" for key in keys)
        lines[-1] += ";"
    else:
        lines.append("export type TeamsKey = never;")
    files = {Path(types_file): "\n".join([*lines, ""])}
    for locale in TEAMS_TEXT_LOCALES:
        lines = [
            header,
            f"import type {{ TeamsKey }} from '../{Path(types_file).stem}.js';",
            "",
            "export const text: Readonly<Record<TeamsKey, string>> = {",
        ]
        lines.extend(f"  {key}: {_ts_string(locales[locale][key])}," for key in keys)
        lines += ["};", ""]
        files[Path("i18n") / f"{locale}.generated.ts"] = "\n".join(lines)
    # The browser viewer needs only these labels, independently of the Teams UI.
    tools = sorted(key for key in locales["en"] if key.startswith("chat_tool_group_"))
    if tools:
        lines = [header, "", "export const toolLabels: Readonly<Record<string, { en: string; zh: string }>> = {"]
        for key in tools:
            en, zh = _ts_string(locales["en"][key]), _ts_string(locales["zh-Hans"][key])
            lines.append(f"  {key}: {{ en: {en}, zh: {zh} }},")
        files[Path("i18n/tool-groups.generated.ts")] = "\n".join([*lines, "};", ""])
    return files


def write_teams_text(locales: dict[str, dict], out_path: Path | str, repo_root: Path | str) -> int:
    """Write the Teams text bundle; returns how many keys it holds."""
    out_path = Path(out_path)
    refs = scan_teams_keys(repo_root)
    for path, text in render_teams_text(locales, refs, out_path.name).items():
        target = out_path.parent / path
        _mkdir(target.parent)
        _write_text(target, text)
    return len(refs)


# Hand-maintained Android resource files that intentionally live alongside
# generator output and are NOT produced by this script (see
# apps/android/native/app/src/main/res/values/strings_conversation_extra.xml's own
# header comment for why a separate file exists). Excluded from the orphan
# scan below so they don't get flagged as stray generator output.
# ⚠️ Mirror this against ANDROID_COMPANION_STRINGS_FILES in
# scripts/checks/check_i18n_pairing.py if it changes.
ANDROID_KNOWN_COMPANION_BASENAMES = {"strings_conversation_extra.xml"}


def _generator_produced_files(out_dir: Path, kind: str) -> list[Path]:
    """Relative paths under out_dir that the generator owns (for the orphan scan)."""
    if kind == "ios":
        return [Path(name) for name in ("Localizable.xcstrings", "InfoPlist.xcstrings")
                if (out_dir / name).exists()]
    produced = []
    # Previously this only ever looked for "strings.xml" directly inside each
    # values* directory, so any OTHER strings*.xml sitting there (stray,
    # stale, or simply misspelled) was invisible to the stale/orphan scan
    # below. Scope stays to values*/ (not layout/, drawable/, mipmap/, xml/
    # etc. — those hold unrelated Android resources this generator has no
    # opinion on) and to the "strings*.xml" family specifically (values/ also
    # legitimately holds colors.xml, themes.xml and other non-string resource
    # types this generator never touches), but within that family it now
    # matches every file, not just the one literal name, and explicitly
    # allowlists the ones known to be hand-maintained on purpose.
    for dir_path in sorted(out_dir.glob("values*")):
        if not dir_path.is_dir():
            continue
        for path in sorted(dir_path.glob("strings*.xml")):
            if path.name in ANDROID_KNOWN_COMPANION_BASENAMES:
                continue
            produced.append(path.relative_to(out_dir))
    return produced


def stale_problems(locales: dict[str, dict], ios_out: Path, android_out: Path, teams_out: Path | None = None, repo_root: Path | None = None) -> list:
    """Regenerate into a temp dir and compare the committed outputs."""
    problems = []
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        write_ios(locales, tmp_dir / "ios")
        write_android(locales, tmp_dir / "android")
        generated_ios = {Path("Localizable.xcstrings"), Path("InfoPlist.xcstrings")}
        for rel in generated_ios:
            committed = ios_out / rel
            generated = tmp_dir / "ios" / rel
            if not committed.exists():
                problems.append(f"error: missing generated file {committed}; run generate.py")
            else:
                try:
                    catalog = json.loads(committed.read_text(encoding="utf-8"))
                except json.JSONDecodeError:
                    catalog = None
                if catalog != json.loads(generated.read_text(encoding="utf-8")):
                    problems.append(f"error: {committed} is out of date; run generate.py")
        generated_android = set()
        for xml in sorted((tmp_dir / "android").rglob("*.xml")):
            rel = xml.relative_to(tmp_dir / "android")
            generated_android.add(rel)
            committed = android_out / rel
            if not committed.exists():
                problems.append(f"error: missing generated file {committed}; run generate.py")
            elif xml.read_bytes() != committed.read_bytes():
                problems.append(f"error: {committed} is out of date; run generate.py")
        for rel in _generator_produced_files(ios_out, "ios"):
            if rel not in generated_ios:
                problems.append(f"error: unexpected file (orphaned?): {ios_out / rel}; run generate.py")
        for rel in _generator_produced_files(android_out, "android"):
            if rel not in generated_android:
                problems.append(f"error: unexpected file (orphaned?): {android_out / rel}; run generate.py")
        if teams_out is not None:
            refs = scan_teams_keys(repo_root if repo_root is not None else Path(__file__).resolve().parent.parent.parent)
            for path, text in render_teams_text(locales, refs, teams_out.name).items():
                committed = teams_out.parent / path
                if not committed.exists():
                    problems.append(f"error: missing generated file {committed}; run generate.py")
                elif committed.read_bytes() != text.encode("utf-8"):
                    problems.append(f"error: {committed} is out of date; run generate.py")
    return problems


def main(argv=None):
    parser = argparse.ArgumentParser(description="Generate iOS/Android localization resources.")
    parser.add_argument("--ios-out", metavar="DIR", help="output directory for iOS Localizable.xcstrings")
    parser.add_argument("--android-out", metavar="DIR", help="output directory for Android strings.xml variants")
    parser.add_argument("--teams-out", metavar="FILE", help="output file for Teams text types, with language modules in a sibling i18n/ directory")
    parser.add_argument("--check", action="store_true", help="validate consistency only; write nothing")
    args = parser.parse_args(argv)

    repo_root = Path(__file__).resolve().parent.parent.parent
    try:
        locales = load_locales(Path(__file__).resolve().parent)
    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 1

    error = validate_consistency(locales)
    if error:
        print(f"INCONSISTENT: {error}", file=sys.stderr)
        return 1

    if not locales.get(BASE_LOCALE):
        print("error: zh-Hans.json has no keys; refusing to write empty resources", file=sys.stderr)
        return 1

    ios_out = Path(args.ios_out) if args.ios_out else repo_root / "apps" / "ios" / "native" / "Resources"
    android_out = (
        Path(args.android_out) if args.android_out else repo_root / "apps" / "android" / "native" / "app" / "src" / "main" / "res"
    )

    if args.check and (args.ios_out or args.android_out or args.teams_out):
        print("error: --check cannot be combined with --ios-out, --android-out or --teams-out", file=sys.stderr)
        return 1

    # A run into custom directories (the tests) leaves the committed bundle alone unless --teams-out names where it goes.
    teams_out = Path(args.teams_out) if args.teams_out else (None if (args.ios_out or args.android_out) else repo_root / TEAMS_TEXT_FILE)

    try:
        if args.check:
            problems = stale_problems(locales, ios_out, android_out, repo_root / TEAMS_TEXT_FILE, repo_root)
            if problems:
                print("\n".join(problems), file=sys.stderr)
                return 1
        else:
            write_ios(locales, ios_out)
            write_android(locales, android_out)
            if teams_out is not None:
                write_teams_text(locales, teams_out, repo_root)
    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 1

    n_keys = len(locales.get(BASE_LOCALE, {}))
    print(f"OK: {n_keys} keys, {len(LOCALES)} locales")
    return 0


if __name__ == "__main__":
    sys.exit(main())
