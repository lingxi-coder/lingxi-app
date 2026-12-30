import { createRequire, register, registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Node renderer tests can import components with side-effect stylesheets, but
// only the browser applies CSS. Register before loading the test modules.
register(new URL('./css-test-load-hook.mjs', import.meta.url));

// Match Vite's renderer dependency resolution for shared UI outside the app.
const appRequire = createRequire(import.meta.url);
const packages = new URL('../../../packages/', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(packages) && /^(?:react|react-dom|firebase|qrcode-generator|livekit-client)(?:\/|$)/u.test(specifier)) {
      return { url: pathToFileURL(appRequire.resolve(specifier)).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

// tsx also loads shared components through CommonJS outside the Electron package.
appRequire.extensions['.css'] = (_module, filename) => {
  readFileSync(filename);
};
