"""Build the minimal input archive for the private Stage renderer VM."""
import base64
import hashlib
import tarfile
from pathlib import Path

apps = Path(__file__).resolve().parents[3]
files = {
    "dataset-renderer/Dockerfile": "worker/Dockerfile",
    "dataset-renderer/worker.mjs": "worker/worker.mjs",
    "dataset-renderer/supervisor.mjs": "supervisor.mjs",
    "firebase/src/stage-workload.mjs": "stage-workload.mjs",
    "firebase/deploy/dataset-gateway/package.json": "package.json",
    "firebase/deploy/dataset-gateway/package-lock.json": "package-lock.json",
}
with tarfile.open("source.tgz", "w:gz") as archive:
    for source, destination in files.items():
        archive.add(apps / source, destination)

data = Path("source.tgz").read_bytes()
Path("render-source.txt").write_bytes(base64.b64encode(data))
Path("render-digest.txt").write_text(hashlib.sha256(data).hexdigest())
