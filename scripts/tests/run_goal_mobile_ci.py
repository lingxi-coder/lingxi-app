#!/usr/bin/env python3
"""Run the native client suites with the Goal provider and require a passing lifecycle test."""

import argparse
import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import threading
import time
import xml.etree.ElementTree as ET

from http.server import ThreadingHTTPServer

from goal_mobile_oracle import GoalOracle

ROOT = Path(__file__).resolve().parents[2]
ANDROID = ROOT / "apps/android/native"
IOS = ROOT / "apps/ios/native"


def android(address, port, rootfs_evidence):
    socket = f"tcp:{port}"
    subprocess.run(["adb", "reverse", socket, socket], check=True)
    try:
        started = time.time()
        subprocess.run([
            "./gradlew", "--no-parallel", "--max-workers=1",
            "-Pkotlin.daemon.jvmargs=-Xmx3072m",
            f"-PlingxiRootfsEvidenceDir={rootfs_evidence}",
            f"-Pandroid.testInstrumentationRunnerArguments.goalOracle={address}",
            ":app:connectedPlayDebugAndroidTest",
        ], cwd=ANDROID, check=True)
        results = ANDROID / "app/build/outputs/androidTest-results/connected"
        passed = []
        for report in results.rglob("TEST-*.xml"):
            if report.stat().st_mtime < started:
                continue
            for case in ET.parse(report).iter("testcase"):
                if (case.get("classname", "").endswith(".GoalNativeLifecycleTest")
                        and case.get("name") == "workspaceTrustAndGoalLifecycle"):
                    passed.append(all(case.find(tag) is None for tag in ("failure", "error", "skipped")))
        if not passed or not all(passed):
            raise RuntimeError("Android Goal lifecycle test did not pass")
    finally:
        subprocess.run(["adb", "reverse", "--remove", socket], check=True)


def ios(address, simulator):
    destination = ["-destination", f"platform=iOS Simulator,id={simulator}"]
    with tempfile.TemporaryDirectory(prefix="goal-ios-", dir=os.environ.get("RUNNER_TEMP")) as tmp:
        derived = Path(tmp) / "build"
        result = Path(tmp) / "results.xcresult"
        subprocess.run([
            "xcodebuild", "build-for-testing", "-scheme", "LingxiCode",
            "-derivedDataPath", str(derived), *destination,
        ], cwd=IOS, check=True)
        [run_file] = (derived / "Build/Products").glob("*.xctestrun")
        with run_file.open("rb") as source:
            test_run = plistlib.load(source)
        if "TestConfigurations" in test_run:
            targets = [target for configuration in test_run["TestConfigurations"]
                       for target in configuration["TestTargets"]]
        else:
            targets = [test_run["LingxiCodeTests"]]
        unit_tests = [target for target in targets if target.get("BlueprintName") == "LingxiCodeTests"
                      or "LingxiCodeTests.xctest" in target.get("TestBundlePath", "")]
        if not unit_tests:
            raise RuntimeError("Xcode generated no LingxiCodeTests target")
        for target in unit_tests:
            target.setdefault("EnvironmentVariables", {})["GOAL_ORACLE"] = address
        with run_file.open("wb") as output:
            plistlib.dump(test_run, output)
        subprocess.run([
            "xcodebuild", "test-without-building", "-xctestrun", str(run_file),
            "-resultBundlePath", str(result), *destination,
        ], cwd=IOS, check=True)
        report = json.loads(subprocess.check_output([
            "xcrun", "xcresulttool", "get", "test-results", "tests", "--path", str(result),
        ]))
        nodes = list(report["testNodes"])
        outcomes = []
        while nodes:
            node = nodes.pop()
            nodes.extend(node.get("children", []))
            if node.get("nodeIdentifier", "").endswith(
                "GoalNativeLifecycleTests/testWorkspaceTrustAndGoalLifecycle()"
            ) or node.get("name") == "testWorkspaceTrustAndGoalLifecycle()":
                outcomes.append(node.get("result"))
        if not outcomes or any(outcome != "Passed" for outcome in outcomes):
            raise RuntimeError(f"iOS Goal lifecycle test did not pass: {outcomes}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="platform", required=True)
    subcommands.add_parser("android").add_argument("--rootfs-evidence", required=True)
    subcommands.add_parser("ios").add_argument("--simulator", required=True)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), GoalOracle) as server:
        worker = threading.Thread(target=server.serve_forever)
        worker.start()
        try:
            port = server.server_port
            address = f"http://127.0.0.1:{port}"
            if args.platform == "android":
                android(address, port, args.rootfs_evidence)
            else:
                ios(address, args.simulator)
        finally:
            server.shutdown()
            worker.join()


if __name__ == "__main__":
    main()
