"""Exercise the real Teams handler, Auth, Firestore and the sibling Rust Data API on loopback."""
import argparse
from contextlib import ExitStack
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", type=Path, default=here.parents[3] / "lingxi-data")
    parser.add_argument("--binary", type=Path)
    parser.add_argument("--desktop", action="store_true", help="Also exercise the Electron task host against the local product gateway")
    parser.add_argument("--browser", action="store_true", help="Use installed Chrome and Playwright for the two card saves")
    args = parser.parse_args()
    data = args.data.resolve()
    binary = (args.binary or data / "target/debug/lingxi-data").resolve()
    if not binary.is_file():
        parser.error(f"Build lingxi-data first: {binary}")
    sys.path.insert(0, str(data / "tests"))
    from harness import Fixture, PROJECT, port, wait_port

    with tempfile.TemporaryDirectory(prefix="lx-cloud-") as tmp, ExitStack() as stack:
        fixture = Fixture(binary, Path(tmp), stack)
        fixture.setup(mysql=False)
        origin = f"https://127.0.0.1:{fixture.api}"
        env = dict(
            os.environ,
            GCLOUD_PROJECT=PROJECT,
            FIRESTORE_EMULATOR_HOST=f"127.0.0.1:{fixture.firestore}",
            FIREBASE_AUTH_EMULATOR_HOST=f"127.0.0.1:{fixture.auth}",
            NODE_EXTRA_CA_CERTS=str(fixture.ca),
            LINGXI_DATASET_ORIGIN=origin,
            LINGXI_DATASET_PAGES_BUCKET="fake",
            LINGXI_TEAM_VISUALIZATION_CHANNELS="*",
            LINGXI_CONVERSATION_DATA="1",
        )
        subprocess.run(["node", here.parent / "test/conversation-data.integration.mjs", fixture.work,
                        *(["--browser"] if args.browser else [])], check=True, env=env)
        if args.desktop:
            gateway = port()
            process, log = fixture.spawn("dataset-product", [
                "node", here.parent / "test/dataset-v2-server.mjs", str(gateway),
                origin, fixture.cert, fixture.tls_key,
            ], env)
            wait_port(gateway, process, log)
            env.pop("DATASET_V2_TEST_IAM_FILE", None)
            env["DATASET_V2_TEST_ORIGIN"] = f"https://127.0.0.1:{gateway}"
            env["DATASET_V2_OWNER_FILE"] = str(fixture.users["owner"][1])
            subprocess.run([
                "node", "--import", "../../packages/bridge-client/node_modules/tsx/dist/loader.mjs",
                "--import", "./test/register-css-test-loader.mjs", "--test", "--test-concurrency=1",
                "--test-name-pattern=Dataset v2 normal|conversation dataset offer", "test/teams-host.test.ts",
            ], cwd=here.parents[1] / "electron", env=env, check=True)


if __name__ == "__main__":
    main()
