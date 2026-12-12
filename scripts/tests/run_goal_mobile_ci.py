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


def android(address, port, rootfs_evidence, variant, include_regressions):
    socket = f"tcp:{port}"
    command = [
        "./gradlew", "--no-parallel", "--max-workers=1",
        "-Pkotlin.daemon.jvmargs=-Xmx3072m",
        f"-PlingxiRootfsEvidenceDir={rootfs_evidence}",
        f":app:connected{variant.capitalize()}DebugAndroidTest",
    ]
    test_class = "com.lingxi.code.conversation.GoalNativeLifecycleTest"
    subprocess.run(["adb", "reverse", socket, socket], check=True)
    try:
        started = time.time()
        execution = subprocess.run([
            *command,
            f"-Pandroid.testInstrumentationRunnerArguments.goalOracle={address}",
            f"-Pandroid.testInstrumentationRunnerArguments.class={test_class}",
        ], cwd=ANDROID, check=False)
        results = ANDROID / "app/build/outputs/androidTest-results/connected"
        cases = []
        for report in results.rglob("TEST-*.xml"):
            if report.stat().st_mtime < started:
                continue
            for case in ET.parse(report).iter("testcase"):
                if (case.get("classname") == test_class
                        and case.get("name") == "workspaceTrustAndGoalLifecycle"):
                    cases.append(case)
        failures = [detail for case in cases for detail in case if detail.tag in {"failure", "error", "skipped"}]
        for failure in failures:
            print(f"{failure.tag}: {failure.get('message', '')}\n{failure.text or ''}", flush=True)
        if execution.returncode or not cases or failures:
            raise RuntimeError("Android Goal lifecycle test did not pass")
        print("Android Goal workspaceTrustAndGoalLifecycle passed", flush=True)
    finally:
        subprocess.run(["adb", "reverse", "--remove", socket], check=True)
    if include_regressions:
        subprocess.run(command, cwd=ANDROID, check=True)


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
        execution = subprocess.run([
            "xcodebuild", "test-without-building", "-xctestrun", str(run_file),
            "-resultBundlePath", str(result), *destination,
        ], cwd=IOS, check=False)
        if not result.exists():
            execution.check_returncode()
            raise RuntimeError("Xcode produced no test result bundle")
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
        print("iOS Goal testWorkspaceTrustAndGoalLifecycle passed", flush=True)
        execution.check_returncode()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="platform", required=True)
    android_parser = subcommands.add_parser("android")
    android_parser.add_argument("--rootfs-evidence", required=True)
    android_parser.add_argument("--variant", choices=("play", "direct"), default="play")
    android_parser.add_argument("--include-regressions", action="store_true")
    subcommands.add_parser("ios").add_argument("--simulator", required=True)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), GoalOracle) as server:
        worker = threading.Thread(target=server.serve_forever)
        worker.start()
        try:
            port = server.server_port
            address = f"http://127.0.0.1:{port}"
            if args.platform == "android":
                android(address, port, args.rootfs_evidence, args.variant, args.include_regressions)
            else:
                ios(address, args.simulator)
        finally:
            server.shutdown()
            worker.join()


if __name__ == "__main__":
    main()
