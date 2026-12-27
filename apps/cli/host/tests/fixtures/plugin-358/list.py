"""Compare installed plugin rows without importing another product's builtins.

python3 list.py /absolute/path/to/claude /absolute/path/to/lingxi-cli
"""
import difflib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from compare import PLUGIN_METADATA, PRODUCT_SETTINGS, REFERENCE_SETTINGS, write


def seed(state):
    plugins = state / "plugins"
    market = plugins / "marketplaces/demo"
    installed = {}
    entries = []
    for name in ["zeta", "alpha"]:
        path = plugins / "cache/demo" / name / "1.2.3"
        installed[name + "@demo"] = [{
            "scope": "user", "installPath": str(path), "version": "1.2.3",
            "installedAt": "2026-01-10T00:00:00.000Z", "lastUpdated": "2026-12-24T10:11:12.333Z",
        }]
        manifest = {"name": name, "version": "1.2.3", "description": "Demo tool"}
        if name == "alpha":
            manifest["mcpServers"] = [{"abc": {
                "command": "echo", "args": ["${CLAUDE_PLUGIN_ROOT}", "${user_config.foo}"],
                "env": {"VAR": "${HOME}"},
            }}]
            manifest["userConfig"] = {"foo": {"type": "string", "title": "Option", "description": "Test"}}
            write(path / ".mcp.json", {"mcpServers": {
                "z": {"command": "echo"},
                "remote": {
                    "type": "http", "url": "https://example.test", "headers": {"X-Value": "${HOME}"},
                    "oauth": {"clientId": "foo", "callbackPort": 1234},
                },
            }})
        write(path / PLUGIN_METADATA / "plugin.json", manifest)
        write(market / name / PLUGIN_METADATA / "plugin.json", manifest)
        entries.append({"name": name, "source": "./" + name, "description": "Old", "version": "1.2.3"})
        for file, size in [("first", 1024), ("sub/second", 256 if name == "alpha" else 512)]:
            data = plugins / "data" / (name + "-demo") / file
            data.parent.mkdir(parents=True, exist_ok=True)
            data.write_bytes(b"x" * size)
    entries.append({"name": "fresh", "source": "./fresh", "description": "Available", "version": "2.0.0"})
    write(market / PLUGIN_METADATA / "marketplace.json",
          {"name": "demo", "owner": {"name": "Demo"}, "plugins": entries})
    write(plugins / "known_marketplaces.json", {"demo": {
        "source": {"source": "github", "repo": "example/demo-market"},
        "installLocation": str(market), "lastUpdated": "2026-01-02T00:00:00.000Z",
    }})
    write(plugins / "installed_plugins.json", {"version": 2, "plugins": installed})
    write(state / "settings.json", {"enabledPlugins": {"alpha@demo": True, "zeta@demo": False}})


def without_native_builtins(flags, stdout):
    # Keep original bytes on either side of the native-only builtin rows.
    if "--json" not in flags:
        return stdout.partition(b"Built-in plugins:")[0]
    if not stdout:
        return stdout
    value = json.loads(stdout)
    wrapped = isinstance(value, dict)
    rows = value["installed"] if wrapped else value
    assert [row["id"] for row in rows[:2]] == ["alpha@demo", "zeta@demo"]
    assert rows[2:] and all(row["id"].endswith("@builtin") for row in rows[2:])
    marker = b',\n    {\n      "id": "cc-plugin-' if wrapped else b',\n  {\n    "id": "cc-plugin-'
    prefix, separator, tail = stdout.partition(marker)
    assert separator
    if not wrapped:
        return prefix + b"\n]\n"
    suffix = b'\n  ],\n  "available":'
    return prefix + suffix + tail.split(suffix, 1)[1]


def compare(root, reference, candidate):
    state = root / "home/state"
    cwd = root / "project"
    cwd.mkdir()
    seed(state)
    env = {
        "PATH": os.environ["PATH"], "HOME": str(root / "home"),
        "CLAUDE_CONFIG_DIR": str(state), "LINGXI_CONFIG_DIR": str(state), "LINGXI_DATA_DIR": str(state),
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8",
        # Keep --available limited to the seeded local marketplace. The
        # reference can otherwise append a changing remote catalog.
        "HTTP_PROXY": "http://127.0.0.1:1", "HTTPS_PROXY": "http://127.0.0.1:1", "ALL_PROXY": "http://127.0.0.1:1",
    }

    def capture(binary, *args):
        return subprocess.run([binary, *args], cwd=cwd, capture_output=True, env=env, timeout=90)

    if not capture(reference, "--version").stdout.startswith(b"2.1.358 "):
        raise RuntimeError("This comparison requires Claude Code 2.1.358")
    failures = 0
    cases = ["--json", "--json --data-size", "--data-size alpha@demo --json",
             "--json --available --data-size", "--json --data-size absent", "--json --data-size alpha",
             "", "--data-size bad", "--available"]
    for flags in cases:
        a, b = [capture(exe, "plugin", "list", *flags.split()) for exe in [reference, candidate]]
        expected = without_native_builtins(flags, a.stdout)
        equal = (expected, a.stderr, a.returncode) == (b.stdout, b.stderr, b.returncode)
        print("PASS" if equal else "FAIL", flags, a.returncode, b.returncode, flush=True)
        if not equal:
            failures += 1
            print("".join(difflib.unified_diff(expected.decode().splitlines(True), b.stdout.decode().splitlines(True))))
            print("stderr", a.stderr, b.stderr)
    print(f"{len(cases) - failures}/{len(cases)} installed-row matches")

    # projectEnabled always describes the project's own file, even when it
    # is excluded from the effective setting sources. The selected layers
    # control enabled, manifest details, and override advice.
    for dot_dir in [REFERENCE_SETTINGS, PRODUCT_SETTINGS]:
        write(cwd / dot_dir / "settings.json", {"enabledPlugins": {"alpha@demo": False, "zeta@demo": True}})
        write(cwd / dot_dir / "settings.local.json", {"enabledPlugins": {"alpha@demo": True, "zeta@demo": False}})
    scoped = [("user", "--json"), ("project", "--json"), ("local", "--json"),
              ("project,local", "--json"), ("", "--json"), ("project", "")]
    scoped_failures = 0
    for sources, flags in scoped:
        a, b = [capture(exe, "--setting-sources", sources, "plugin", "list", *flags.split())
                for exe in [reference, candidate]]
        expected = without_native_builtins(flags, a.stdout)
        equal = (expected, a.stderr, a.returncode) == (b.stdout, b.stderr, b.returncode)
        print("PASS" if equal else "FAIL", "--setting-sources", repr(sources), flags, flush=True)
        if not equal:
            scoped_failures += 1
            print("".join(difflib.unified_diff(expected.decode().splitlines(True), b.stdout.decode().splitlines(True))))
            print("stderr", a.stderr, b.stderr)
    print(f"{len(scoped)-scoped_failures}/{len(scoped)} scoped-list matches")
    failures += scoped_failures
    return int(bool(failures))


if __name__ == "__main__":
    with TemporaryDirectory(prefix="plugin-list-358-") as directory:
        sys.exit(compare(Path(directory).resolve(), *(Path(arg).resolve() for arg in sys.argv[1:])))
