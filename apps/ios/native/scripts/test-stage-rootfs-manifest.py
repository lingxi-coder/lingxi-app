#!/usr/bin/env python3
"""Exercise the Xcode rootfs build phase with isolated staged files."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

native = Path(__file__).resolve().parent.parent
extract = (
    'require "yaml"; project = YAML.load_file(ARGV.fetch(0)); '
    'phase = project.fetch("targets").fetch("LingxiCode").fetch("preBuildScripts")'
    '.find { |item| item["name"] == "Stage Alpine rootfs" }; '
    'abort "rootfs phase missing" unless phase; print phase.fetch("script")'
)
script = subprocess.check_output(['ruby', '-e', extract, str(native / 'project.yml')], text=True)

with tempfile.TemporaryDirectory(prefix='lingxi-ios-rootfs-phase-') as temporary:
    root = Path(temporary)
    source = root / 'checkout/apps/ios/native'
    stage = source / 'build/linux-runtime/openminis'
    resources = stage / 'resources'
    resources.mkdir(parents=True)
    (source / 'scripts').mkdir()
    shutil.copy2(native / 'scripts/stage-rootfs.py', source / 'scripts')
    receipt = root / 'derived/alpine-rootfs-inventory.json'
    archive = b'isolated rootfs fixture\n'
    (resources / 'alpine-rootfs.zip').write_bytes(archive)
    (resources / 'runtime-manifest.json').write_text('{"legacy":true}\n')
    patch = resources / 'RootfsPatch.bundle'
    patch.mkdir()
    (patch / 'change').write_bytes(b'one')
    (patch / 'remove').write_bytes(b'old')
    (resources / 'default_mount').mkdir()
    (resources / 'default_mount/file').write_bytes(b'old')
    (resources / 'libvdso.so.elf').write_bytes(b'elf')
    destination = root / 'products/LingxiCode.app'
    environment = dict(os.environ, SRCROOT=str(source), PLATFORM_NAME='iphoneos', CONFIGURATION='Debug',
                       TARGET_BUILD_DIR=str(destination.parent), SCRIPT_OUTPUT_FILE_0=str(receipt),
                       UNLOCALIZED_RESOURCES_FOLDER_PATH=destination.name)

    missing = subprocess.run(['/bin/bash', '-euo', 'pipefail', '-c', script],
                             env=environment, capture_output=True, text=True)
    assert missing.returncode != 0, 'legacy metadata must not satisfy the current build phase'
    assert 'Linux runtime manifest is missing' in missing.stdout + missing.stderr
    assert not (destination / 'linux-runtime-manifest.json').exists()

    current = b'{"current":true}\n'
    (stage / 'manifest.json').write_bytes(current)
    subprocess.run(['/bin/bash', '-euo', 'pipefail', '-c', script],
                   env=environment, check=True, capture_output=True, text=True)
    assert (destination / 'linux-runtime-manifest.json').read_bytes() == current
    assert (destination / 'alpine-rootfs.zip').read_bytes() == archive

    def sync():
        subprocess.run(['/bin/bash', '-euo', 'pipefail', '-c', script],
                       env=environment, check=True, capture_output=True, text=True)

    output_archive = destination / 'alpine-rootfs.zip'
    staged = destination / 'RootfsPatch.bundle'
    unchanged = [output_archive, staged / 'change', receipt]
    def revision(path):
        return (path.stat().st_ino, path.stat().st_ctime_ns)
    first = [revision(path) for path in unchanged]
    sync()
    assert [revision(path) for path in unchanged] == first
    timestamp = (patch / 'change').stat().st_mtime_ns
    (patch / 'change').write_bytes(b'two')
    os.utime(patch / 'change', ns=(timestamp, timestamp))
    (patch / 'remove').unlink()
    shutil.rmtree(resources / 'default_mount')
    (resources / 'libvdso.so.elf').unlink()
    (destination / 'unrelated').write_text('keep')
    sync()
    assert (staged / 'change').read_bytes() == b'two'
    assert not (staged / 'remove').exists()
    assert not (destination / 'default_mount').exists()
    assert not (destination / 'libvdso.so.elf').exists()
    assert revision(output_archive) == first[0]
    assert (destination / 'unrelated').read_text() == 'keep'
    output_archive.unlink()
    sync()
    assert output_archive.read_bytes() == archive
    shutil.rmtree(patch)
    missing_patch = subprocess.run(['/bin/bash', '-euo', 'pipefail', '-c', script],
                                   env=environment, capture_output=True, text=True)
    assert missing_patch.returncode and 'RootfsPatch.bundle is missing' in missing_patch.stderr

    # Simulator builds validate the same manifest, in a separate product directory.
    simulator_product = root / 'simulator' / destination.name
    simulator_receipt = root / 'derived-sim/alpine-rootfs-inventory.json'
    simulator = dict(environment, PLATFORM_NAME='iphonesimulator',
                     TARGET_BUILD_DIR=str(simulator_product.parent),
                     SCRIPT_OUTPUT_FILE_0=str(simulator_receipt))
    patch.mkdir()
    (patch / 'change').write_bytes(b'simulator')
    (stage / 'manifest.json').unlink()
    missing_manifest = subprocess.run(['/bin/bash', '-euo', 'pipefail', '-c', script],
                                      env=simulator, capture_output=True, text=True)
    assert missing_manifest.returncode and 'Linux runtime manifest is missing' in missing_manifest.stderr
    assert not simulator_receipt.exists()

    (stage / 'manifest.json').write_bytes(current)
    subprocess.run(['/bin/bash', '-euo', 'pipefail', '-c', script], env=simulator, check=True)
    assert (simulator_product / 'linux-runtime-manifest.json').read_bytes() == current
    assert (simulator_product / 'alpine-rootfs.zip').read_bytes() == archive
    assert (simulator_product / 'RootfsPatch.bundle/change').read_bytes() == b'simulator'
    assert simulator_receipt.is_file()
    assert (staged / 'change').read_bytes() == b'two'

    # A device release must stage the five originals from the same verified SDK build.
    environment['CONFIGURATION'] = 'StoreRelease'
    sdk = source / 'build/mobile-linux-sdk'
    (sdk / 'licenses').mkdir(parents=True)
    artifacts = {}
    for name in ('OpenMinis-LICENSE', 'iSH-LICENSE.md', 'iSH-LICENSE.IOS', 'libapps-LICENSE', 'libarchive-COPYING'):
        (sdk / 'licenses' / name).write_bytes(name.encode())
        artifacts['licenses/' + name] = hashlib.sha256(name.encode()).hexdigest()
    (sdk / 'native-support-manifest.json').write_text(json.dumps({
        'source_revision': 'device', 'source_manifest_sha256': 'source', 'slices': ['iphoneos-arm64'],
        'artifacts': artifacts}))
    (stage / 'manifest.json').write_text(json.dumps({
        'sdk_source': {'revision': 'device'}, 'source_manifest_sha256': 'source'}))
    sync()
    for entry in (sdk / 'licenses').iterdir():
        assert (destination / 'MobileLinuxLicenses' / entry.name).read_bytes() == entry.read_bytes()
    (sdk / 'licenses/iSH-LICENSE.IOS').unlink()
    invalid = subprocess.run(['/bin/bash', '-euo', 'pipefail', '-c', script],
                             env=environment, capture_output=True, text=True)
    assert invalid.returncode and 'license inventory' in invalid.stderr

print('Rootfs staging passed for required inputs, incremental synchronization, recovery and simulator builds.')
