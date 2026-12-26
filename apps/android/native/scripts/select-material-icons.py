#!/usr/bin/env python3
"""Keep imported AndroidX icon classes, Kotlin package metadata and notices."""
import io
from pathlib import Path
import re
import sys
import zipfile

IMPORT = re.compile(
    r"^\s*import\s+(androidx\.compose\.material\.icons\.(?:automirrored\.)?"
    r"(?:filled|outlined|rounded|sharp|twotone)\.(?:\w+|\*))", re.MULTILINE
)


def select(src: Path, output: Path, aar: Path) -> None:
    requested = set()
    for source in src.rglob("*.kt"):
        for name in IMPORT.findall(source.read_text(encoding="utf-8")):
            if name.endswith(".*"):
                raise ValueError(f"Use explicit Material icon imports in {source}")
            # Kotlin aliases still import the original extension property.
            requested.add(name.replace(".", "/") + "Kt.class")

    with zipfile.ZipFile(aar) as package:
        payload = package.read("classes.jar")
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(payload)) as classes:
        available = set(classes.namelist())
        selected = available & requested
        if requested and not selected:
            raise ValueError("No imported icons found in extended Material archive")
        # Core properties resolve via the normal core dependency. Retain the
        # module mapping so Kotlin can resolve the remaining top-level getters.
        keep = selected | {n for n in available if n.startswith("META-INF/") and not n.endswith("/")}
        with zipfile.ZipFile(output, "w") as result:
            for name in sorted(keep):
                result.writestr(zipfile.ZipInfo(name), classes.read(name), compress_type=zipfile.ZIP_DEFLATED)
        print(f"Selected {len(selected)} of {sum(n.endswith('.class') for n in available)} extended Material icons")


if __name__ == "__main__":
    select(*(Path(arg) for arg in sys.argv[1:]))
