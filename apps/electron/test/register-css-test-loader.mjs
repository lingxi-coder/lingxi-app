import { createRequire, register } from 'node:module';
import { readFileSync } from 'node:fs';

// Node renderer tests can import components with side-effect stylesheets, but
// only the browser applies CSS. Register before loading the test modules.
register(new URL('./css-test-load-hook.mjs', import.meta.url));

// tsx also loads shared components through CommonJS outside the Electron package.
createRequire(import.meta.url).extensions['.css'] = (_module, filename) => {
  readFileSync(filename);
};
