#!/usr/bin/env python3
"""Offline checks for CI tool caches and their validation gates."""
import hashlib
import io
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import textwrap
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts/ci"))
import install_audit_tools as audit  # noqa: E402


class ToolCacheTests(unittest.TestCase):
    def test_first_install_and_verified_restore(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            builds = []

            def install(command, check):
                self.assertTrue(check)
                name = command[2]
                self.assertEqual(command, ["cargo", "install", name, "--locked", "--version", "=" + audit.TOOLS[name], "--root", str(root)])
                builds.append(name)
                executable = root / "bin" / name
                executable.parent.mkdir(exist_ok=True)
                executable.write_text(f"#!/bin/sh\necho '{name} {audit.TOOLS[name]}'\n")
                executable.chmod(0o755)

            original = subprocess.run
            def fake_run(command, **kwargs):
                if command[0] == "cargo":
                    return install(command, **kwargs)
                return original(command, **kwargs)

            with patch.object(audit.subprocess, "run", side_effect=fake_run):
                directory = audit.provision(root, require_cached=False)
                self.assertEqual(audit.provision(root, require_cached=True), directory)
                self.assertEqual(builds, list(audit.TOOLS))
                with patch.dict(audit.TOOLS, {"cargo-deny": "0.19.0"}):
                    with self.assertRaisesRegex(RuntimeError, "Expected cargo-deny"):
                        audit.provision(root, require_cached=True)
                (directory / "cargo-audit").write_text("damaged")
                with self.assertRaisesRegex(RuntimeError, "Corrupt"):
                    audit.provision(root, require_cached=True)
                (directory / "cargo-vet").unlink()
                with self.assertRaisesRegex(RuntimeError, "layout"):
                    audit.provision(root, require_cached=True)

    def test_audit_cache_keys_follow_pins_and_the_three_live_checks_remain(self):
        job = (ROOT / ".github/workflows/ci.yml").read_text().split("  supply-chain:", 1)[1]
        self.assertIn("rustc -vV", job)
        self.assertIn("runner.os", job)
        self.assertIn("runner.arch", job)
        self.assertIn("steps.audit-toolchain.outputs.digest", job)
        self.assertIn("hashFiles('scripts/ci/install_audit_tools.py')", job)
        self.assertIn("steps.audit-cache.outputs.cache-hit == 'true' && '--require-cached'", job)
        self.assertIn("github.event_name == 'push' && github.ref == 'refs/heads/main'", job)
        for check in ("cargo deny check", "cargo audit --deny warnings", "cargo vet check --locked"):
            self.assertLess(job.index("run: python3 scripts/ci/install_audit_tools.py"), job.index("run: " + check))

    def test_telemetry_cache_always_verifies_the_collector_before_extraction(self):
        job = (ROOT / ".github/workflows/telemetry.yml").read_text()
        for path in ("packages/bridge-client", "apps/electron", "apps/firebase"):
            self.assertIn(path + "/package-lock.json", job)
        self.assertIn("cache: npm", job)
        self.assertIn("env.COLLECTOR_SHA256", job)
        download, verify = job.split("      - name: Verify the pinned native collector")
        self.assertIn("steps.collector-cache.outputs.cache-hit != 'true'", download)
        head, commands = verify.split("        run: |", 1)
        self.assertNotIn("if:", head)
        commands = textwrap.dedent(commands.split("      - run:", 1)[0])
        self.assertLess(commands.index("sha256sum --check"), commands.index("tar -xzf"))
        if sys.platform == "darwin":
            # Apple's sha256sum lacks GNU --check on stdin.
            commands = commands.replace("sha256sum --check", "shasum -a 256 -c -")
        version = re.search(r"COLLECTOR_VERSION: '([^']+)'", job)[1]
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / f"otelcol-contrib_{version}_linux_amd64.tar.gz"
            with tarfile.open(archive, "w:gz") as tar:
                entry = tarfile.TarInfo("otelcol-contrib")
                entry.size = 2
                tar.addfile(entry, io.BytesIO(b"ok"))
            binary = Path(tmp) / "otelcol-contrib"
            env = dict(os.environ, RUNNER_TEMP=tmp, GITHUB_ENV=str(Path(tmp) / "env"), COLLECTOR_VERSION=version,
                       COLLECTOR_SHA256=hashlib.sha256(archive.read_bytes()).hexdigest())
            subprocess.run(["bash", "-ec", commands], env=env, check=True, capture_output=True)
            self.assertEqual(binary.read_bytes(), b"ok")
            binary.unlink()
            archive.write_bytes(archive.read_bytes() + b"changed")
            result = subprocess.run(["bash", "-ec", commands], env=env, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(binary.exists())


if __name__ == "__main__":
    unittest.main()
