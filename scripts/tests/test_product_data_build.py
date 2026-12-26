#!/usr/bin/env python3
"""Exercise Cloud Build's cache routing without a Docker daemon or registry."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


DEPLOY = Path(__file__).resolve().parents[2] / "apps/firebase/deploy"


class ProductDataBuildTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.context = Path(temp.name)
        self.core = self.context / "lingxi-data"
        (self.core / "src").mkdir(parents=True)
        for name in ("Cargo.lock", "Cargo.toml", "src/main.rs"):
            (self.core / name).write_text(name)
        shutil.copyfile(DEPLOY / "product-data.Dockerfile", self.context / "Dockerfile")
        docker = self.context / "docker"
        docker.write_text("""#!/bin/sh
if [ "$1" = image ]; then
    printf '%s@sha256:%064d\\n' "${5%:*}" 1
    exit 0
fi
echo "$@"
if [ "$1" = pull ]; then exit "$MISS"; fi
""")
        docker.chmod(0o755)

    def commands(self, *, miss=False, project="test"):
        env = dict(os.environ, PATH=f"{self.context}:{os.environ['PATH']}",
                   IMAGE="us-central1-docker.pkg.dev/test/release/product-data:v1",
                   BUILD_PROJECT=project, MISS=str(int(miss)))
        return subprocess.run(["bash", str(DEPLOY / "build-product-data.sh")],
                              cwd=self.context, env=env, text=True, capture_output=True,
                              check=True).stdout.splitlines()

    def test_only_dependencies_are_published_on_cold_build(self):
        pull, deps, final, push = self.commands(miss=True)
        cache = pull.split()[1]
        self.assertRegex(cache, r"product-data-deps:linux-amd64-[a-f0-9]{64}$")
        self.assertIn("--target dependencies", deps)
        self.assertIn("--tag " + cache, deps)
        self.assertIn("product-data:v1", final)
        self.assertEqual(push, "push " + cache)
        dockerfile = (self.context / "Dockerfile").read_text()
        dependencies, source = dockerfile.split("FROM dependencies AS core")
        self.assertNotIn("COPY lingxi-data/src", dependencies)
        self.assertIn("cargo clean --release --package lingxi-data", dependencies)
        self.assertLess(source.index("COPY lingxi-data/src"), source.index("cargo build --frozen"))

    def test_business_changes_reuse_cache_but_build_inputs_invalidate_it(self):
        pull, build = self.commands()
        self.assertIn("--cache-from " + pull.split()[1].split(":")[0] + "@sha256:", build)
        (self.core / "src/main.rs").write_text("changed")
        self.assertEqual(self.commands(), [pull, build])
        for file in (self.core / "Cargo.toml", self.core / "Cargo.lock", self.context / "Dockerfile"):
            file.write_text("new input")
            new_pull = self.commands()[0]
            self.assertNotEqual(pull, new_pull)
            pull = new_pull

    def test_foreign_project_is_rejected(self):
        with self.assertRaises(subprocess.CalledProcessError) as error:
            self.commands(project="other")
        self.assertFalse(error.exception.stdout)


if __name__ == "__main__":
    unittest.main()
