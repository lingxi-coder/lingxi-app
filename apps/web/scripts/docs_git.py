"""Read pinned handbook sources through a single Git process per repository."""
from contextlib import contextmanager
from functools import cache
from pathlib import Path
import subprocess


@contextmanager
def blob_reader(repo: Path):
    # -Z frames both requests and headers with NUL. A missing path may itself
    # contain newlines, and file bodies must be read by byte count.
    command = ["git", "-C", str(repo), "cat-file", "--batch", "-Z"]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        writer, reader = process.stdin, process.stdout
        assert writer and reader

        @cache
        def read(revision: str, path: str) -> bytes | None:
            key = f"{revision}:{path}".encode()
            if b"\0" in key:
                raise ValueError("Invalid Git object name")
            writer.write(key + b"\0")
            writer.flush()
            header = bytearray()
            while (char := reader.read(1)) != b"\0":
                if not char:
                    raise RuntimeError(f"{repo.name}: incomplete Git response for {path}")
                header.extend(char)
            if header == key + b" missing":
                return None
            _, kind, size = header.split()
            if kind != b"blob":
                raise ValueError(f"{repo.name}: expected a source blob for {path}")
            data = reader.read(int(size))
            if len(data) != int(size) or reader.read(1) != b"\0":
                raise RuntimeError(f"{repo.name}: truncated Git blob for {path}")
            return data

        try:
            yield read
        finally:
            read.cache_clear()
            writer.close()
    if process.returncode:
        raise subprocess.CalledProcessError(process.returncode, command)
