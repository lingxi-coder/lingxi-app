#!/usr/bin/env python3
"""Run the native client suites with the Goal provider and require a passing lifecycle test."""

import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import signal
import subprocess
import sys
import tempfile
import threading
import xml.etree.ElementTree as ET

from http.server import ThreadingHTTPServer

from android_emulator_transport import InterruptedEmulator, interrupted_case, run_paired_gradle
from goal_mobile_oracle import GoalOracle

ROOT = Path(__file__).resolve().parents[2]
ANDROID = ROOT / "apps/android/native"
IOS = ROOT / "apps/ios/native"
ANDROID_GOAL_CLASS = "com.lingxi.code.conversation.GoalNativeLifecycleTest"
# These service fixtures need the Full distribution. The Store job keeps the
# negative distribution tests and every other regression, including other
# methods in the same classes.
DIRECT_APPS = (
    "UnifiedLocalAppsAcceptanceTest#staticPythonNodeAndOwnedLifecycle",
    "UnifiedLocalAppsAcceptanceTest#backgroundOptInOwnsForegroundServiceAndOptOutSuspendsOnlyThisRun",
    "UnifiedLocalAppFailureMatrixTest#preparationWriteAndDownloadFailuresKeepServingReleaseAndData",
    "UnifiedLocalAppRootfsRepairTest#repairRestoresImmutableRootfsAndManifestWithoutChangingApplication",
)
OWNER_DEATH = "UnifiedLocalAppProcessDeathTest#hostSigkillRequiresFreshRunAndPreservesData"
APP_TEST_PACKAGE = "com.lingxi.code.apps."
COMPUTER_USE_PACKAGE = "com.lingxi.code.computeruse"
# Keep a minimum inventory independent of discovery. A renamed/missing source
# or an ignored test must not silently reduce the Direct regression suite.
DIRECT_COMPUTER_USE = {
    "ComputerUseAppDiscoveryTest#allEligibleLauncherAppsAreOfferedOnceWithoutGrantingAccess",
    "ComputerUseWindowIsolationTest#excludesHiddenOrInvertedScrollChildrenAndClipsVisibleEdges",
    "ComputerUseWindowIsolationTest#onlyWindowCaptureKeepsAppPixelsAlongBackGestureEdges",
    "ComputerUseWindowIsolationTest#gestureMayNotCrossAnOverlayEvenWithBothEndsInTheApp",
    "ComputerUseWindowIsolationTest#capturePreservesScreenCoordinatesAndMasksOtherPixels",
    "ComputerUseWindowIsolationTest#paddedDisplayPreservesPixelCoordinatesAndMasksOverlays",
    "ComputerUseWindowIsolationTest#mismatchedDisplayGeometryFailsClosed",
    "ComputerUseTestActivityTest#fixture_exposes_editable_password_scroll_webview_and_canvas_targets",
    "ComputerUseTestActivityTest#fixture_can_present_a_flag_secure_window",
}
DIRECT_RUNNER = "com.lingxi.code.direct.debug.test/androidx.test.runner.AndroidJUnitRunner"
ANDROID_TEST_NAMESPACE = APP_TEST_PACKAGE.removesuffix("code.apps.")
IOS_ISOLATION_KEY = "LINGXI_ISOLATED_SIM_TEST"
IOS_GOAL_TEST = "LingxiCodeTests/GoalNativeLifecycleTests/testWorkspaceTrustAndGoalLifecycle"


def run_goal(command, *, cwd, timeout):
    # The test's own event deadlines start only after the native host connects.
    with subprocess.Popen(command, cwd=cwd, start_new_session=True) as process:
        try:
            return subprocess.CompletedProcess(command, process.wait(timeout=timeout))
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise


def android_direct_computer_use(adb):
    result = subprocess.run([
        *adb, "shell", "am", "instrument", "-w", "-r", "-e", "package", COMPUTER_USE_PACKAGE, DIRECT_RUNNER,
    ], capture_output=True, text=True, timeout=300)
    # AndroidJUnitRunner can exit successfully with zero tests or a skipped
    # method. Match each terminal status with its own class and method fields.
    passed = set()
    fields = {}
    failed = bool(result.returncode)
    lines = result.stdout.splitlines()
    for line in lines:
        field = re.fullmatch(r"INSTRUMENTATION_STATUS: (class|test)=(.*)", line)
        if field:
            fields[field[1]] = field[2]
        elif line.startswith("INSTRUMENTATION_STATUS_CODE: "):
            code = line.removeprefix("INSTRUMENTATION_STATUS_CODE: ")
            if code != "1":  # Ignore the start event.
                cls, method = fields.get("class", ""), fields.get("test", "")
                case = f"{cls.removeprefix(COMPUTER_USE_PACKAGE + '.')}#{method}"
                if code != "0" or not cls.startswith(COMPUTER_USE_PACKAGE + ".") or not method or case in passed:
                    failed = True
                else:
                    passed.add(case)
            fields.clear()
    missing = DIRECT_COMPUTER_USE - passed
    if (failed or missing or f"OK ({len(passed)} tests)" not in lines
            or "INSTRUMENTATION_CODE: -1" not in lines):
        # Only report our fixed identifiers. Instrumentation can include app
        # lists and UI text in assertion failures.
        print(f"Direct Computer Use failed: exit={result.returncode}, passed={len(passed)}, "
              f"missing={sorted(missing)}", flush=True)
        return False
    print(f"Direct Computer Use passed {len(passed)} tests, including all {len(DIRECT_COMPUTER_USE)} required", flush=True)
    return True


def android_direct_apps(market_args=None):
    # Require a single emulator and fresh installs. Never replace a developer's app.
    serial = subprocess.check_output(["adb", "-e", "get-serialno"], text=True).strip()
    if not re.fullmatch(r"emulator-[0-9]+", serial):
        raise RuntimeError("Direct app acceptance needs one isolated Android emulator")
    adb = ["adb", "-s", serial]
    installed = subprocess.check_output(
        [*adb, "shell", "pm", "list", "packages", "com.lingxi.code.direct.debug"], text=True)
    if installed.strip():
        raise RuntimeError("Use a fresh emulator without the Direct debug app")
    apks = ANDROID / "app/build/outputs/apk"
    for apk in ("direct/debug/app-direct-debug.apk", "androidTest/direct/debug/app-direct-debug-androidTest.apk"):
        subprocess.run([*adb, "install", "-t", str(apks / apk)], check=True, timeout=180)
    failed = []
    # MainActivity requests notification access on first launch. The system
    # dialog pauses the host before the foreground service test can start.
    sdk = int(subprocess.check_output([*adb, "shell", "getprop", "ro.build.version.sdk"], text=True, timeout=30))
    if sdk >= 33:
        subprocess.run([*adb, "shell", "pm", "grant", "com.lingxi.code.direct.debug",
                        "android.permission.POST_NOTIFICATIONS"], check=True, timeout=30)
    # Run the release lifecycle first, as it activates the bundled rootfs.
    market_case = "UnifiedLocalAppsAcceptanceTest#marketInstallUpdateRemixReviewAndTakedown"
    cases = (*DIRECT_APPS, market_case) if market_args else DIRECT_APPS
    for case in cases:
        extra = []
        if case == market_case:
            for key, value in market_args.items():
                extra.extend(["-e", key, value])
        result = subprocess.run([
            *adb, "shell", "am", "instrument", "-w", "-r", *extra, "-e", "class", APP_TEST_PACKAGE + case,
            DIRECT_RUNNER,
        ], capture_output=True, text=True, timeout=300)
        if result.returncode and "device offline" in result.stderr:
            raise RuntimeError(f"Android emulator {serial} went offline during {case}")
        if (result.returncode or "OK (1 test)" not in result.stdout
                or result.stdout.splitlines().count("INSTRUMENTATION_STATUS_CODE: 0") != 1):
            failed.append(case)
            failure = re.search(r"INSTRUMENTATION_STATUS: stack=([\w.$]+)", result.stdout)
            reason = failure[1] if failure else "missing successful result"
            frame = re.search(r"\((" + re.escape(case.split("#")[0]) + r"\.kt:\d+)\)", result.stdout)
            location = f" at {frame[1]}" if frame else ""
            location += guest_exit_detail(result.stdout, case.split("#")[0])
            print(f"Failed {case} ({reason}{location})", flush=True)
        else:
            print(f"Passed {case}", flush=True)
    if not android_direct_computer_use(adb):
        failed.append(COMPUTER_USE_PACKAGE)
    with tempfile.TemporaryDirectory() as output:
        subprocess.run([sys.executable, ANDROID / "scripts/test-local-app-owner-death.py",
                        "--serial", serial, "--output-dir", output], check=True, timeout=300)
    if failed:
        raise RuntimeError(f"Direct app regressions failed: {failed}")


def android(address, port, rootfs_evidence, variant, include_regressions, regressions_only=False,
            paired_direct_apps=False):
    command = [
        "./gradlew", "--no-parallel", "--max-workers=1",
        "-Pkotlin.daemon.jvmargs=-Xmx3072m",
        f"-PlingxiRootfsEvidenceDir={rootfs_evidence}",
        f":app:connected{variant.capitalize()}DebugAndroidTest",
    ]
    results = ANDROID / "app/build/outputs/androidTest-results/connected"
    if include_regressions or regressions_only:
        assets = ANDROID / "app/build/generated/localAppTestAssets/UnifiedAppFixtures"
        assets.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["python3", ROOT / "apps/ios/native/scripts/stage-local-app-fixtures.py", assets], check=True)
    if not regressions_only:
        android_goal(command, results, address, port)
    if include_regressions or regressions_only:
        market = os.environ.get("LOCAL_APP_MARKET_CHECKOUT")
        if market:
            from android_market_fixture import android_market
            with android_market(Path(market)) as args:
                flags = [f"-Pandroid.testInstrumentationRunnerArguments.{k}={v}" for k, v in args.items()]
                android_regressions([*command, *flags], results, paired_direct_apps)
        else:
            android_regressions(command, results, paired_direct_apps)


def android_report_snapshot(results):
    reports = {}
    for path in results.rglob("TEST-*.xml"):
        try:
            stat = path.stat()
        except FileNotFoundError:
            # Gradle may replace the report directory while enumerating it.
            continue
        reports[path] = (stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size)
    return reports


def junit_assumption(detail):
    """UTP can encode an assumption skip as a failure with a JUnit exception."""
    kind = detail.get("type", "").strip()
    assumption = "org.junit.AssumptionViolatedException"
    if kind == assumption:
        return True
    if "." in kind:
        return False
    # Only accept the top-level exception, never a nested cause or a substring.
    header = (detail.text or "").strip()
    if not header or header.startswith("at "):
        header = detail.get("message", "").strip()
    return header == assumption or header.startswith(assumption + ":") or header.startswith(assumption + "\n")


def android_phase(phase, command, results, *, run=None):
    before = android_report_snapshot(results)
    print(f"Android {phase} started", flush=True)
    execution = run(command) if run else subprocess.run(command, cwd=ANDROID, check=False)
    cases = []
    unreadable = False
    for path, stamp in android_report_snapshot(results).items():
        if before.get(path) == stamp:
            continue
        try:
            cases.extend(ET.parse(path).iter("testcase"))
        except (OSError, ET.ParseError, LookupError, ValueError):
            unreadable = True
    print(f"Android {phase} exit={execution.returncode} fresh_cases={len(cases)}"
          f" unreadable={unreadable}", flush=True)
    for case in cases:
        for detail in case:
            if (execution.returncode == 0 and phase in {"regression", "paired-regression"}
                    and detail.tag == "failure" and junit_assumption(detail)):
                detail.tag = "skipped"
            if detail.tag in {"failure", "error", "skipped"}:
                cls, method = case.get("classname", ""), case.get("name", "")
                ident = "unidentified"
                if (re.fullmatch(re.escape(ANDROID_TEST_NAMESPACE) + r"[A-Za-z0-9_.$]{1,160}", cls)
                        and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", method)):
                    ident = f"{cls}#{method}"
                location = (android_failure_location(detail, cls)
                            if ident != "unidentified" and detail.tag != "skipped" else "")
                print(f"Android {phase} {detail.tag} {ident} {location}", flush=True)
    return execution, cases, unreadable


def android_goal(command, results, address, port):
    socket = f"tcp:{port}"
    subprocess.run(["adb", "reverse", socket, socket], check=True, timeout=30)
    try:
        execution, cases, unreadable = android_phase("focused-goal", [
            *command,
            f"-Pandroid.testInstrumentationRunnerArguments.goalOracle={address}",
            f"-Pandroid.testInstrumentationRunnerArguments.class={ANDROID_GOAL_CLASS}",
        ], results, run=lambda cmd: run_goal(cmd, cwd=ANDROID, timeout=30 * 60))
        cases = [case for case in cases if case.get("classname") == ANDROID_GOAL_CLASS
                 and case.get("name") == "workspaceTrustAndGoalLifecycle"]
        failures = [detail for case in cases for detail in case if detail.tag in {"failure", "error", "skipped"}]
        if execution.returncode or unreadable or not cases or failures:
            raise RuntimeError("Android Goal lifecycle test did not pass")
        print("Android Goal workspaceTrustAndGoalLifecycle passed", flush=True)
    finally:
        subprocess.run(["adb", "reverse", "--remove", socket], check=True, timeout=30)


def guest_exit_detail(trace, classname):
    """Report only an exit code and fixed guest error categories, never raw stderr."""
    if classname.rsplit(".", 1)[-1] not in {
        "UnifiedLocalAppsAcceptanceTest", "MobileLinuxProductAcceptanceTest",
        "MobileLinuxProductColdStartAcceptanceTest", "MobileLinuxProductUiAcceptanceTest",
    }:
        return ""
    probe = re.search(r"\bguest-probe=(uid-command|uid-value|home-value|cwd|python3|node|npm|shell)(?=\s|$)", trace)
    probe_detail = f", probe={probe[1]}" if probe else ""
    match = re.search(r"expected:<0> but was:<(-?[0-9]{1,4})>", trace)
    stage = re.search(
        r"\bguest-stage=(identity|elevation|project|persist|cold|terminal|tools|ordinary) "
        r"guest-reason=(no-output|fork-unsupported|fork-resource|fork-denied|fork|permission|not-found|io|syntax|cwd|policy|proot|other|closed|no-echo|no-result|no-proof|missing-marker)(?![\w-])",
        trace,
    )
    detail = f", exit={match[1]}" if match else ""
    detail += probe_detail
    if stage:
        return f"{detail}, stage={stage[1]}, reason={stage[2]}"
    if not match:
        return probe_detail
    # This trace can contain credentials, paths and UI contents. Never
    # interpolate the matched text or print the command line.
    for marker, category in (
        ("can't cd", "cwd"),
        ("cannot change directory", "cwd"),
        ("syntax error", "shell-syntax"),
        ("exec format error", "abi"),
        ("no space left on device", "disk"),
        ("permission denied", "permission"),
        ("operation not permitted", "permission"),
        ("no such file or directory", "missing-file"),
        ("proot error", "proot"),
    ):
        if marker in trace[:match.start()].lower():
            return f"{detail}, category={category}"
    return detail


def android_failure_location(detail, classname):
    """Report the failing source line without printing account or UI contents."""
    trace = "\n".join((detail.get("message", ""), detail.text or ""))
    kind = detail.tag
    # UTP can put the exception in the body and a generic label in type.
    for source in (detail.get("type", ""), trace):
        error = re.search(r"(?m)^[ \t]*(?:Caused by: )?((?:[\w$]+\.)+[\w$]*(?:Error|Exception|Failure))(?=[:\s]|$)", source)
        if error:
            kind = error[1]
            break
    if not classname:
        return kind
    # Inline Compose callbacks can be reported under a generated class.
    # Restrict the fallback to the expected test file and numeric line.
    test = classname.rsplit(".", 1)[-1].split("$", 1)[0]
    frame = re.search(r"\bat " + re.escape(classname) + r"[.$][^\n(]+\(([\w$.-]+\.(?:kt|java):\d+)\)", trace)
    if not frame and re.fullmatch(r"\w+Test", test):
        frame = re.search(r"\bat [\w.$-]+\((" + re.escape(test) + r"\.(?:kt|java):\d+)\)", trace)
    location = f" at {frame[1]}" if frame else ""
    if test == "AppFlowUiTest":
        # All three new-session waits share the same assertion site. Never
        # include arbitrary tags or the UI tree printed after the failure.
        page = re.search(r"Page did not appear \((home\.new-session|home\.chat|tag\.conversationBack)\)", trace)
        if page:
            location += f", page={page[1]}"
    if test == "LocalAppAgentAcceptanceTest":
        # Browser messages and request bodies are private. Only report known
        # phases and operations from the test harness.
        phase = re.search(
            r"Browser-side acceptance failed: phase=(R2|[BSFRHOQILEPVMW]|replay|task-get|events|validation|history), code=",
            trace,
        )
        operation = re.search(r"Agent gateway failed: method=agent[.](tasks[.](?:get|events|list)|chats[.](?:list|history)), code=", trace)
        if phase:
            location += f", phase={phase[1]}"
        http = re.search(r"Agent gateway operation agent[.](tasks[.](?:get|events|list)|chats[.](?:list|history)) returned HTTP ([45][0-9]{2}) ", trace)
        if http:
            location += f", operation={http[1]}, status={http[2]}"
        if operation:
            location += f", operation={operation[1]}"
        # The browser's diagnostic marker limits the category to eight characters.
        code = re.search(r", code=(busy|notFound|not_found|task_not_found|agent_storage_unavailable|chat_storage_unavailable|host_unavailable|task_not_owned|permission_denied|timeout|cancelled|interrupted|unavailable|browser_|invalid_|internal|forbidde|agent_st|chat_sto|host_una)(?=,|\s|$)", trace)
        if (phase or operation) and code:
            location += f", category={code[1]}"
    if test == "UnifiedLocalAppsAcceptanceTest":
        phase = re.search(r"Browser fixture timed out at (documents-grant|browser-open|picker-ready|documents-select|file-return|storage-read)\b", trace)
        if phase:
            location += f", phase={phase[1]}"
            if phase[1] == "documents-select":
                # Fixed nine test-owned observations; never print UI/package/file data.
                picker = re.search(r"Browser fixture timed out at documents-select picker-observed=([01]{9}) picker-window=(permission|documents|browser|none|other)(?=\s|$)", trace)
                if picker:
                    labels = ("permission-prompt", "deny-tap", "documents-window", "drawer-node", "drawer-click",
                              "root-node", "root-click", "file-node", "tile-tap")
                    observed = "+".join(label for bit, label in zip(picker[1], labels) if bit == "1") or "none"
                    location += f", picker-observed={observed}, picker-window={picker[2]}"
    if test == "MobileScrollAcceptanceTest":
        stage = re.search(r"\bMOBILE_SCROLL_TIMEOUT phase=(directory-(?:light|heavy)-[ab]|messages-400) stage=(layout|focus|root|dataset)\b", trace)
        if stage:
            location += f", phase={stage[1]}, stage={stage[2]}"
    return kind + location + guest_exit_detail(trace, classname)


def android_regressions(command, results, paired_direct_apps):
    filters = [f"-Pandroid.testInstrumentationRunnerArguments.notClass={ANDROID_GOAL_CLASS}"]
    if paired_direct_apps:
        filters.append("-Pandroid.testInstrumentationRunnerArguments.seedInterruptedSkillFixture=true")
        # UTP drops everything after the first comma in a notClass argument.
        filters.append(f"-Pandroid.testInstrumentationRunnerArguments.notAnnotation={APP_TEST_PACKAGE}FullDistributionOnly")
    if paired_direct_apps:
        from android_skill_fixture import android_skill
        from android_agent_fixture import android_mcp
        from android_browser_fixture import browser_fixture
        from android_git_fixture import android_bad_cert
        with (browser_fixture(), android_skill() as args, android_mcp() as mcp,
              android_bad_cert() as git):
            args.update(mcp)
            args.update(git)
            flags = [f"-Pandroid.testInstrumentationRunnerArguments.{k}={v}" for k, v in args.items()]
            regression, cases, unreadable = android_phase(
                "paired-regression", [*command, *filters, *flags], results,
                run=lambda args: run_paired_gradle(args, ANDROID),
            )
            # Check inside the contexts so lost reverse mappings cannot mask
            # the primary failure. Never log Gradle's fixture credentials.
            if regression.returncode:
                if regression.device_offline and not unreadable:
                    case = interrupted_case(cases, junit_assumption, ANDROID_TEST_NAMESPACE)
                    if case:
                        raise InterruptedEmulator(case)
                raise RuntimeError(f"Android paired regression failed (exit {regression.returncode})")
    else:
        regression, cases, unreadable = android_phase("regression", [*command, *filters], results)
    regression.check_returncode()
    if unreadable or any(detail.tag in {"failure", "error"} for case in cases for detail in case):
        raise RuntimeError("Android regression reports are unreadable or contain failures")
    if not any(case.find("skipped") is None for case in cases):
        raise RuntimeError("No Android regression tests executed in this run")
    if paired_direct_apps:
        required = os.getenv("ANDROID_REQUIRED_REPLAY")
        if required and not any(
            f"{case.get('classname')}#{case.get('name')}" == required and case.find("skipped") is None
            for case in cases
        ):
            raise RuntimeError("The interrupted test did not pass on the fresh emulator")
        full = {APP_TEST_PACKAGE + case for case in (*DIRECT_APPS, OWNER_DEATH)}
        overlap = full & {f"{case.get('classname')}#{case.get('name')}" for case in cases}
        if overlap:
            raise RuntimeError(f"Full tests also selected on Store: {sorted(overlap)}")


def resolve_ios_packages(project):
    # A stalled binary download can hang long after checkout. Retry in the same
    # SourcePackages tree so SwiftPM reuses completed work and checks the pins.
    budgets = (45, 45, 60)
    for attempt, minutes in enumerate(budgets, 1):
        print(f"Resolving iOS test dependencies ({attempt}/{len(budgets)}, {minutes} min)", flush=True)
        try:
            subprocess.run(["xcodebuild", "-resolvePackageDependencies", *project],
                           cwd=IOS, check=True, timeout=minutes * 60,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            return
        except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as error:
            log = (error.output or b"").decode(errors="replace")
            print(log[-4000:], flush=True)
            transient = isinstance(error, subprocess.TimeoutExpired) or any(
                marker in log.lower() for marker in ("timed out", "connection reset", "network connection was lost")
            )
            if not transient or attempt == len(budgets):
                raise


def ios(address, simulator, include_regressions, regressions_only=False, regression_simulator=None):
    destination = ["-destination", f"platform=iOS Simulator,id={simulator}"]
    with tempfile.TemporaryDirectory(prefix="goal-ios-", dir=os.environ.get("RUNNER_TEMP")) as tmp:
        derived = Path(tmp) / "build"
        result = Path(tmp) / "goal.xcresult"
        cache = os.environ.get("LINGXI_SWIFTPM_CACHE")
        package_options = ["-packageCachePath", cache] if cache else ["-disablePackageRepositoryCache"]
        project = [
            "-scheme", "LingxiCode", "-derivedDataPath", str(derived), *package_options,
            "-clonedSourcePackagesDirPath", str(derived / "SourcePackages"), *destination,
        ]
        resolve_ios_packages(project)
        if cache and (output := os.environ.get("GITHUB_OUTPUT")):
            with open(output, "a", encoding="utf-8") as stream:
                print("resolved=true", file=stream)
        print("Building iOS test bundles", flush=True)
        # Bound both Xcode's target scheduling and each Swift driver's frontend
        # fan-out. The simulator tests consume products, not the IDE index.
        subprocess.run(["xcodebuild", "build-for-testing", *project, "-quiet",
                        "-jobs", "2", "OTHER_SWIFT_FLAGS=$(inherited) -driver-batch-size-limit 12",
                        "COMPILER_INDEX_STORE_ENABLE=NO",
                        "-disableAutomaticPackageResolution", "-skipPackageUpdates"],
                       cwd=IOS, check=True, timeout=45 * 60)
        [run_file] = (derived / "Build/Products").glob("*.xctestrun")
        # Keep the paired CI simulator off during package downloads and compilation.
        if regression_simulator and not regressions_only:
            subprocess.run(["xcrun", "simctl", "bootstatus", simulator, "-b"], check=True, timeout=300)
        command = ["xcodebuild", "test-without-building", *destination]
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
        # Only the unit-test host shares its process with the native fixture.
        # The UI tests must still launch the real conversation root.
        for target in unit_tests:
            target.setdefault("EnvironmentVariables", {}).update({
                IOS_ISOLATION_KEY: "1",
                "NATIVE_UNIT_HOST": "1",
            })
        regression_file = run_file.with_name("Regressions.xctestrun")
        with regression_file.open("wb") as output:
            plistlib.dump(test_run, output)
        regression_command = [*command[:-1], f"platform=iOS Simulator,id={regression_simulator or simulator}"]
        regressions = [
            *regression_command, "-xctestrun", str(regression_file), f"-skip-testing:{IOS_GOAL_TEST}",
            "-parallel-testing-enabled", "NO",
            "-test-timeouts-enabled", "YES", "-default-test-execution-time-allowance", "600",
            "-resultBundlePath", str(Path(tmp) / "regressions.xcresult"),
        ]
        if regressions_only:
            subprocess.run(regressions, cwd=IOS, check=True)
            return
        for target in unit_tests:
            target["EnvironmentVariables"]["GOAL_ORACLE"] = address
        goal_run_file = run_file.with_name("Goal.xctestrun")
        with goal_run_file.open("wb") as output:
            plistlib.dump(test_run, output)
        try:
            print("Running iOS Goal", flush=True)
            goal = run_goal([
                *command, "-xctestrun", str(goal_run_file),
                "-parallel-testing-enabled", "NO", f"-only-testing:{IOS_GOAL_TEST}",
                "-resultBundlePath", str(result),
            ], cwd=IOS, timeout=12 * 60)
            verify_ios_goal(result, goal)
        finally:
            if include_regressions:
                # Release the dedicated Goal device before starting the regression
                # device. A second booted simulator and XCTest clones compete for RAM.
                if regression_simulator and regression_simulator != simulator and os.environ.get("GITHUB_ACTIONS") == "true":
                    try:
                        subprocess.run(["xcrun", "simctl", "shutdown", simulator], check=False, timeout=120)
                    except subprocess.TimeoutExpired:
                        print("Goal simulator shutdown timed out; continuing with regressions", flush=True)
                print("Running iOS regressions", flush=True)
                regression_result = subprocess.run(regressions, cwd=IOS, check=False)
        if include_regressions:
            regression_result.check_returncode()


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
    subcommands.add_parser("android-direct-apps")
    android_parser = subcommands.add_parser("android")
    android_parser.add_argument("--paired-direct-apps", action="store_true",
                                help="Run Store regressions alongside the required android-direct-apps job")
    android_parser.add_argument("--rootfs-evidence", required=True)
    android_parser.add_argument("--variant", choices=("play", "direct"), default="play")
    ios_parser = subcommands.add_parser("ios")
    ios_parser.add_argument("--simulator", required=True)
    ios_parser.add_argument("--regression-simulator")
    for platform in (android_parser, ios_parser):
        mode = platform.add_mutually_exclusive_group()
        mode.add_argument("--include-regressions", action="store_true")
        mode.add_argument("--regressions-only", action="store_true")
    args = parser.parse_args()
    if args.platform == "android-direct-apps":
        market = os.environ.get("LOCAL_APP_MARKET_CHECKOUT")
        if market:
            from android_market_fixture import android_market
            with android_market(Path(market)) as args:
                return android_direct_apps(args)
        return android_direct_apps()
    if (args.platform == "android" and args.paired_direct_apps
            and (args.variant != "play" or not args.regressions_only)):
        parser.error("--paired-direct-apps requires the Store regression suite")
    with ThreadingHTTPServer(("127.0.0.1", 0), GoalOracle) as server:
        worker = threading.Thread(target=server.serve_forever)
        worker.start()
        try:
            port = server.server_port
            address = f"http://127.0.0.1:{port}"
            if args.platform == "android":
                android(address, port, args.rootfs_evidence, args.variant,
                        args.include_regressions, args.regressions_only, args.paired_direct_apps)
            else:
                ios(address, args.simulator, args.include_regressions, args.regressions_only, args.regression_simulator)
        finally:
            server.shutdown()
            worker.join()


if __name__ == "__main__":
    try:
        main()
    except InterruptedEmulator as error:
        error.request_replay()
        raise
