"""Exercise the operator CLI across processes, including the January cohort."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import sqlite3
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from uuid import uuid4

import pilot

CLI = Path(__file__).with_name("pilot.py")
FIRST = "2027-01-02T09:00:00-08:00"
D7 = "2027-01-09T17:00:00Z"
END = "2027-01-10T09:00:00-08:00"


class PilotTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = Path(folder.name) / "receipts.sqlite"

    def cli(self, *args, reject=False):
        process = subprocess.run([sys.executable, str(CLI), "--db", str(self.db), *args],
                                 capture_output=True, text=True)
        if reject:
            self.assertEqual(process.returncode, 2, process.stderr)
            self.assertEqual(process.stdout, "")
            return
        self.assertEqual(process.returncode, 0, process.stderr)
        return json.loads(process.stdout)

    def enroll(self):
        return self.cli("enroll", "--key", str(uuid4()), "--consent", "--at", "2027-01-01T00:00:00Z")["participant"]

    def task(self, user, start, done=None, origin="active"):
        task = self.cli("start", user, "--key", str(uuid4()), "--origin", origin, "--at", start)["task"]
        if done:
            self.cli("confirm", user, task, "--useful", "--at", done)
        return task

    def test_january_snapshot(self):
        self.cli("init", "--simulation")
        users = [self.enroll() for _ in range(6)]
        a, b, c, late, empty, early = users
        for user in (a, b, c, early):
            self.task(user, "2027-01-02T16:00Z", FIRST, "assisted")
        self.task(late, FIRST, "2027-01-02T17:00:00.000001Z")
        self.task(late, D7, "2027-01-10T06:00Z")
        self.task(empty, FIRST)
        # Two returns count once. Completion exactly at 168h is included.
        self.task(a, D7, D7)
        self.task(a, "2027-01-10T03:00Z", "2027-01-10T16:59:59.999999Z")
        self.task(b, D7, END)
        self.task(b, D7, D7, "assisted")
        self.task(b, "2027-01-02T16:01Z", D7)
        self.task(c, "2027-01-09T16:59:59Z", D7)  # D6 start, D7 finish
        self.task(c, "2027-01-03T17:00Z", "2027-01-03T17:00Z")
        self.task(early, "2027-01-02T18:00Z", "2027-01-03T16:59:59Z")
        result = self.cli("report", "--as-of", END)
        self.assertEqual(result, {
            "mode": "simulation", "as_of": "2027-01-10T17:00:00+00:00",
            "first_useful_cutoff_inclusive": "2027-01-02T17:00:00+00:00",
            "enrolled": 6, "first_useful_users": 5, "no_useful_task": 1,
            "pending_users": 1, "mature_users": 4,
            "d7": {"users": 1, "rate": 0.25}, "d1_to_d7": {"users": 2, "rate": 0.5},
        })
        before = self.cli("report", "--as-of", "2027-01-10T16:59:59.999999Z")
        self.assertEqual(before["pending_users"], 5)
        self.assertIsNone(before["d7"]["rate"])
        self.assertEqual(self.cli("report", "--as-of", FIRST)["first_useful_users"], 4)

    def test_retry_is_immutable_and_telemetry_cannot_confirm(self):
        self.cli("init", "--simulation")
        a, b = self.enroll(), self.enroll()
        task = self.task(a, FIRST, FIRST)
        replay = self.cli("confirm", a, task, "--useful", "--at", D7)
        self.assertTrue(replay["duplicate"])
        self.assertEqual(replay["useful"], "2027-01-02T17:00:00+00:00")
        self.cli("confirm", b, task, "--useful", "--at", D7, reject=True)
        self.cli("confirm", a, task, "--useful", "--at", "2027-01-02T12:00Z", reject=True)
        other = self.task(a, D7)
        for event in ("--model-reply", "--approval", "--retry", "--prompt"):
            self.cli("confirm", a, other, "--at", D7, "--useful", event, reject=True)
        self.cli("confirm", a, other, "--at", D7, reject=True)
        self.cli("report", "--as-of", "2027-01-10T09:00", reject=True)
        self.assertEqual(self.cli("report", "--as-of", END)["d7"], {"users": 0, "rate": 0})

    def test_live_clock_and_consent(self):
        self.cli("report", reject=True)
        self.cli("init")
        self.assertEqual(self.db.stat().st_mode & 0o777, 0o600)
        self.cli("init", "--simulation", reject=True)
        self.cli("enroll", "--key", str(uuid4()), reject=True)
        self.cli("enroll", "--key", str(uuid4()), "--consent", "--at", FIRST, reject=True)
        user = self.cli("enroll", "--key", str(uuid4()), "--consent")["participant"]
        task = self.cli("start", user, "--key", str(uuid4()), "--origin", "active")["task"]
        self.cli("confirm", user, task, "--useful")
        self.cli("report", "--as-of", "2099-01-01T00:00Z", reject=True)
        result = self.cli("report")
        self.assertEqual(result["mode"], "pilot")
        self.assertEqual(result["pending_users"], 1)
        self.assertIsNone(result["d7"]["rate"])

    def test_registration_recovery_and_conflicts(self):
        self.cli("init", "--simulation")
        user, task = (self.cli("new-key")["key"] for _ in range(2))
        enroll = ("enroll", "--consent", "--key", user)
        start = ("start", user, "--origin", "active", "--key", task)
        for command in (enroll, start):
            with ThreadPoolExecutor(max_workers=4) as pool:
                receipts = list(pool.map(lambda _: self.cli(*command, "--at", FIRST), range(4)))
            self.assertEqual(receipts, [receipts[0]] * 4)
            self.assertEqual(self.cli(*command, "--at", D7), receipts[0])
        self.cli("confirm", user, task, "--useful", "--at", FIRST)
        self.assertEqual(self.cli(*start, "--at", D7)["started"], "2027-01-02T17:00:00+00:00")
        self.assertTrue(self.cli("confirm", user, task, "--useful", "--at", D7)["duplicate"])
        other = self.enroll()
        for command in [
            ("enroll", "--consent"), ("start", user, "--origin", "active"),
            ("enroll", "--consent", "--key", "alice@example.com"),
            ("enroll", "--consent", "--key", task),
            ("start", user, "--origin", "active", "--key", user),
            ("start", other, "--origin", "active", "--key", task),
            ("start", user, "--origin", "assisted", "--key", task),
        ]:
            self.cli(*command, "--at", D7, reject=True)
        result = self.cli("report", "--as-of", END)
        self.assertEqual((result["enrolled"], result["mature_users"], result["d7"]["users"]), (2, 1, 0))
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM tasks").fetchone()[0], 1)

    def test_strict_time_on_input_and_snapshot(self):
        self.cli("init", "--simulation")
        for value in ("2027-01-10T09:00:00-08:60", "2027-01-10T09:00+14:01",
                      "2027-01-10T09:00+24:00", "2027-01-10T09:00-08:00:30",
                      "2027-01-10T09:00:00.0000001Z", "2027-02-29T09:00Z",
                      "2027-01-10T09:60Z", "0001-01-01T00:00+14:00"):
            with self.subTest(value=value):
                self.cli("report", "--as-of", value, reject=True)
                self.cli("enroll", "--consent", "--key", str(uuid4()), "--at", value, reject=True)
        for offset, hour in (("+14:00", "23"), ("-14:00", "09")):
            snapshot = self.cli("report", "--as-of", "2027-01-10T" + hour + ":00:00.1" + offset)
            self.assertEqual(snapshot["enrolled"], 0)
            self.assertEqual(snapshot["as_of"], "2027-01-10T" + ("09" if hour == "23" else "23") + ":00:00.100000+00:00")


class BoundaryTests(unittest.TestCase):
    anchor = datetime(2027, 1, 2, 17, tzinfo=timezone.utc)

    def snapshot(self, as_of, start=None, done=None):
        with closing(sqlite3.connect(":memory:")) as db:
            pilot.initialize(db, "simulation")
            first = self.anchor.isoformat()
            db.execute("INSERT INTO participants VALUES ('user', ?)", (first,))
            db.execute("INSERT INTO tasks VALUES ('first', 'user', ?, 'active', ?)", (first, first))
            if start is not None:
                db.execute("INSERT INTO tasks VALUES ('next', 'user', ?, 'active', ?)",
                           (start.isoformat(), done.isoformat()))
            return pilot.report(db, as_of)

    def test_isolated_boundaries(self):
        anchor = self.anchor
        # Exactly one possible return per snapshot. No second receipt can mask a failure.
        for hours, counts in [
            (24, [(0, 0), (1, 0), (1, 0)]),
            (168, [(1, 0), (1, 1), (1, 1)]),
            (192, [(1, 1), (0, 0), (0, 0)]),
        ]:
            for delta, expected in zip((-1, 0, 1), counts):
                with self.subTest(hours=hours, delta=delta):
                    at = anchor + timedelta(hours=hours, microseconds=delta)
                    # At the upper edge vary completion only, with a valid D7 start.
                    start = anchor + timedelta(hours=170) if hours == 192 else at
                    result = self.snapshot(anchor + timedelta(days=9), start, at)
                    self.assertEqual(result["mature_users"], 1)
                    self.assertEqual((result["d1_to_d7"]["users"], result["d7"]["users"]), expected)

    def test_kills_boundary_mutations(self):
        source = CLI.read_text()
        for original, mutant in [
            ("DAY <= started", "DAY < started"),
            ("started >= 7 * DAY", "started > 7 * DAY"),
            ("completed - anchor < 8 * DAY", "completed - anchor <= 8 * DAY"),
            ("anchor <= cutoff", "anchor < cutoff"),
        ]:
            with self.subTest(mutant=mutant), tempfile.TemporaryDirectory() as directory:
                self.assertEqual(source.count(original), 1)
                root = Path(directory)
                (root / "pilot.py").write_text(source.replace(original, mutant))
                (root / "test_pilot.py").write_text(Path(__file__).read_text())
                check = "test_isolated_boundaries" if "cutoff" not in mutant else "test_maturity"
                process = subprocess.run(
                    [sys.executable, "-m", "unittest", "test_pilot.BoundaryTests." + check],
                    cwd=root, capture_output=True, text=True)
                self.assertEqual(process.returncode, 1, process.stderr)
                self.assertIn("FAIL: " + check, process.stderr)
                self.assertNotIn("ERROR:", process.stderr)

    def test_maturity(self):
        anchor = self.anchor
        for delta, expected in [(-1, 0), (0, 1), (1, 1)]:
            with self.subTest(delta=delta):
                result = self.snapshot(anchor + timedelta(days=8, microseconds=delta))
                self.assertEqual(result["mature_users"], expected)
                self.assertEqual(result["d7"]["rate"], 0 if expected else None)
