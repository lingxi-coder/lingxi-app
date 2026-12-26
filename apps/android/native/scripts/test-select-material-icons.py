#!/usr/bin/env python3
"""Test icon selection using a tiny fixture, without a Gradle download."""
import io
from pathlib import Path
import runpy
import tempfile
import unittest
import zipfile

select = runpy.run_path(str(Path(__file__).with_name("select-material-icons.py")))["select"]


class IconSelectionTest(unittest.TestCase):
    def test_alias_auto_mirroring_metadata_and_determinism(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            source = base / "Example.kt"
            source.write_text(
                "import androidx.compose.material.icons.Icons\n"
                "import androidx.compose.material.icons.outlined.Close\n"
                "import androidx.compose.material.icons.automirrored.outlined.Nav as Arrow\n",
                encoding="utf-8",
            )
            archive, output = base / "icons.aar", base / "selected.jar"
            classes = io.BytesIO()
            wanted = "androidx/compose/material/icons/automirrored/outlined/NavKt.class"
            metadata = "META-INF/icons.kotlin_module"
            with zipfile.ZipFile(classes, "w") as jar:
                jar.writestr(wanted, b"mirrored")
                jar.writestr("androidx/compose/material/icons/outlined/NavKt.class", b"unused")
                jar.writestr(metadata, b"mapping")
            with zipfile.ZipFile(archive, "w") as package:
                package.writestr("classes.jar", classes.getvalue())
            select(base, output, archive)
            original = output.read_bytes()
            with zipfile.ZipFile(output) as jar:
                self.assertEqual(set(jar.namelist()), {wanted, metadata})
                self.assertEqual(jar.read(wanted), b"mirrored")
            select(base, output, archive)
            self.assertEqual(output.read_bytes(), original)
            source.write_text("import androidx.compose.material.icons.outlined.*\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "explicit"):
                select(base, output, archive)


if __name__ == "__main__":
    unittest.main()
