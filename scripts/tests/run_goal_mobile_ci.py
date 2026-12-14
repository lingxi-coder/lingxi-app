#!/usr/bin/env python3
"""Run the native client suites with the Goal provider and require a passing lifecycle test."""

import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import tempfile
import threading
import xml.etree.ElementTree as ET

from http.server import ThreadingHTTPServer

from goal_mobile_oracle import GoalOracle

ROOT = Path(__file__).resolve().parents[2]
ANDROID = ROOT / "apps/android/native"
IOS = ROOT / "apps/ios/native"
IOS_GOAL_TEST = "LingxiCodeTests/GoalNativeLifecycleTests/testWorkspaceTrustAndGoalLifecycle"


def android_report_snapshot(results):
    reports = {}
    for path in results.rglob("TEST-*.xml"):
        stat = path.stat()
        reports[path] = (stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size)
    return reports


def android_phase(phase, command, results):
    before = android_report_snapshot(results)
    print(f"Android {phase} started", flush=True)
    execution = subprocess.run(command, cwd=ANDROID, check=False)
    cases = []
    unreadable = False
    for path, stamp in android_report_snapshot(results).items():
        if before.get(path) == stamp:
            continue
        try:
            cases.extend(ET.parse(path).iter("testcase"))
        except (OSError, ET.ParseError, LookupError):
            unreadable = True
    print(f"Android {phase} exit={execution.returncode} fresh_cases={len(cases)}"
          f" unreadable={unreadable}", flush=True)
    for case in cases:
        for detail in case:
            if detail.tag in {"failure", "error", "skipped"}:
                cls, method = case.get("classname", ""), case.get("name", "")
                ident = "unidentified"
                if (re.fullmatch(r"com\.lingxi\.[A-Za-z0-9_.$]{1,160}", cls)
                        and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", method)):
                    ident = f"{cls}#{method}"
                print(f"Android {phase} {detail.tag} {ident}", flush=True)
    return execution, cases, unreadable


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
        results = ANDROID / "app/build/outputs/androidTest-results/connected"
        execution, cases, unreadable = android_phase("focused-goal", [
            *command,
            f"-Pandroid.testInstrumentationRunnerArguments.goalOracle={address}",
            f"-Pandroid.testInstrumentationRunnerArguments.class={test_class}",
        ], results)
        cases = [case for case in cases if case.get("classname") == test_class
                 and case.get("name") == "workspaceTrustAndGoalLifecycle"]
        failures = [detail for case in cases for detail in case if detail.tag in {"failure", "error", "skipped"}]
        if execution.returncode or unreadable or not cases or failures:
            raise RuntimeError("Android Goal lifecycle test did not pass")
        print("Android Goal workspaceTrustAndGoalLifecycle passed", flush=True)
    finally:
        subprocess.run(["adb", "reverse", "--remove", socket], check=True)
    if include_regressions:
        execution, _, _ = android_phase("unfiltered-regression", command, results)
        execution.check_returncode()


def ios(address, simulator, include_regressions):
    destination = ["-destination", f"platform=iOS Simulator,id={simulator}"]
    with tempfile.TemporaryDirectory(prefix="goal-ios-", dir=os.environ.get("RUNNER_TEMP")) as tmp:
        derived = Path(tmp) / "build"
        result = Path(tmp) / "goal.xcresult"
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
            target.setdefault("EnvironmentVariables", {}).update({
                "GOAL_ORACLE": address,
                "LINGXI_ISOLATED_SIM_TEST": "1",
            })
        goal_run_file = run_file.with_name("Goal.xctestrun")
        with goal_run_file.open("wb") as output:
            plistlib.dump(test_run, output)
        command = [
            "xcodebuild", "test-without-building", *destination,
        ]
        goal = subprocess.run([
            *command, "-xctestrun", str(goal_run_file),
            "-parallel-testing-enabled", "NO", f"-only-testing:{IOS_GOAL_TEST}",
            "-resultBundlePath", str(result),
        ], cwd=IOS, check=False)
        try:
            verify_ios_goal(result, goal)
        finally:
            if include_regressions:
                regressions = subprocess.run([
                    *command, "-xctestrun", str(run_file), f"-skip-testing:{IOS_GOAL_TEST}",
                    "-resultBundlePath", str(Path(tmp) / "regressions.xcresult"),
                ], cwd=IOS, check=False)
        if include_regressions:
            regressions.check_returncode()


def verify_ios_goal(result, execution):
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
    execution.check_returncode()
    print("iOS Goal testWorkspaceTrustAndGoalLifecycle passed", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="platform", required=True)
    android_parser = subcommands.add_parser("android")
    android_parser.add_argument("--rootfs-evidence", required=True)
    android_parser.add_argument("--variant", choices=("play", "direct"), default="play")
    android_parser.add_argument("--include-regressions", action="store_true")
    ios_parser = subcommands.add_parser("ios")
    ios_parser.add_argument("--simulator", required=True)
    ios_parser.add_argument("--include-regressions", action="store_true")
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
                ios(address, args.simulator, args.include_regressions)
        finally:
            server.shutdown()
            worker.join()


if __name__ == "__main__":
    main()
