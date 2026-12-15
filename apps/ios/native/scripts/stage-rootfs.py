#!/usr/bin/env python3
"""Stage only changed device resources. The inventory stays outside the signed app."""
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
        directory = name in ('RootfsPatch.bundle', 'default_mount')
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
