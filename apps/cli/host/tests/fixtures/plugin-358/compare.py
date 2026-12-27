"""Compare stdout, stderr and exit status for installed binaries.

python3 compare.py /absolute/path/to/claude /absolute/path/to/lingxi-cli
Both programs use separate temporary homes, the same fixture paths and no
external provider, credentials or external MCP processes. Both receive a
local installed-plugin fixture. Compare captured bytes without filtering.
"""
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory
import json
import os
import sys

HERE = Path(__file__).resolve().parents[3]
PLUGIN_METADATA = ".claude-plugin"
REFERENCE_SETTINGS = ".claude"
PRODUCT_SETTINGS = ".lingxi"
SCHEMA = {
    "endpoint": {"type": "string", "title": "Endpoint", "description": "Server", "required": True},
    "debug": {"type": "boolean", "title": "Debug", "description": "Debug mode", "default": True},
    "limit": {"max": 20, "title": "Max count", "type": "number", "description": "Limit", "default": 2, "min": 1},
}


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def compare(root, reference, candidate):
    def cli(exe, *args, stdin=b""):
        home = root / ("native" if exe == reference else "candidate")
        home.mkdir(exist_ok=True)
        env = {
            "HOME": str(home),
            "PATH": os.environ["PATH"],
            "CLAUDE_CONFIG_DIR": str(home / REFERENCE_SETTINGS),
            "LINGXI_CONFIG_DIR": str(home / PRODUCT_SETTINGS),
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
            "NO_COLOR": "1",
        }
        p = run([exe, *args], env=env, cwd=root, input=stdin, capture_output=True, timeout=90)
        return (p.returncode, p.stdout, p.stderr)

    if not cli(reference, "--version")[1].startswith(b"2.1.358 "):
        raise RuntimeError("This comparison requires Claude Code 2.1.358")
    mixed = HERE / "src/commands/plugin/validation/fixtures/manifest.json"
    fixtures = {
        "minimal": {"name": "demo"},
        "mixed": json.loads(mixed.read_text()),
        "invalid": {"name": "bad", "mcpServers": {"bad": {"type": "http", "url": 42}}},
        "variable": {"name": "option", "mcpServers": {"a": {"command": "echo", "args": ["${user_config.x}"]}}},
        "files": {"name": "demo", "mcpServers": "./servers.json"},
    }
    for folder, manifest in fixtures.items():
        write(root / folder / PLUGIN_METADATA / "plugin.json", manifest)
    write(root / "files/servers.json", {"mcpServers": {"beta": {"command": "test"}}})
    write(root / "files/.mcp.json", {"alpha": {"command": "echo"}})
    write(root / "market" / PLUGIN_METADATA / "marketplace.json",
          {"name": "sample", "owner": {"name": "Test"}, "plugins": [{"name": "demo", "source": "./plugins/demo"}]})
    write(root / "market/plugins/demo" / PLUGIN_METADATA / "plugin.json",
          {"name": "demo", "version": "1.0.0", "userConfig": SCHEMA})

    # Configure an already-installed plugin. Installing via the production
    # CLI on macOS separately requires LingXi's signed Credential Broker.
    timestamp = "2026-01-01T00:00:00.000Z"
    for config in [root / "native" / REFERENCE_SETTINGS, root / "candidate" / PRODUCT_SETTINGS]:
        cache = config / "plugins/cache/sample/demo/1.0.0"
        write(cache / PLUGIN_METADATA / "plugin.json",
              {"name": "demo", "version": "1.0.0", "userConfig": SCHEMA})
        write(config / "plugins/known_marketplaces.json", {"sample": {
            "source": {"source": "directory", "path": str(root / "market")},
            "installLocation": str(root / "market"), "lastUpdated": timestamp,
        }})
        write(config / "plugins/installed_plugins.json", {"version": 2, "plugins": {
            "demo@sample": [{"scope": "user", "installPath": str(cache), "version": "1.0.0",
                             "installedAt": timestamp, "lastUpdated": timestamp,
                             "entryDeclarations": {"strict": True, "relativeSource": "./plugins/demo"}}],
        }})
        write(config / "settings.json", {"enabledPlugins": {"demo@sample": True}})

    cases = [(("validate", folder, *flags), b"") for folder in fixtures
             for flags in [(), ("--json",), ("--profile", "directory", "--json")]]
    cases += [(("validate", "minimal", "--strict", "--json"), b""),
              (("validate", "missing", "--json"), b"")]
    configure = ("configure", "demo@sample", "--json")
    cases.append((configure, b""))
    for data in [{"debug": "bad"}, {"limit": "0"}, {"other": "x"}, {"endpoint": "one\ntwo"},
                 {"endpoint": "localhost", "debug": "off", "limit": "12"}]:
        cases.append(((*configure, "--values-stdin"), json.dumps(data).encode()))
    cases.append((configure, b""))
    failures = []
    for args, data in cases:
        a, b = [cli(exe, "plugin", *args, stdin=data) for exe in [reference, candidate]]
        if a != b:
            failures.append(args)
            print(f"FAIL {args}", flush=True)
            for field, x, y in zip(("exit", "stdout", "stderr"), a, b):
                if x == y:
                    continue
                if isinstance(x, int):
                    print(field, x, y)
                else:
                    offset = next((i for i, (m, n) in enumerate(zip(x, y)) if m != n), min(len(x),len(y)))
                    print(field, offset, x[offset:offset+160], y[offset:offset+160])
        else:
            print(f"PASS {args}", flush=True)
    print(f"{len(cases)-len(failures)}/{len(cases)} exact matches")
    return int(bool(failures))


if __name__ == "__main__":
    with TemporaryDirectory(prefix="plugin-358-") as directory:
        sys.exit(compare(Path(directory).resolve(), *(Path(arg).resolve() for arg in sys.argv[1:])))
