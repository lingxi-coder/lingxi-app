"""Operator-recorded pilot receipts. No connection to application telemetry."""
import argparse
import json
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import UUID, uuid4

DAY = timedelta(days=1)
UTC = timezone.utc


# Validate before fromisoformat can normalize malformed minutes or truncate precision.
TIME = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.([0-9]{1,6}))?)?)"
    r"(Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))"
)


def timestamp(value):
    match = TIME.fullmatch(value)
    if not match:
        raise ValueError("expected ISO time with Z or offset within ±14:00")
    local, fraction, offset = match.groups()
    if fraction:  # Python 3.9 accepts only three or six fractional digits.
        local += "0" * (6 - len(fraction))
    try:
        return datetime.fromisoformat(local + ("+00:00" if offset == "Z" else offset)).astimezone(UTC)
    except OverflowError as exc:
        raise ValueError("UTC timestamp out of range") from exc


def anonymous_key(value):
    key = UUID(value)
    if key.version != 4 or str(key) != value:
        raise ValueError("expected canonical UUIDv4")
    return value


def report(db, as_of):
    # Read one consistent snapshot. Never expose participant or task keys.
    rows = db.execute("""
        SELECT p.id, t.started, t.useful, t.origin
        FROM participants p LEFT JOIN tasks t
          ON t.participant = p.id AND t.useful <= ?
        WHERE p.enrolled <= ?
        ORDER BY p.id, t.useful
    """, (as_of.isoformat(), as_of.isoformat()))
    first = {}
    d7, cumulative = set(), set()
    enrolled = set()
    for user, start, done, origin in rows:
        enrolled.add(user)
        if done is None:
            continue
        completed = timestamp(done)
        anchor = first.setdefault(user, completed)
        # A task already underway at activation is not a return.
        if origin != "active":
            continue
        started = timestamp(start) - anchor
        if DAY <= started and completed - anchor < 8 * DAY:
            cumulative.add(user)
            if started >= 7 * DAY:
                d7.add(user)

    cutoff = as_of - 8 * DAY
    mature = {user for user, anchor in first.items() if anchor <= cutoff}

    def metric(users):
        count = len(users & mature)
        return {"users": count, "rate": count / len(mature) if mature else None}

    return {
        "as_of": as_of.isoformat(), "first_useful_cutoff_inclusive": cutoff.isoformat(),
        "enrolled": len(enrolled), "no_useful_task": len(enrolled) - len(first),
        "first_useful_users": len(first), "pending_users": len(first) - len(mature),
        "mature_users": len(mature), "d7": metric(d7), "d1_to_d7": metric(cumulative),
    }


def record(db, args, now):
    at = now.isoformat()
    # The pre-issued code is also the primary key. BEGIN IMMEDIATE serializes
    # lookup and insert across processes, including on original pilot databases.
    if args.action in ("enroll", "start"):
        participant = db.execute("SELECT enrolled FROM participants WHERE id=?", (args.key,)).fetchone()
        task = db.execute("SELECT participant, started, origin FROM tasks WHERE id=?", (args.key,)).fetchone()
        if args.action == "enroll":
            if task:
                raise ValueError("key already used for a task")
            if participant:
                return {"participant": args.key, "enrolled": participant[0]}
            db.execute("INSERT INTO participants VALUES (?, ?)", (args.key, at))
            return {"participant": args.key, "enrolled": at}
        if participant or (task and (task[0], task[2]) != (args.participant, args.origin)):
            raise ValueError("key already used for a different registration")
        if task:
            return {"task": args.key, "started": task[1], "origin": task[2]}

    row = db.execute("SELECT enrolled FROM participants WHERE id=?", (args.participant,)).fetchone()
    if not row or at < row[0]:
        raise ValueError("unknown participant or task before enrollment")
    if args.action == "start":
        task = args.key
        db.execute("INSERT INTO tasks VALUES (?, ?, ?, ?, NULL)",
                   (task, args.participant, at, args.origin))
        return {"task": task, "started": at, "origin": args.origin}

    keys = (args.participant, args.task)
    row = db.execute("SELECT started, useful FROM tasks WHERE participant=? AND id=?", keys).fetchone()
    if not row or at < row[0]:
        raise ValueError("unknown task or confirmation before start")
    if row[1] is None:
        db.execute("UPDATE tasks SET useful=? WHERE participant=? AND id=?", (at, *keys))
    return {"task": args.task, "useful": row[1] or at, "duplicate": row[1] is not None}


def initialize(db, mode):
    db.executescript("""
        BEGIN;
        CREATE TABLE pilot (mode TEXT NOT NULL);
        CREATE TABLE participants (id TEXT PRIMARY KEY, enrolled TEXT NOT NULL);
        CREATE TABLE tasks (
            id TEXT PRIMARY KEY, participant TEXT NOT NULL REFERENCES participants(id),
            started TEXT NOT NULL, origin TEXT NOT NULL CHECK(origin IN ('active','assisted')),
            useful TEXT CHECK(useful >= started)
        );
    """)
    db.execute("INSERT INTO pilot VALUES (?)", (mode,))


def run(args):
    os.umask(0o077)
    if args.action == "init":
        args.db.touch(mode=0o600, exist_ok=False)
    with closing(sqlite3.connect(args.db.resolve().as_uri() + "?mode=rw", uri=True)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        if args.action == "init":
            mode = "simulation" if args.simulation else "pilot"
            initialize(db, mode)
            return {"mode": mode}

        db.execute("BEGIN" if args.action in ("report", "new-key") else "BEGIN IMMEDIATE")
        mode, = db.execute("SELECT mode FROM pilot").fetchone()
        if args.action == "new-key":
            return {"mode": mode, "key": str(uuid4())}
        now = datetime.now(UTC)
        if args.action == "report":
            as_of = args.as_of or now
            if mode != "simulation" and as_of > now:
                raise ValueError("cannot project live observations into the future")
            result = report(db, as_of)
        else:
            if (mode == "simulation") != bool(args.at):
                raise ValueError("--at is required only for simulation and forbidden for live receipts")
            result = record(db, args, args.at or now)
        return {"mode": mode, **result}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, type=Path)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("new-key", help="issue a random code before enrollment or task registration")
    actions.add_parser("init").add_argument("--simulation", action="store_true")
    for name in ("enroll", "start", "confirm"):
        action = actions.add_parser(name)
        action.add_argument("--at", type=timestamp, help="simulation only, ISO timestamp with offset")
        if name in ("enroll", "start"):
            action.add_argument("--key", required=True, type=anonymous_key)
        if name == "enroll":
            action.add_argument("--consent", action="store_true", required=True)
        else:
            action.add_argument("participant")
        if name == "start":
            action.add_argument("--origin", choices=("active", "assisted"), required=True)
        if name == "confirm":
            action.add_argument("task")
            action.add_argument("--useful", action="store_true", required=True,
                                help="participant confirmed useful business outcome")
    actions.add_parser("report").add_argument("--as-of", type=timestamp)
    args = parser.parse_args()
    try:
        print(json.dumps(run(args), indent=2))
    except (OSError, sqlite3.Error, ValueError, OverflowError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
