#!/usr/bin/env python3
"""Stage only changed iOS resources. The inventory stays outside the signed app."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


def fingerprint(path):
    """Track replacements, same-size updates and removals without rereading the archive."""
    if not path.exists() and not path.is_symlink():
        return None
    info = path.lstat()
    children = {}
    if not path.is_symlink() and path.is_dir():
        children = {entry.name: fingerprint(entry) for entry in path.iterdir()}
    return [info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns, children]


def license_directory(source, runtime):
    sdk = source / 'build/mobile-linux-sdk'
    licenses = sdk / 'licenses'
    if licenses.is_symlink() or not licenses.is_dir():
        sys.exit('error: Missing Mobile Linux licenses. Rebuild the device native support.')
    manifest = json.loads((sdk / 'native-support-manifest.json').read_text())
    if (manifest.get('source_revision') != runtime['sdk_source']['revision']
            or manifest.get('source_manifest_sha256') != runtime['source_manifest_sha256']
            or 'iphoneos-arm64' not in manifest.get('slices', [])):
        sys.exit('error: Mobile Linux licenses and device runtime have different sources.')
    required = {'OpenMinis-LICENSE', 'iSH-LICENSE.md', 'iSH-LICENSE.IOS', 'libapps-LICENSE', 'libarchive-COPYING'}
    if {path.name for path in licenses.iterdir()} != required:
        sys.exit('error: Unexpected Mobile Linux license inventory.')
    for name in required:
        path = licenses / name
        if (path.is_symlink() or not path.is_file() or not path.stat().st_size
                or hashlib.sha256(path.read_bytes()).hexdigest() != manifest['artifacts'].get('licenses/' + name)):
            sys.exit(f'error: Mobile Linux license mismatch: {name}')
    return licenses


def stage(receipt):
    source = Path(os.environ['SRCROOT'])
    root = source / 'build/linux-runtime/openminis'
    resources = root / 'resources'
    destination = Path(os.environ['TARGET_BUILD_DIR']) / os.environ['UNLOCALIZED_RESOURCES_FOLDER_PATH']
    files = {
        'alpine-rootfs.zip': resources / 'alpine-rootfs.zip',
        'linux-runtime-manifest.json': root / 'manifest.json',
        'RootfsPatch.bundle': resources / 'RootfsPatch.bundle',
        'default_mount': resources / 'default_mount',
        'libvdso.so.elf': resources / 'libvdso.so.elf',
        'AUTHORIZATION_MANIFEST.json': source / '../../../docs/mobile-linux/authorization/AUTHORIZATION_MANIFEST.json',
    }
    if not files['alpine-rootfs.zip'].is_file():
        sys.exit('error: Alpine rootfs is missing. Run apps/ios/native/scripts/build-linux-runtime.sh first.')
    if not files['linux-runtime-manifest.json'].is_file():
        sys.exit('error: Linux runtime manifest is missing; rebuild the Alpine runtime.')
    # iSH passes the bundle URL to NSBundle before checking for nil, so omitting it crashes on boot.
    if not files['RootfsPatch.bundle'].is_dir():
        sys.exit('error: RootfsPatch.bundle is missing; iSH FsApplyOverlay requires the patch bundle.')

    if os.environ.get('PLATFORM_NAME') == 'iphoneos' and os.environ.get('CONFIGURATION', '').endswith('Release'):
        files['MobileLinuxLicenses'] = license_directory(source, json.loads(files['linux-runtime-manifest.json'].read_text()))

    try:
        previous = json.loads(receipt.read_text())
    except (FileNotFoundError, ValueError):
        previous = {}
    destination.mkdir(parents=True, exist_ok=True)
    current = {}
    for name, src in files.items():
        dst = destination / name
        source_state, output_state = fingerprint(src), fingerprint(dst)
        if previous.get(name) == [source_state, output_state]:
            current[name] = previous[name]
            continue
        directory = name in ('RootfsPatch.bundle', 'default_mount', 'MobileLinuxLicenses')
        if source_state and (src.is_symlink() or not (src.is_dir() if directory else src.is_file())):
            sys.exit(f'error: invalid rootfs resource: {src}')
        if dst.is_symlink() or (dst.is_file() and (not source_state or directory)):
            dst.unlink()
        elif dst.is_dir() and (not source_state or not directory):
            shutil.rmtree(dst)
        if source_state:
            # Restrict --delete to the individual managed trees, never the app bundle.
            args = ['rsync', '-a', '--checksum']
            if directory:
                args += ['--delete', f'{src}/', f'{dst}/']
            else:
                args += [str(src), str(dst)]
            subprocess.run(args, check=True)
        current[name] = [source_state, fingerprint(dst)]
    if current != previous:
        receipt.parent.mkdir(parents=True, exist_ok=True)
        receipt.write_text(json.dumps(current, sort_keys=True) + '\n')


if __name__ == '__main__':
    stage(Path(sys.argv[1]))
