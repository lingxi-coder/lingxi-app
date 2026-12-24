import { closeSync, openSync, readSync } from 'node:fs';
import { basename, dirname, win32 } from 'node:path';

function archiveTar(platform, systemRoot) {
  if (platform !== 'win32') return 'tar';
  // Git Bash may put GNU tar ahead of the Windows libarchive tool. GNU tar
  // treats D: as a remote host and cannot create the required ZIP format.
  if (typeof systemRoot !== 'string' || !/^[a-z]:[\\/]/i.test(systemRoot)) {
    throw new Error('Windows SystemRoot must identify the drive containing System32/tar.exe');
  }
  return win32.join(systemRoot, 'System32', 'tar.exe');
}

export function desktopArchiveCreateCommand(paths, systemRoot = process.env.SystemRoot) {
  const command = archiveTar(paths.platform, systemRoot);
  if (paths.platform !== 'win32') {
    return { command, args: ['-czf', paths.artifactPath, basename(paths.payloadRoot)], cwd: dirname(paths.payloadRoot) };
  }
  const cwd = win32.dirname(paths.payloadRoot);
  const archive = win32.relative(cwd, paths.artifactPath);
  if (!archive || win32.isAbsolute(archive) || archive.includes(':')) {
    throw new Error('Windows archive and payload must be on the same drive');
  }
  return { command, args: ['-a', '-c', '-f', archive.replaceAll('\\', '/'), win32.basename(paths.payloadRoot)], cwd };
}

export function desktopArchiveListCommand(paths, systemRoot = process.env.SystemRoot) {
  const command = archiveTar(paths.platform, systemRoot);
  if (paths.platform !== 'win32') return { command, args: ['-tf', paths.artifactPath] };
  return { command, args: ['-tf', win32.basename(paths.artifactPath)], cwd: win32.dirname(paths.artifactPath) };
}

/** A nonempty Desktop package must actually be a ZIP, not a renamed tar. */
export function assertDesktopZip(path) {
  const fd = openSync(path, 'r');
  try {
    const magic = Buffer.alloc(4);
    if (readSync(fd, magic, 0, 4, 0) !== 4 || magic.toString('hex') !== '504b0304') {
      throw new Error('Windows Desktop artifact is not a ZIP archive');
    }
  } finally {
    closeSync(fd);
  }
}
