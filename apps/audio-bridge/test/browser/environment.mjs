// Opt in with locally provisioned tools. No package managers, browser
// installers, persistent profiles or external accounts in these tests.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = new URL('../../../../', import.meta.url);
export const chrome = process.env.LINGXI_TEST_CHROME;
const library = process.env.LINGXI_TEST_PLAYWRIGHT;
if (!isAbsolute(library ?? '') || !isAbsolute(chrome ?? ''))
  throw Error('Provide absolute paths for LINGXI_TEST_PLAYWRIGHT and LINGXI_TEST_CHROME');
export const { chromium } = await import(pathToFileURL(library).href);
export const electron = fileURLToPath(new URL('apps/electron/', root));
export const { buildSync } = createRequire(new URL('apps/electron/package.json', root))('esbuild');
export const source = (file) => readFileSync(new URL(file, root), 'utf8');
