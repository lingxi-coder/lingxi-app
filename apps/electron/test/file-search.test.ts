import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises, { realpath } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MAX_FILE_SEARCH_QUERY_LENGTH,
  MAX_WORKSPACE_ENTRIES,
  MAX_WORKSPACE_FILES,
  WorkspaceFileSearch,
} from '../src/main/file-search';

const temporaryDirectories: string[] = [];

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-file-search-'));
  temporaryDirectories.push(root);
  return root;
}

function file(root: string, relative: string): void {
  const parts = relative.split('/');
  parts.pop();
  if (parts.length > 0) mkdirSync(join(root, ...parts), { recursive: true });
  writeFileSync(join(root, relative), relative);
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

test('workspace file search ranks filename prefixes and returns portable relative paths', async () => {
  const root = workspace();
  file(root, 'docs/application-notes.md');
  file(root, 'src/app.ts');
  file(root, 'src/nested/AppShell.tsx');
  file(root, 'src/unrelated.ts');

  const result = await new WorkspaceFileSearch().search(root, 'app');

  assert.deepEqual(result.files, [
    'src/app.ts',
    'src/nested/AppShell.tsx',
    'docs/application-notes.md',
  ]);
  assert.equal(result.truncated, false);
});

test('workspace file search skips dependency/build roots and never follows symlinks', async () => {
  const root = workspace();
  const outside = workspace();
  file(root, 'src/visible.ts');
  file(root, 'node_modules/pkg/visible-dependency.ts');
  file(root, 'target/debug/visible-build.rs');
  file(root, 'feature/mission/build/generated/visible-generated.kt');
  file(root, 'app/.gradle/caches/visible-cache.bin');
  file(outside, 'visible-secret.txt');
  symlinkSync(join(outside, 'visible-secret.txt'), join(root, 'visible-link.txt'));

  const result = await new WorkspaceFileSearch().search(root, 'visible');

  assert.deepEqual(result.files, ['src/visible.ts']);
});

test('long filename queries do not return unrelated cross-path fuzzy matches', async () => {
  const root = workspace();
  file(root, 'sdk/map/src/main/RouteAccumulator.kt');
  file(root, 'feature/mission/src/Plants_constraint.kt');
  file(root, 'sdk/uav/src/SimulatorControlWidget.kt');
  file(root, 'sdk/uav/build/kotlin/compileDebug/cacheable/caches-jvm/source-to-output.tab.keystream');
  file(root, 'lib/map/build/generated/source/RouteAccumulator.kt');

  const result = await new WorkspaceFileSearch().search(root, 'accumulator.kt');

  assert.deepEqual(result.files, ['sdk/map/src/main/RouteAccumulator.kt']);
  assert.equal(result.truncated, false);
});

test('hidden paths only appear when the query explicitly includes a dot', async () => {
  const root = workspace();
  file(root, '.github/workflows/check.yml');
  file(root, 'src/check.ts');
  const search = new WorkspaceFileSearch();

  assert.equal((await search.search(root, '')).files.includes('.github/workflows/check.yml'), false);
  assert.deepEqual((await search.search(root, 'check')).files, ['src/check.ts']);
  assert.deepEqual((await search.search(root, '.github/check')).files, ['.github/workflows/check.yml']);
});

test('workspace file search cache can be invalidated after files change', async () => {
  const root = workspace();
  file(root, 'one.ts');
  const search = new WorkspaceFileSearch();
  assert.deepEqual((await search.search(root, 'two')).files, []);

  file(root, 'two.ts');
  assert.deepEqual((await search.search(root, 'two')).files, []);
  search.invalidate();
  assert.deepEqual((await search.search(root, 'two')).files, ['two.ts']);
});

test('workspace file search rejects unbounded or NUL-bearing queries', async () => {
  const root = workspace();
  const search = new WorkspaceFileSearch();

  await assert.rejects(() => search.search(root, 'x'.repeat(MAX_FILE_SEARCH_QUERY_LENGTH + 1)), /invalid workspace file query/);
  await assert.rejects(() => search.search(root, 'bad\0query'), /invalid workspace file query/);
});

test('folder mentions include empty directories, respect exclusions, and do not follow links', async () => {
  const root = workspace();
  const outside = workspace();
  mkdirSync(join(root, 'Empty Folder'));
  mkdirSync(join(root, 'node_modules', 'hidden'), { recursive: true });
  symlinkSync(outside, join(root, 'outside'));
  file(root, 'src/nested/main.ts');
  const search = new WorkspaceFileSearch();
  assert.deepEqual((await search.search(root, 'Empty Folder')).directories, ['Empty Folder']);
  assert.deepEqual((await search.search(root, '')).directories, ['src', 'Empty Folder', 'src/nested']);
  assert.deepEqual((await search.search(root, 'src/')).files, ['src/nested/main.ts']);
});

test('large cached file and folder queries preserve full-sort prefixes and independent limits', async () => {
  const root = await realpath(workspace());
  const files = Array.from({ length: 50_000 }, (_, index) => `app-${String(49_999 - index).padStart(5, '0')}.ts`);
  const directories = Array.from({ length: 20_000 }, (_, index) => `app-${String(19_999 - index).padStart(5, '0')}`);
  const search = new WorkspaceFileSearch();
  Object.assign(search, { index: { workspace: root, files, directories, truncated: false, expiresAt: Infinity } });
  const sortedFiles = files.slice().sort((left, right) => left.localeCompare(right));
  const sortedDirectories = directories.slice().sort((left, right) => left.localeCompare(right));

  for (const [limit, bounded] of [[1, 1], [17, 17], [50, 50], [100, 50], [0, 50], [NaN, 50]]) {
    const result = await search.search(root, 'APP', limit);
    assert.deepEqual(result.files, sortedFiles.slice(0, bounded));
    assert.deepEqual(result.directories, sortedDirectories.slice(0, bounded));
    assert.equal(result.truncated, true);
  }
  const folderOnly = await search.search(root, 'app/', 3);
  assert.deepEqual(folderOnly.files, []);
  assert.deepEqual(folderOnly.directories, sortedDirectories.slice(0, 3));
  assert.equal(folderOnly.truncated, true);
});

test('query selection preserves observed-index order for equal score and locale keys', async () => {
  const root = await realpath(workspace());
  const files = ['app-Å.ts', 'app-Å.ts'];
  const directories = ['app-Å', 'app-Å'];
  assert.equal(files[0]!.localeCompare(files[1]!), 0);
  const search = new WorkspaceFileSearch();
  const index = { workspace: root, files, directories, truncated: false, expiresAt: Infinity };
  Object.assign(search, { index });

  assert.deepEqual(await search.search(root, 'app', 1), {
    files: files.slice(0, 1), directories: directories.slice(0, 1), truncated: true,
  });
  assert.deepEqual(await search.search(root, 'app', 2), { files, directories, truncated: false });
  index.truncated = true;
  assert.equal((await search.search(root, 'unmatched', 2)).truncated, true);
});

test('cold streaming index preserves entry-budget membership and exact-boundary truncation', async (t) => {
  const root = await realpath(workspace());
  let count = MAX_WORKSPACE_ENTRIES;
  let scanned = 0;
  t.mock.method(fsPromises, 'opendir', async (target: Parameters<typeof fsPromises.opendir>[0]) => {
    assert.equal(target, root);
    return (async function* () {
      for (let index = count - 1; index >= 0; index -= 1) {
        scanned += 1;
        yield {
          name: `entry-${String(index).padStart(6, '0')}.ts`,
          isSymbolicLink: () => index !== 0 && index !== MAX_WORKSPACE_ENTRIES - 1 && index !== MAX_WORKSPACE_ENTRIES,
          isDirectory: () => false,
          isFile: () => true,
        };
      }
    })() as unknown as Awaited<ReturnType<typeof fsPromises.opendir>>;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const search = new WorkspaceFileSearch();
  const expected = ['entry-000000.ts', 'entry-099999.ts'];
  assert.deepEqual(await search.search(root, 'entry'), { files: expected, directories: [], truncated: false });
  assert.equal(scanned, count);
  count += 37;
  scanned = 0;
  search.invalidate();
  assert.deepEqual(await search.search(root, 'entry'), { files: expected, directories: [], truncated: true });
  assert.equal(scanned, count);
});

test('cold streaming index preserves the file cap and canonical root identity', async (t) => {
  const root = await realpath(workspace());
  const aliasRoot = workspace();
  const alias = join(aliasRoot, 'workspace-link');
  symlinkSync(root, alias);
  let scanned = 0;
  t.mock.method(fsPromises, 'opendir', async (target: Parameters<typeof fsPromises.opendir>[0]) => {
    assert.equal(target, root);
    return (async function* () {
      for (let index = MAX_WORKSPACE_FILES; index >= 0; index -= 1) {
        scanned += 1;
        yield {
          name: `entry-${String(index).padStart(6, '0')}.ts`,
          isSymbolicLink: () => false,
          isDirectory: () => false,
          isFile: () => true,
        };
      }
    })() as unknown as Awaited<ReturnType<typeof fsPromises.opendir>>;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const search = new WorkspaceFileSearch();
  assert.equal((await search.search(alias, 'entry-050000')).truncated, true);
  assert.deepEqual((await search.search(root, 'entry-050000')).files, []);
  assert.deepEqual((await search.search(root, 'entry-049999')).files, ['entry-049999.ts']);
  assert.equal(scanned, MAX_WORKSPACE_FILES + 1, 'canonical root shares the completed index');
});
