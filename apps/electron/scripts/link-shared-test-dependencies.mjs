import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { resolve } from 'node:path';

// Shared TSX lives outside apps/electron. Use the same React instance for
// direct Node imports and browser fixtures run through Vite.
const modules = resolve('../../packages/node_modules');
mkdirSync(modules, { recursive: true });
for (const name of ['react', 'react-dom', 'qrcode-generator', 'livekit-client']) {
  const source = realpathSync(resolve('node_modules', name));
  const target = resolve(modules, name);
  try {
    symlinkSync(source, target, 'junction');
  } catch (error) {
    if (error.code !== 'EEXIST' || realpathSync(target) !== source) throw error;
  }
}
