#!/usr/bin/env python3
"""Offline fixtures for the pinned GStreamer CI SDK contract."""
from __future__ import annotations

import contextlib
import errno
import hashlib
import http.server
import importlib.util
import io
import os
import pathlib
import plistlib
import re
import sys
import tarfile
import tempfile
import threading
import unittest
import urllib.error
from unittest.mock import call, patch


sys.dont_write_bytecode = True
ROOT = pathlib.Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("gstreamer_sdk", ROOT / "scripts/ci/gstreamer_sdk.py")
assert SPEC and SPEC.loader
gstreamer_sdk = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gstreamer_sdk)
sys.path.insert(0, str(ROOT / "scripts/ci"))
BUILD_SPEC = importlib.util.spec_from_file_location(
    "build_gstreamer_linux", ROOT / "scripts/ci/build_gstreamer_linux.py"
)
assert BUILD_SPEC and BUILD_SPEC.loader
build_gstreamer_linux = importlib.util.module_from_spec(BUILD_SPEC)
BUILD_SPEC.loader.exec_module(build_gstreamer_linux)


def job_block(path: pathlib.Path, job_name: str) -> str:
    lines = path.read_text(encoding="utf-8").splitlines()
    start = lines.index(f"  {job_name}:")
    end = next(
        (index for index in range(start + 1, len(lines)) if re.match(r"^  [A-Za-z0-9_-]+:", lines[index])),
        len(lines),
    )
    return "\n".join(lines[start:end])


@contextlib.contextmanager
def download_server(responses: list[dict]):
    requests = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            requests.append((self.path, self.headers.get("Range")))
            response = responses[min(len(requests) - 1, len(responses) - 1)]
            if response.get("disconnect"):
                self.close_connection = True
                return
            body = response.get("body", b"")
            self.send_response(response.get("status", 200))
            headers = response.get("headers", [])
            for name, value in headers:
                self.send_header(name, value)
            if response.get("auto_length", True) and not any(
                name.lower() == "content-length" for name, _ in headers
            ):
                self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass
            self.close_connection = True

        def log_message(self, format: str, *args) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/sdk?secret=url-token", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class GStreamerDownloadTests(unittest.TestCase):
    @staticmethod
    def artifact(url: str, body: bytes) -> dict:
        return {"filename": "sdk.tar.xz", "url": url, "sha256": hashlib.sha256(body).hexdigest()}

    def test_http_retry_statuses_then_verify(self) -> None:
        for status in (408, 429, 500, 503, 599):
            with self.subTest(status=status), tempfile.TemporaryDirectory() as directory, \
                    download_server([{"status": status, "body": b"error body"}, {"body": b"valid"}]) as (url, requests), \
                    patch.object(gstreamer_sdk.time, "sleep") as sleep:
                target = pathlib.Path(directory)
                path = gstreamer_sdk.download_artifact(self.artifact(url, b"valid"), target)
                self.assertEqual(path.read_bytes(), b"valid")
                self.assertEqual(len(requests), 2)
                self.assertTrue(all(request[1] is None for request in requests))
                self.assertEqual(list(target.iterdir()), [path])
                sleep.assert_called_once_with(1)

    def test_disconnect_and_short_read_retry_full_gets(self) -> None:
        responses = [
            {"disconnect": True},
            {"body": b"short", "headers": [("Content-Length", "50")]},
            {"body": b"valid"},
        ]
        with tempfile.TemporaryDirectory() as directory, download_server(responses) as (url, requests), \
                patch.object(gstreamer_sdk.time, "sleep") as sleep:
            target = pathlib.Path(directory)
            path = gstreamer_sdk.download_artifact(self.artifact(url, b"valid"), target)
            self.assertEqual(path.read_bytes(), b"valid")
            self.assertEqual(len(requests), 3)
            self.assertTrue(all(request[1] is None for request in requests))
            self.assertEqual(list(target.iterdir()), [path])
            self.assertEqual(sleep.call_args_list, [call(1), call(2)])

    def test_advertised_ranges_resume_only_at_exact_offsets(self) -> None:
        responses = [
            {"body": b"ab", "headers": [("Content-Length", "6"), ("Accept-Ranges", "bytes")]},
            {"status": 206, "body": b"cd", "headers": [("Content-Length", "4"), ("Content-Range", "bytes 2-5/6")]},
            {"status": 206, "body": b"ef", "headers": [("Content-Range", "bytes 4-5/6")]},
        ]
        with tempfile.TemporaryDirectory() as directory, download_server(responses) as (url, requests):
            target = pathlib.Path(directory)
            path = gstreamer_sdk.download_artifact(self.artifact(url, b"abcdef"), target)
            self.assertEqual(path.read_bytes(), b"abcdef")
            self.assertEqual([r[1] for r in requests], [None, "bytes=2-", "bytes=4-"])
            self.assertEqual(list(target.iterdir()), [path])

    def test_bad_range_or_digest_discards_partial_before_full_retry(self) -> None:
        for second in [
            {"status": 200, "body": b"abcdef"},
            {"status": 206, "body": b"cdef", "headers": [("Content-Range", "bytes 1-4/6")]},
            {"status": 206, "body": b"oops", "headers": [("Content-Range", "bytes 2-5/6")]},
        ]:
            responses = [
                {"body": b"ab", "headers": [("Content-Length", "6"), ("Accept-Ranges", "bytes")]},
                second, {"body": b"abcdef"},
            ]
            with tempfile.TemporaryDirectory() as directory, download_server(responses) as (url, requests):
                with patch.object(gstreamer_sdk.time, "sleep"):
                    target = pathlib.Path(directory)
                    path = gstreamer_sdk.download_artifact(self.artifact(url, b"abcdef"), target)
                    self.assertEqual(path.read_bytes(), b"abcdef")
                    self.assertEqual([r[1] for r in requests], [None, "bytes=2-", None])
                    self.assertEqual(list(target.iterdir()), [path])

    def test_hash_mismatch_retries_with_fresh_parts_and_safe_logs(self) -> None:
        responses = [
            {"body": b"secret-body", "headers": [("Content-Type", "application/octet-stream; token=secret-header")]},
            {"body": b"valid", "headers": [("Content-Type", "application/octet-stream")]},
        ]
        created_parts = []
        new_temporary_file = tempfile.NamedTemporaryFile

        def capture_part(*args, **kwargs):
            handle = new_temporary_file(*args, **kwargs)
            created_parts.append(pathlib.Path(handle.name))
            return handle

        with tempfile.TemporaryDirectory() as directory, download_server(responses) as (url, requests), \
                patch.object(gstreamer_sdk.time, "sleep") as sleep, \
                patch.object(gstreamer_sdk.tempfile, "NamedTemporaryFile", side_effect=capture_part), \
                contextlib.redirect_stderr(io.StringIO()) as log:
            target = pathlib.Path(directory)
            path = gstreamer_sdk.download_artifact(self.artifact(url, b"valid"), target)
            self.assertEqual(path.read_bytes(), b"valid")
            self.assertEqual(len(requests), 2)
            self.assertEqual(len(set(created_parts)), 2)
            self.assertTrue(all(not part.exists() for part in created_parts))
            self.assertEqual(list(target.iterdir()), [path])
            sleep.assert_called_once_with(1)
            output = log.getvalue()
            self.assertIn("status=200 content-length=11 content-type=application/octet-stream bytes=11", output)
            self.assertIn(f"sha256={hashlib.sha256(b'secret-body').hexdigest()} reason=SHA-256 mismatch", output)
            self.assertIn("reason=verified", output)
            self.assertNotIn("secret-body", output)
            self.assertNotIn("secret-header", output)
            self.assertNotIn("url-token", output)

    def test_persistent_hash_mismatch_never_promotes_or_extracts(self) -> None:
        with tempfile.TemporaryDirectory() as directory, download_server([{"body": b"bad"}]) as (url, requests), \
                patch.object(gstreamer_sdk.time, "sleep") as sleep, \
                patch.object(gstreamer_sdk, "safe_extract_tar") as extract:
            base = pathlib.Path(directory)
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "SHA-256 mismatch"):
                gstreamer_sdk.prepare_archive_sdk("ios", base / "sdk", self.artifact(url, b"valid"))
            self.assertEqual(len(requests), 3)
            self.assertEqual(sleep.call_args_list, [call(1), call(2)])
            self.assertEqual(list((base / "downloads").iterdir()), [])
            self.assertFalse((base / "sdk").exists())
            extract.assert_not_called()

    def test_written_file_is_verified_before_promotion(self) -> None:
        actual_sha256_file = gstreamer_sdk.sha256_file

        def corrupt_before_verification(path):
            path.write_bytes(b"corrupted on disk")
            return actual_sha256_file(path)

        with tempfile.TemporaryDirectory() as directory, download_server([{"body": b"valid"}]) as (url, requests), \
                patch.object(gstreamer_sdk.time, "sleep"), \
                patch.object(gstreamer_sdk, "sha256_file", side_effect=corrupt_before_verification):
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "SHA-256 mismatch"):
                gstreamer_sdk.download_artifact(self.artifact(url, b"valid"), pathlib.Path(directory))
            self.assertEqual(len(requests), 3)
            self.assertEqual(list(pathlib.Path(directory).iterdir()), [])

    def test_missing_content_length_still_requires_pinned_digest(self) -> None:
        with tempfile.TemporaryDirectory() as directory, \
                download_server([{"body": b"valid", "auto_length": False}]) as (url, requests):
            path = gstreamer_sdk.download_artifact(self.artifact(url, b"valid"), pathlib.Path(directory))
            self.assertEqual(path.read_bytes(), b"valid")
            self.assertEqual(len(requests), 1)
        with tempfile.TemporaryDirectory() as directory, \
                download_server([{"body": b"bad", "auto_length": False}]) as (url, requests), \
                patch.object(gstreamer_sdk.time, "sleep") as sleep:
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "SHA-256 mismatch"):
                gstreamer_sdk.download_artifact(self.artifact(url, b"valid"), pathlib.Path(directory))
            self.assertEqual(len(requests), 3)
            self.assertEqual(list(pathlib.Path(directory).iterdir()), [])
            self.assertEqual(sleep.call_args_list, [call(1), call(2)])

    def test_invalid_or_oversized_responses_and_non_retryable_http_fail_immediately(self) -> None:
        cases = (
            ({"status": 404, "body": b"not found"}, "HTTP 404", None),
            ({"headers": [("Content-Length", "invalid")]}, "invalid Content-Length", None),
            ({"headers": [("Content-Length", "-1")]}, "invalid Content-Length", None),
            ({"headers": [("Content-Length", "0")]}, "invalid Content-Length", None),
            ({"headers": [("Content-Length", "0000")]}, "invalid Content-Length", None),
            ({"headers": [("Content-Length", "3"), ("Content-Length", "3")]}, "invalid Content-Length", None),
            ({"headers": [("Content-Length", str(gstreamer_sdk.MAX_DOWNLOAD_BYTES + 1))]}, "download limit", None),
            ({"headers": [("Content-Length", "9" * 5000)]}, "download limit", None),
            ({"body": b"123456", "auto_length": False}, "download limit", 5),
        )
        for index, (response, reason, limit) in enumerate(cases):
            with self.subTest(case=index, limit=limit), tempfile.TemporaryDirectory() as directory, \
                    download_server([response]) as (url, requests), \
                    patch.object(gstreamer_sdk.time, "sleep") as sleep, \
                    patch.object(gstreamer_sdk, "MAX_DOWNLOAD_BYTES", limit or gstreamer_sdk.MAX_DOWNLOAD_BYTES):
                target = pathlib.Path(directory)
                with self.assertRaisesRegex(gstreamer_sdk.SetupError, reason):
                    gstreamer_sdk.download_artifact(self.artifact(url, b"valid"), target)
                self.assertEqual(len(requests), 1)
                self.assertEqual(list(target.iterdir()), [])
                sleep.assert_not_called()

    def test_local_disk_and_certificate_errors_fail_immediately(self) -> None:
        new_temporary_file = tempfile.NamedTemporaryFile

        def fail_write(*args, **kwargs):
            output = new_temporary_file(*args, **kwargs)

            def write_error(block):
                raise OSError(errno.ENOSPC, "disk full")

            output.write = write_error
            return output

        for stage in ("open", "write", "verify", "rename"):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as directory, \
                    download_server([{"body": b"valid"}]) as (url, requests), \
                    patch.object(gstreamer_sdk.time, "sleep") as sleep:
                if stage == "open":
                    fault = patch.object(gstreamer_sdk.tempfile, "NamedTemporaryFile",
                                         side_effect=OSError(errno.ENOSPC, "disk full"))
                elif stage == "write":
                    fault = patch.object(gstreamer_sdk.tempfile, "NamedTemporaryFile", side_effect=fail_write)
                elif stage == "verify":
                    fault = patch.object(gstreamer_sdk, "sha256_file", side_effect=OSError(errno.EIO, "disk error"))
                else:
                    fault = patch.object(pathlib.Path, "replace", side_effect=OSError(errno.ENOSPC, "disk full"))
                with fault, self.assertRaisesRegex(gstreamer_sdk.SetupError, "local disk error"):
                    gstreamer_sdk.download_artifact(self.artifact(url, b"valid"), pathlib.Path(directory))
                self.assertEqual(len(requests), 1)
                self.assertEqual(list(pathlib.Path(directory).iterdir()), [])
                sleep.assert_not_called()

        with tempfile.TemporaryDirectory() as directory, patch.object(gstreamer_sdk.time, "sleep") as sleep, \
                patch.object(gstreamer_sdk.urllib.request, "urlopen", side_effect=urllib.error.URLError(
                    gstreamer_sdk.ssl.SSLCertVerificationError("sensitive details")
                )) as open_url, contextlib.redirect_stderr(io.StringIO()) as log:
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "network connection failure"):
                gstreamer_sdk.download_artifact(self.artifact("https://example.test/secret", b"valid"), pathlib.Path(directory))
            open_url.assert_called_once()
            sleep.assert_not_called()
            self.assertNotIn("sensitive details", log.getvalue())


class GStreamerSDKTests(unittest.TestCase):
    def ios_archive_fixture(self, directory: pathlib.Path) -> tuple[pathlib.Path, dict]:
        downloads = directory / "downloads"
        downloads.mkdir()
        archive = downloads / "fixture-sdk.tar.xz"
        files = {
            "GStreamer.xcframework/Info.plist": plistlib.dumps({
                "AvailableLibraries": [{"LibraryIdentifier": name} for name in (*gstreamer_sdk.IOS_SLICES, "tvos-arm64")]
            }),
        }
        for name in (*gstreamer_sdk.IOS_SLICES, "tvos-arm64"):
            files[f"GStreamer.xcframework/{name}/libGStreamer.a"] = b"verified archive bytes"
            files[f"GStreamer.xcframework/{name}/Headers/gst/gst.h"] = b"fixture header"
        with tarfile.open(archive, "w:xz") as output:
            for name, data in files.items():
                member = tarfile.TarInfo(name)
                member.size = len(data)
                output.addfile(member, io.BytesIO(data))
        return archive, {"filename": archive.name, "sha256": hashlib.sha256(archive.read_bytes()).hexdigest()}

    def test_mobile_cache_metadata_tracks_exact_platform_archive_and_digest(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory).resolve()
            output = root / "output"
            lock = gstreamer_sdk.load_lock()
            for platform in ("android", "ios"):
                artifact = lock["artifacts"][platform]
                for digest in (artifact["sha256"], "1" * 64):
                    artifact["sha256"] = digest
                    output.write_text("")
                    with patch.dict(os.environ, RUNNER_TEMP=str(root), GITHUB_OUTPUT=str(output)), \
                            patch.object(sys, "argv", ["gstreamer_sdk.py", platform, "--cache-info"]), \
                            patch.object(gstreamer_sdk, "load_lock", return_value=lock):
                        gstreamer_sdk.main()
                    info = dict(line.split("=", 1) for line in output.read_text().splitlines())
                    self.assertEqual(info["key"], f"gstreamer-archive-{platform}-{digest}")
                    self.assertEqual(pathlib.Path(info["path"]), root / "gstreamer-sdk/downloads" / artifact["filename"])

    def test_cached_mobile_archive_is_reverified_before_platform_extraction(self) -> None:
        with tempfile.TemporaryDirectory() as directory, patch.object(
            gstreamer_sdk.urllib.request, "urlopen", side_effect=AssertionError("unexpected network")
        ):
            base = pathlib.Path(directory)
            archive, artifact = self.ios_archive_fixture(base)
            framework = gstreamer_sdk.prepare_archive_sdk("ios", base / "ios", artifact, ios_platform_only=True)
            self.assertFalse((framework / "tvos-arm64").exists())
            archive.write_bytes(b"corrupt")
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "SHA-256 mismatch"):
                gstreamer_sdk.prepare_archive_sdk("ios", base / "ios", artifact, ios_platform_only=True)

    def test_ios_platform_only_keeps_device_and_simulator_without_tvos(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            archive, _ = self.ios_archive_fixture(base)
            target = base / "selected"
            gstreamer_sdk.safe_extract_tar(archive, target, ios_platform_only=True)
            framework = gstreamer_sdk.select_ios_xcframework(target)
            self.assertFalse((framework / "tvos-arm64").exists())
            full = base / "default"
            gstreamer_sdk.safe_extract_tar(archive, full)
            self.assertTrue((full / "GStreamer.xcframework/tvos-arm64/libGStreamer.a").is_file())

    def test_android_platform_only_keeps_both_supported_abis_without_32_bit_slices(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            archive = base / "android.tar.xz"
            with tarfile.open(archive, "w:xz") as output:
                for abi in ("arm64", "x86_64", "armv7", "x86"):
                    for module in gstreamer_sdk.ANDROID_MODULES:
                        member = tarfile.TarInfo(f"{abi}/lib/pkgconfig/{module}.pc")
                        output.addfile(member)
            target = base / "selected"
            gstreamer_sdk.safe_extract_tar(archive, target, android_platform_only=True)
            self.assertEqual(gstreamer_sdk.select_android_root(target), target.resolve())
            self.assertFalse((target / "armv7").exists())
            self.assertFalse((target / "x86").exists())

    def test_android_platform_filter_still_rejects_unsafe_skipped_abi(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            archive = base / "unsafe.tar.xz"
            with tarfile.open(archive, "w:xz") as output:
                output.addfile(tarfile.TarInfo("armv7/../../outside-sdk"))
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "unsafe SDK archive path"):
                gstreamer_sdk.safe_extract_tar(archive, base / "selected", android_platform_only=True)

    def test_ios_platform_filter_still_rejects_unsafe_skipped_member_paths_and_links(self) -> None:
        for link in (False, True):
            with self.subTest(link=link), tempfile.TemporaryDirectory() as directory:
                base = pathlib.Path(directory)
                archive = base / "unsafe.tar.xz"
                with tarfile.open(archive, "w:xz") as output:
                    name = "GStreamer.xcframework/tvos-arm64/unsafe"
                    member = tarfile.TarInfo(name if link else name + "/../../../escape")
                    if link:
                        member.type = tarfile.SYMTYPE
                        member.linkname = "/outside-staging"
                    output.addfile(member)
                with self.assertRaises(gstreamer_sdk.SetupError):
                    gstreamer_sdk.safe_extract_tar(archive, base / "selected", ios_platform_only=True)

    def test_ios_sdk_resume_verifies_existing_prefix_and_promotes_same_stage(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            _, artifact = self.ios_archive_fixture(base)
            root = base / "sdk"
            stage = base / ".sdk-interrupted"
            partial = stage / "archive/GStreamer.xcframework/ios-arm64/libGStreamer.a"
            partial.parent.mkdir(parents=True)
            partial.write_bytes(b"verified")
            framework = gstreamer_sdk.prepare_archive_sdk("ios", root, artifact,
                ios_platform_only=True, resume_staging=stage)
            self.assertEqual((framework / "ios-arm64/libGStreamer.a").read_bytes(), b"verified archive bytes")
            self.assertFalse(stage.exists())
            self.assertFalse((framework / "tvos-arm64").exists())
            self.assertEqual((root / ".lingxi-gstreamer-sdk-sha256").read_text().strip(), artifact["sha256"])

    def test_ios_sdk_resume_never_accepts_a_changed_verified_archive(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            _, artifact = self.ios_archive_fixture(base)
            stage = base / ".sdk-interrupted"
            (stage / "archive").mkdir(parents=True)
            artifact["sha256"] = "0" * 64
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "SHA-256 mismatch"):
                gstreamer_sdk.prepare_archive_sdk("ios", base / "sdk", artifact,
                    ios_platform_only=True, resume_staging=stage)
            self.assertTrue(stage.exists())
            self.assertFalse((base / "sdk").exists())

    def test_ios_sdk_resume_rejects_corrupt_existing_bytes_without_promoting(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            _, artifact = self.ios_archive_fixture(base)
            stage = base / ".sdk-interrupted"
            partial = stage / "archive/GStreamer.xcframework/ios-arm64/libGStreamer.a"
            partial.parent.mkdir(parents=True)
            partial.write_bytes(b"corrupt")
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "differs from verified archive"):
                gstreamer_sdk.prepare_archive_sdk("ios", base / "sdk", artifact,
                    ios_platform_only=True, resume_staging=stage)
            self.assertTrue(stage.exists())
            self.assertFalse((base / "sdk").exists())

    def test_ios_sdk_resume_rejects_staging_archive_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            _, artifact = self.ios_archive_fixture(base)
            stage = base / ".sdk-interrupted"
            stage.mkdir()
            other = base / "other"
            other.mkdir()
            (stage / "archive").symlink_to(other, target_is_directory=True)
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "inside its staging root"):
                gstreamer_sdk.prepare_archive_sdk("ios", base / "sdk", artifact,
                    ios_platform_only=True, resume_staging=stage)
            self.assertEqual(list(other.iterdir()), [])

    def test_lock_pins_official_1288_artifacts(self) -> None:
        lock = gstreamer_sdk.load_lock()
        expected_digests = {
            "android": "f19c6f971a956675402452fce0fe772d66dbd0d28d70999618355813ea593a99",
            "ios": "d34ae6bd55b6cb9959734299536003d315deea1ab46f84182113692528d04fb5",
            "macos-runtime": "d371ab04a7632713626836c2fc234e863cc98484c74c473eba99b0fbd9b3a3fe",
            "macos-devel": "e6d380bc17be7eccf13e0154567d4718fc9321da822408c7ca0cd808b3d4a3f7",
            "windows": "e4c41ee6ee9c6c32a45d198463ec08d79bac3bd5fa58adc93d13fe4a08abc9d9",
            "linux-source": "fd146dc03ea55ccfe78c1a91d35b71f20089209e173163f98237aad9f5ec7540",
            "linux-orc": "7ec912ab59af3cc97874c456a56a8ae1eec520c385ec447e8a102b2bd122c90c",
        }
        self.assertEqual(set(lock["artifacts"]), set(expected_digests))
        for name, artifact in lock["artifacts"].items():
            expected_prefix = (
                "https://gitlab.freedesktop.org/gstreamer/gstreamer/-/archive/"
                if name == "linux-source"
                else "https://gstreamer.freedesktop.org/"
            )
            self.assertTrue(artifact["url"].startswith(expected_prefix))
            self.assertEqual(artifact["sha256"], expected_digests[name])

    def test_download_verifier_rejects_changed_content(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "sdk.tar.xz"
            path.write_bytes(b"fixture archive")
            artifact = {"filename": path.name, "sha256": "0" * 64}
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "SHA-256 mismatch"):
                gstreamer_sdk.verify_artifact(path, artifact)

    def test_archive_extraction_rejects_parent_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            archive = pathlib.Path(directory) / "unsafe.tar.xz"
            destination = pathlib.Path(directory) / "extract"
            with tarfile.open(archive, "w:xz") as output:
                member = tarfile.TarInfo("../escape.txt")
                member.size = 4
                output.addfile(member, io.BytesIO(b"oops"))
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "unsafe SDK archive path"):
                gstreamer_sdk.safe_extract_tar(archive, destination)
            self.assertFalse((pathlib.Path(directory) / "escape.txt").exists())

    def test_android_root_requires_both_verified_abi_slices(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory) / "android-sdk"
            for abi in ("arm64", "x86_64"):
                pkgconfig = root / abi / "lib/pkgconfig"
                pkgconfig.mkdir(parents=True)
                for module in gstreamer_sdk.ANDROID_MODULES:
                    (pkgconfig / f"{module}.pc").touch()
            self.assertEqual(gstreamer_sdk.select_android_root(root), root.resolve())
            (root / "x86_64").rename(root / "x86_64-missing")
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "arm64 and x86_64"):
                gstreamer_sdk.select_android_root(root)

    def test_android_root_does_not_reuse_one_slice_for_both_targets(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory) / "android-sdk"
            pkgconfig = root / "lib/pkgconfig"
            pkgconfig.mkdir(parents=True)
            for module in gstreamer_sdk.ANDROID_MODULES:
                (pkgconfig / f"{module}.pc").touch()
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "arm64 and x86_64"):
                gstreamer_sdk.select_android_root(root)

    def test_ios_xcframework_fixture_requires_device_and_simulator_slices(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            framework = pathlib.Path(directory) / "GStreamer.xcframework"
            framework.mkdir()
            with (framework / "Info.plist").open("wb") as metadata:
                plistlib.dump(
                    {"AvailableLibraries": [{"LibraryIdentifier": name} for name in gstreamer_sdk.IOS_SLICES]},
                    metadata,
                )
            for name in gstreamer_sdk.IOS_SLICES:
                slice_root = framework / name
                (slice_root / "Headers/gst").mkdir(parents=True)
                (slice_root / "libGStreamer.a").touch()
                (slice_root / "Headers/gst/gst.h").touch()
            self.assertEqual(gstreamer_sdk.select_ios_xcframework(pathlib.Path(directory)), framework.resolve())

    def test_github_environment_exports_sdk_path_and_pkg_config_search_path(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            github_env = root / "github-env"
            github_path = root / "github-path"
            github_env.touch()
            github_path.touch()
            with patch.dict(os.environ, {"GITHUB_ENV": str(github_env), "GITHUB_PATH": str(github_path)}):
                gstreamer_sdk.export_environment(
                    {"LINGXI_GSTREAMER_SDK_IOS": str(root / "GStreamer.xcframework"), "PKG_CONFIG_PATH": str(root / "lib/pkgconfig")},
                    (str(root / "bin"),),
                )
            self.assertEqual(
                github_env.read_text(encoding="utf-8").splitlines(),
                [f"LINGXI_GSTREAMER_SDK_IOS={root / 'GStreamer.xcframework'}", f"PKG_CONFIG_PATH={root / 'lib/pkgconfig'}"],
            )
            self.assertEqual(github_path.read_text(encoding="utf-8").splitlines(), [str(root / "bin")])

    def test_desktop_pkg_config_probe_is_confined_to_the_configured_sdk(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            pkgconfig = root / "lib/pkgconfig"
            plugin_dir = root / "lib/gstreamer-1.0"
            pkgconfig.mkdir(parents=True)
            plugin_dir.mkdir(parents=True)
            (plugin_dir / "libgstapp.dylib").touch()
            observed = []

            def fake_run(command, *, env, text, capture_output, check=False):
                observed.append((command, env))
                stdout = "1.28.8" if "--modversion" in command else str(plugin_dir)
                return type("Result", (), {"returncode": 0, "stdout": stdout, "stderr": ""})()

            with patch.object(gstreamer_sdk.subprocess, "run", side_effect=fake_run):
                result = gstreamer_sdk._run_pkg_config(
                    "/sdk/bin/pkg-config", str(pkgconfig), expected_plugins=("libgstapp.dylib",)
                )
            self.assertEqual(result, str(plugin_dir))
            self.assertEqual(len(observed), 3)
            for _, environment in observed:
                self.assertEqual(environment["PKG_CONFIG_PATH"], "")
                self.assertEqual(environment["PKG_CONFIG_LIBDIR"], str(pkgconfig))

    def test_macos_installs_pinned_packages_when_existing_framework_is_stale(self) -> None:
        lock = gstreamer_sdk.load_lock()
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            installs = []
            artifacts = {}
            for artifact in lock["artifacts"].values():
                path = base / artifact["filename"]
                path.touch()
                artifacts[artifact["filename"]] = path

            def fake_run(command, **kwargs):
                if command[0] == "sudo":
                    installs.append(command)
                    return type("Result", (), {"returncode": 0, "stdout": "", "stderr": ""})()
                return type("Result", (), {"returncode": 0, "stdout": "", "stderr": ""})()

            with patch.object(gstreamer_sdk, "download_artifact", side_effect=lambda artifact, _: artifacts[artifact["filename"]]):
                with patch.object(gstreamer_sdk.subprocess, "run", side_effect=fake_run):
                    with patch.object(
                        gstreamer_sdk,
                        "_run_pkg_config",
                        side_effect=[gstreamer_sdk.SetupError("GStreamer SDK version 1.20.3 does not match pinned 1.28.8"), "/fixture/plugins"],
                    ) as probe:
                        with patch.object(gstreamer_sdk, "export_environment"):
                            gstreamer_sdk.install_macos(lock, base / "cache")

            self.assertEqual(len(installs), 2)
            self.assertEqual(probe.call_count, 2)
            self.assertTrue(any("gstreamer-1.0-1.28.8-universal.pkg" in call[3] for call in installs))
            self.assertTrue(any("gstreamer-1.0-devel-1.28.8-universal.pkg" in call[3] for call in installs))

    def test_windows_rejects_unmarked_or_stale_sdk_root(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory) / "windows-sdk"
            root.mkdir()
            with self.assertRaisesRegex(gstreamer_sdk.SetupError, "unmarked or stale"):
                gstreamer_sdk.install_windows(gstreamer_sdk.load_lock(), root)

    def test_windows_installer_requires_the_exact_four_part_package_version(self) -> None:
        lock = gstreamer_sdk.load_lock()
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory) / "windows-sdk"
            installer = pathlib.Path(directory) / "installer.exe"
            installer.touch()
            plugin_dir = root / "lib/gstreamer-1.0"

            for version in ("1.28.8.1", "1.28.8.2", "1.28.9.1", "1.28.8", "1.28.8.1.1"):
                with self.subTest(version=version):
                    def fake_run(command, **kwargs):
                        if command[0] == str(installer):
                            (root / "bin").mkdir()
                            (root / "bin/pkg-config.exe").touch()
                            plugin_dir.mkdir(parents=True)
                            for name in gstreamer_sdk.PLUGIN_NAMES:
                                (plugin_dir / f"gst{name}.dll").touch()
                            return type("Result", (), {"returncode": 0, "stdout": "", "stderr": ""})()
                        stdout = version if "--modversion" in command else str(plugin_dir)
                        return type("Result", (), {"returncode": 0, "stdout": stdout, "stderr": ""})()

                    # The first successful install writes its own reuse marker.
                    with patch.object(gstreamer_sdk, "download_artifact", return_value=installer), \
                            patch.object(gstreamer_sdk.subprocess, "run", side_effect=fake_run), \
                            patch.object(gstreamer_sdk, "export_environment") as export:
                        if version == "1.28.8.1":
                            gstreamer_sdk.install_windows(lock, root)
                            export.assert_called_once()
                        else:
                            with self.assertRaisesRegex(
                                gstreamer_sdk.SetupError, "does not match pinned|reported an invalid version"
                            ):
                                gstreamer_sdk.install_windows(lock, root)
                            export.assert_not_called()

    def test_sdk_output_path_must_remain_under_runner_temp(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            with patch.dict(os.environ, {"RUNNER_TEMP": str(root)}):
                self.assertEqual(gstreamer_sdk._require_runner_temp_root(root / "gstreamer-sdk"), (root / "gstreamer-sdk").resolve())
                with self.assertRaisesRegex(gstreamer_sdk.SetupError, "must stay under RUNNER_TEMP"):
                    gstreamer_sdk._require_runner_temp_root(root.parent / "outside")

    def test_linux_source_build_enables_required_plugins_and_uses_only_offline_wraps(self) -> None:
        self.assertIn("-Dgstreamer-full-license=unknown", build_gstreamer_linux.MESON_OPTIONS)
        self.assertNotIn("-Dgst-full-license=unknown", build_gstreamer_linux.MESON_OPTIONS)
        for option in (
            "-Dgst-plugins-base:app=enabled",
            "-Dgst-plugins-base:audioconvert=enabled",
            "-Dgst-plugins-base:audioresample=enabled",
            "-Dgst-plugins-base:opus=enabled",
            "-Dgst-plugins-base:videoconvertscale=enabled",
            "-Dgst-plugins-good:rtp=enabled",
            "-Dgst-plugins-good:rtpmanager=enabled",
            "-Dgst-plugins-good:vpx=enabled",
        ):
            self.assertIn(option, build_gstreamer_linux.MESON_OPTIONS)
        self.assertIn("--wrap-mode=nodownload", (ROOT / "scripts/ci/build_gstreamer_linux.py").read_text(encoding="utf-8"))

    def test_linux_static_sdk_requires_archives_and_uses_their_own_metadata(self) -> None:
        lock = gstreamer_sdk.load_lock()
        self.assertNotEqual(build_gstreamer_linux.build_identity(lock), build_gstreamer_linux.build_identity(lock, True))
        self.assertNotIn("--default-library=both", build_gstreamer_linux.meson_options(False))
        self.assertIn("--default-library=both", build_gstreamer_linux.meson_options(True))
        with tempfile.TemporaryDirectory() as directory:
            prefix = pathlib.Path(directory)
            library_dir = prefix / build_gstreamer_linux.LIBDIR
            plugin_dir = library_dir / "gstreamer-1.0"
            plugin_pc = plugin_dir / "pkgconfig"
            plugin_pc.mkdir(parents=True)
            (library_dir / "pkgconfig").mkdir()
            (prefix / "share/licenses/GStreamer-1.28.8").mkdir(parents=True)
            for name in build_gstreamer_linux.RUNTIME_LIBRARIES:
                (library_dir / name).touch()
            for name in build_gstreamer_linux.PLUGIN_NAMES:
                (plugin_dir / f"libgst{name}.so").touch()

            with patch.object(build_gstreamer_linux, "_require_system_tool", return_value="pkg-config"), \
                    patch.object(build_gstreamer_linux, "_run_pkg_config"):
                with self.assertRaisesRegex(build_gstreamer_linux.SetupError, "missing static plugins"):
                    build_gstreamer_linux._validate_prefix(prefix, "1.28.8", True)

                for name in build_gstreamer_linux.PLUGIN_NAMES:
                    (plugin_dir / f"libgst{name}.a").touch()
                    (plugin_pc / f"gst{name}.pc").touch()
                (library_dir / "libgstreamer-1.0.a").touch()
                with self.assertRaisesRegex(build_gstreamer_linux.SetupError, "static core archives"):
                    build_gstreamer_linux._validate_prefix(prefix, "1.28.8", True)
                build_gstreamer_linux._remove_static_core_archives(prefix)
                self.assertFalse((library_dir / "libgstreamer-1.0.a").exists())
                self.assertTrue((plugin_dir / "libgstapp.a").exists())
                calls = []

                def fake_run(command, **kwargs):
                    calls.append(command)
                    stdout = str(plugin_pc) if "--variable=pcfiledir" in command else ""
                    return type("Result", (), {"stdout": stdout, "returncode": 0})()

                with patch.object(build_gstreamer_linux.subprocess, "run", side_effect=fake_run):
                    build_gstreamer_linux._validate_prefix(prefix, "1.28.8", True)
                self.assertEqual(sum("--static" in call for call in calls), len(build_gstreamer_linux.PLUGIN_NAMES))
                environment = build_gstreamer_linux._environment(prefix, True)
                self.assertIn(str(plugin_pc), environment["PKG_CONFIG_PATH"].split(os.pathsep))
                for suffix in ("", "_1_0"):
                    self.assertEqual(environment[f"GST_PLUGIN_PATH{suffix}"], "")
                    self.assertEqual(environment[f"GST_PLUGIN_SYSTEM_PATH{suffix}"], "")
                    self.assertEqual(environment[f"GST_REGISTRY{suffix}"], str(prefix / "static-plugin-registry.bin"))
                self.assertNotIn(str(plugin_pc), build_gstreamer_linux._environment(prefix)["PKG_CONFIG_PATH"].split(os.pathsep))

                with patch.object(build_gstreamer_linux.subprocess, "run", return_value=type("Result", (), {"stdout": "/unrelated", "returncode": 0})()):
                    with self.assertRaisesRegex(build_gstreamer_linux.SetupError, "outside the pinned SDK"):
                        build_gstreamer_linux._validate_prefix(prefix, "1.28.8", True)

    def test_linux_source_sdk_staging_resolves_system_glib_dependencies(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            base = pathlib.Path(directory)
            source_prefix = base / "source-prefix"
            library_dir = source_prefix / "lib/x86_64-linux-gnu"
            plugin_dir = library_dir / "gstreamer-1.0"
            pkgconfig_dir = library_dir / "pkgconfig"
            dependency_dir = base / "system-libraries"
            pkgconfig_dir.mkdir(parents=True)
            plugin_dir.mkdir(parents=True)
            dependency_dir.mkdir()
            for name in gstreamer_sdk.GSTREAMER_RUNTIME_LIBRARIES:
                (library_dir / name).write_bytes(name.encode("ascii"))
            for name in gstreamer_sdk.PLUGIN_NAMES:
                (plugin_dir / f"libgst{name}.so").write_bytes(name.encode("ascii"))
            runtime_dependencies = []
            for name in ("libglib-2.0.so.0", "libgobject-2.0.so.0", "libgio-2.0.so.0"):
                path = dependency_dir / name
                path.write_bytes(name.encode("ascii"))
                runtime_dependencies.append((name, path.resolve()))
            (source_prefix / "share/licenses/upstream/COPYING").parent.mkdir(parents=True)
            (source_prefix / "share/licenses/upstream/COPYING").write_text("fixture notice\n", encoding="utf-8")

            def fake_run(command, *, env=None, **kwargs):
                if command[1] == "--variable=libdir":
                    result = dependency_dir if command[2] in {"glib-2.0", "gobject-2.0", "gio-2.0"} else library_dir
                    return type("Result", (), {"returncode": 0, "stdout": str(result), "stderr": ""})()
                if command[1] == "--variable=pluginsdir":
                    return type("Result", (), {"returncode": 0, "stdout": str(plugin_dir), "stderr": ""})()
                return type("Result", (), {"returncode": 0, "stdout": "", "stderr": ""})()

            output = base / "staged-sdk"
            with patch.object(gstreamer_sdk.sys, "platform", "linux"):
                with patch.object(gstreamer_sdk.shutil, "which", return_value="pkg-config"):
                    with patch.object(gstreamer_sdk.subprocess, "run", side_effect=fake_run):
                        with patch.object(gstreamer_sdk, "_run_pkg_config", return_value=str(plugin_dir)):
                            with patch.object(gstreamer_sdk, "_ldd_dependencies", return_value=runtime_dependencies):
                                with patch.object(gstreamer_sdk, "_package_owners", return_value=set()):
                                    with patch.object(gstreamer_sdk, "export_environment"):
                                        with patch.dict(os.environ, {
                                            "PKG_CONFIG_LIBDIR": str(pkgconfig_dir),
                                            "LINGXI_GSTREAMER_SDK_LINUX_SOURCE": str(source_prefix),
                                        }):
                                            gstreamer_sdk.stage_linux_sdk(output)

            staged_library_dir = output / "lib/x86_64-linux-gnu"
            for name in gstreamer_sdk.RUNTIME_LIBRARIES:
                self.assertTrue((staged_library_dir / name).is_file(), name)
            self.assertFalse((library_dir / "libglib-2.0.so.0").exists())
            self.assertEqual(
                (output / "share/licenses/GStreamer/upstream/COPYING").read_text(encoding="utf-8"),
                "fixture notice\n",
            )

    def test_cached_linux_sdks_still_validate_and_never_fall_back_to_downloads(self) -> None:
        lock = build_gstreamer_linux.load_lock()
        for static in (False, True):
            with self.subTest(static=static), tempfile.TemporaryDirectory() as tmp:
                root = pathlib.Path(tmp)
                identity = build_gstreamer_linux.build_identity(lock, static)
                output = root / f"gstreamer-1.28.8-{identity}"
                marker = output / ".lingxi-gstreamer-linux-source-sdk"
                with patch.object(build_gstreamer_linux, "download_artifact", side_effect=RuntimeError("cold build")) as download:
                    with self.assertRaisesRegex(build_gstreamer_linux.SetupError, "missing"):
                        build_gstreamer_linux._build_sdk(root, lock, static, require_cached=True)
                    download.assert_not_called()
                    with self.assertRaisesRegex(RuntimeError, "cold build"):
                        build_gstreamer_linux._build_sdk(root, lock, static)
                    output.mkdir()
                    marker.write_text("stale")
                    with self.assertRaisesRegex(build_gstreamer_linux.SetupError, "stale"):
                        build_gstreamer_linux._build_sdk(root, lock, static, require_cached=True)
                    marker.write_text(identity)
                    with self.assertRaises(build_gstreamer_linux.SetupError):
                        build_gstreamer_linux._build_sdk(root, lock, static, require_cached=True)
                    with patch.object(build_gstreamer_linux, "_validate_prefix") as validate:
                        self.assertEqual(build_gstreamer_linux._build_sdk(root, lock, static, require_cached=True), output / "prefix")
                        validate.assert_called_once_with(output / "prefix", lock["version"], static)
                    self.assertEqual(download.call_count, 1)

    def test_workflows_provision_sdk_before_native_media_gates(self) -> None:
        ci = ROOT / ".github/workflows/ci.yml"
        unit = job_block(ci, "unit-tests")
        self.assertIn("runs-on: ubuntu-22.04", unit)
        self.assertIn("scripts/ci/build_gstreamer_linux.py", unit)
        self.assertIn("--static-plugins", unit)
        self.assertIn("gstreamer-linux-static-jammy-", unit)
        self.assertIn("gstreamer-sdk/linux-static", unit)
        self.assertLess(unit.index("Install pinned Meson"), unit.index("Build and validate the pinned GStreamer static SDK"))
        self.assertLess(unit.index("Build and validate the pinned GStreamer static SDK"), unit.index("cargo test --locked --workspace --all-features --no-fail-fast"))

        lint = job_block(ci, "lint")
        self.assertIn("runs-on: ubuntu-26.04", lint)
        self.assertIn("libgstreamer1.0-dev", lint)
        self.assertIn("libgstreamer-plugins-base1.0-dev", lint)
        self.assertIn("gstreamer1.0-plugins-good", lint)
        self.assertLess(lint.index("Install GStreamer development libraries"), lint.index("cargo clippy --locked --workspace"))

        clients = ROOT / ".github/workflows/clients.yml"
        for job_name, gate in (
            ("android-store-native", "Build Store native runtime"),
            ("android-direct-native", "Build Direct JNI"),
            ("ios-shared", "Build XCFramework + Swift bindings"),
            ("ios", "Build XCFramework + Swift bindings"),
        ):
            block = job_block(clients, job_name)
            platform = "ios" if job_name.startswith("ios") else "android"
            cache = block.index("actions/cache@v6")
            self.assertLess(block.index(f"scripts/ci/gstreamer_sdk.py {platform} --cache-info"), cache)
            self.assertIn("path: ${{ steps.gst-archive.outputs.path }}", block)
            self.assertIn("key: ${{ steps.gst-archive.outputs.key }}", block)
            self.assertLess(cache, block.index(f"scripts/ci/gstreamer_sdk.py {platform} --{platform}-platform-only"))
            self.assertLess(block.index(f"scripts/ci/gstreamer_sdk.py {platform}"), block.index(gate))

        store = job_block(clients, "android-store-native")
        self.assertLess(store.index("--variant play"), store.index("actions/upload-artifact"))
        for required_input in (
            "app/build/jni/play/release", "app/src/main/java/com/lingxi/code/bindings",
            "app/libs/sherpa-onnx", "app/build/mobileLinuxNative/play",
            "build/mobileLinuxSdk/maven", "sdk-rootfs",
        ):
            self.assertIn(required_input, store.split("Package Store Gradle inputs", 1)[1])
        for job_name in ("android", "android-emulator"):
            consumer = job_block(clients, job_name)
            self.assertIn("android-store-native", consumer)
            self.assertNotIn("build-mobile-linux-native.sh", consumer)
            self.assertLess(consumer.index("download-store"), consumer.index("restore-store"))
            self.assertNotIn("stage-mobile-linux-assets.", consumer)
            evidence = '-PlingxiRootfsEvidenceDir="$RUNNER_TEMP/sdk-rootfs"' if job_name == "android" else '--rootfs-evidence "$RUNNER_TEMP/sdk-rootfs"'
            self.assertLess(consumer.index("restore-store"), consumer.index(evidence))
        gradle = (ROOT / "apps/android/native/app/build.gradle.kts").read_text()
        for gate in ('listOf("play", "direct")', 'dependsOn("verify${capitalized}MobileLinuxNative")',
                     'rootProject.file("scripts/stage-mobile-linux-assets.sh").absolutePath', 'dependsOn(stageAssets)',
                     '"merge${variantName}Assets"', 'finalizedBy(verifyApk)'):
            self.assertIn(gate, gradle)
        self.assertIn('-PlingxiRootfsEvidenceDir={rootfs_evidence}', (ROOT / "scripts/tests/run_goal_mobile_ci.py").read_text())

        primary = job_block(clients, "android")
        emulators = job_block(clients, "android-emulator")
        self.assertNotIn(":app:assemblePlayDebug", primary)
        self.assertIn(":app:testPlayDebugUnitTest :app:testDirectDebugUnitTest", primary)
        self.assertIn(":app:assembleDirectDebug :app:assembleDirectDebugAndroidTest", primary)
        play = emulators.index(":app:assemblePlayDebug :app:assemblePlayDebugAndroidTest")
        self.assertLess(emulators.index("if: matrix.suite == 'regressions'"), play)
        self.assertLess(emulators.index("stage-local-app-fixtures.py"), play)
        self.assertLess(play, emulators.index("uses: reactivecircus/android-emulator-runner"))

        producer = job_block(clients, "ios-shared")
        host_sdk = 'scripts/ci/gstreamer_sdk.py macos --root "$RUNNER_TEMP/gstreamer-sdk/macos"'
        self.assertLess(producer.index("Prepare simulator support"), producer.index(host_sdk))
        self.assertLess(producer.index(host_sdk), producer.index("Build XCFramework + Swift bindings"))
        ios = job_block(clients, "ios")
        self.assertNotIn(host_sdk, ios)
        runtime = job_block(clients, "ios-linux")
        self.assertIn("fetch-sdk-rootfs.py --abi arm64-v8a --output", runtime)
        self.assertIn("build-linux-runtime.sh --rootfs-archive", runtime)
        self.assertIn("shared_ios_linux.py publish", runtime)
        self.assertNotIn("build-linux-runtime.sh", ios)
        self.assertIn("IOS_LINUX_DIGEST: ${{ needs.ios-linux.outputs.digest }}", ios)
        self.assertLess(ios.index("shared_ios_linux.py restore"), ios.index("verify-linux-runtime.sh"))
        self.assertIn("fetch-sdk-rootfs.py --output", store)
        self.assertLess(ios.index("verify-linux-runtime.sh"), ios.index("Build XCFramework + Swift bindings"))

        desktop = job_block(ROOT / ".github/workflows/desktop-packages.yml", "package")
        self.assertIn("runner: ubuntu-22.04", desktop)
        self.assertIn("actions/cache@v6", desktop)
        for workflow in (unit, desktop):
            self.assertIn("id: gstreamer-sdk-cache", workflow)
            meson = workflow.split("Install pinned Meson", 1)[1].split("      - name:", 1)[0]
            self.assertIn("steps.gstreamer-sdk-cache.outputs.cache-hit != 'true'", meson)
            self.assertIn("bison flex ninja-build", meson)
            self.assertIn("--require-hashes", meson)
            self.assertIn("steps.gstreamer-sdk-cache.outputs.cache-hit == 'true' && '--require-cached'", workflow)
        self.assertLess(desktop.index("Restore the pinned Linux GStreamer runtime SDK cache"), desktop.index("Build the pinned upstream Linux GStreamer SDK"))
        self.assertLess(desktop.index("Build the pinned upstream Linux GStreamer SDK"), desktop.index("Stage the Linux GStreamer package SDK"))
        for platform in ("linux", "macos", "windows"):
            self.assertIn(f"scripts/ci/gstreamer_sdk.py {platform}", desktop)
        cargo_gate = desktop.index("Check and test native Rust host")
        for setup in ("Stage the Linux GStreamer package SDK", "Install the pinned macOS GStreamer SDK", "Install the pinned Windows GStreamer SDK"):
            self.assertLess(desktop.index(setup), cargo_gate)


if __name__ == "__main__":
    unittest.main()
