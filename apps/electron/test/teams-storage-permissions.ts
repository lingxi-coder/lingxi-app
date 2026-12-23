import { execFileSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';

export function setDirectoryPublic(path: string, exposed: boolean): void {
  if (process.platform !== 'win32') return chmodSync(path, exposed ? 0o755 : 0o700);
  // Grant Everyone read access to this directory only, without modifying descendants.
  execFileSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'),
    [path, ...(exposed ? ['/grant', '*S-1-1-0:RX'] : ['/remove:g', '*S-1-1-0'])], { windowsHide: true });
}
