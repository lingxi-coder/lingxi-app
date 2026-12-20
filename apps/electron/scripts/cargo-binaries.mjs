import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

// Cargo can succeed while writing to a target-triple subdirectory. Only accept
// the executables reported by this invocation, including Cargo cache hits.
export function buildCargoBinaries(args, { cwd, env = process.env, directory }) {
  const expected = new Set(args.flatMap((arg, i) => arg === '--bin' ? [args[i + 1]] : []));
  const messages = execFileSync('cargo', [...args, '--message-format=json-render-diagnostics'], {
    cwd, env, stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  for (const line of messages.split('\n')) {
    if (!line) continue;
    const { reason, target, executable } = JSON.parse(line);
    if (reason !== 'compiler-artifact' || !executable || !target.kind.includes('bin')) continue;
    const path = join(directory, target.name + (process.platform === 'win32' && executable.endsWith('.exe') ? '.exe' : ''));
    if (!expected.delete(target.name) || !lstatSync(path).isFile() || realpathSync(executable) !== realpathSync(path)) {
      throw new Error(`Unexpected Cargo output for ${target.name}: ${executable}, expected ${path}`);
    }
  }
  if (expected.size) throw new Error(`Missing Cargo output for ${[...expected].join(', ')}`);
}
