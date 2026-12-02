import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMetaProperty, isPropertyAccessExpression, JsxEmit, ModuleKind, ScriptTarget, transpileModule, visitEachChild, visitNode, type SourceFile, type TransformerFactory, type Visitor } from 'typescript';
import { testingLocales } from './teamsTestLocales';

const packageRoot = fileURLToPath(new URL('../../../../packages/teams/', import.meta.url));
const webRequire = createRequire(import.meta.url);
const loaded = new Map<string, Record<string, unknown>>();

function locate(base: string): string | undefined {
  const bare = base.replace(/\.js$/u, '');
  return [`${bare}.ts`, `${bare}.tsx`, `${bare}/index.ts`, `${bare}/index.tsx`].find(existsSync);
}

/**
 * Load a source file of `packages/teams` (a `.tsx` component and the sibling modules it imports)
 * the way the other Teams UI tests do: shared packages have no React install of their own, so their
 * bare imports (`react`, `react/jsx-runtime`) resolve through this Web package, as Vite does.
 * `name` is the module's path under `packages/teams`, with or without an extension; an absolute path loads a
 * module from elsewhere (the Web app's own views), whose imports resolve the same way.
 */
export function loadTeamsModule<T>(name: string): T {
  return load(locate(resolve(packageRoot, name)) ?? resolve(packageRoot, name)) as T;
}

function load(path: string): Record<string, unknown> {
  const known = loaded.get(path);
  if (known) return known;
  // Preserve the source URL used by shared components to locate bundled assets.
  const sourceUrl: TransformerFactory<SourceFile> = context => {
    const visit: Visitor = node => isPropertyAccessExpression(node) && isMetaProperty(node.expression) && node.name.text === 'url'
      ? context.factory.createStringLiteral(pathToFileURL(path).href)
      : visitEachChild(node, visit, context);
    return source => visitNode(source, visit) as SourceFile;
  };
  const compiled = transpileModule(readFileSync(path, 'utf8'), {
    fileName: path,
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2020, jsx: JsxEmit.ReactJSX, esModuleInterop: true },
    transformers: { before: [sourceUrl] },
  });
  const module = { exports: {} as Record<string, unknown> };
  loaded.set(path, module.exports);
  const require = (id: string): unknown => {
    // A style sheet changes how a page looks, not what a test can read from it.
    if (id.endsWith('.css')) return {};
    if (!id.startsWith('.')) return webRequire(id);
    const target = locate(resolve(dirname(path), id));
    if (!target) throw new Error(`Cannot resolve ${id} from ${path}`);
    return load(target);
  };
  new Function('require', 'module', 'exports', compiled.outputText)(require, module, module.exports);
  loaded.set(path, module.exports);
  return module.exports;
}

// Component tests mount isolated modules without running the host application's locale bootstrap.
const { registerTeamsCatalog } = loadTeamsModule<typeof import('../../../../packages/teams/i18n')>('i18n');
for (const locale of Object.keys(testingLocales) as Array<keyof typeof testingLocales>) {
  registerTeamsCatalog(locale, testingLocales[locale]);
}
