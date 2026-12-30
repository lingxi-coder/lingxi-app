import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const runtimeCenterSource = readFileSync(
  join(import.meta.dirname, '../../src/renderer/components/RuntimeCenter.tsx'),
  'utf8',
);

/** Extracts the full source of `function <name>(...) { ... }` (or `export
 * function`) by brace-counting from the first `{` after the signature, so
 * it survives edits elsewhere in the file rather than pinning line ranges. */
export function functionBody(source: string, name: string): string {
  const signature = source.indexOf(`function ${name}(`);
  assert.ok(signature !== -1, `function ${name} must exist in RuntimeCenter.tsx`);
  const parenOpen = source.indexOf('(', signature);
  assert.ok(parenOpen !== -1, `function ${name} must have a parameter list`);
  // Balance the PARAMETER parens first -- the params destructure objects
  // (`{ bridge }: { bridge: UseBridge }`), whose own `{`/`}` would
  // otherwise be mistaken for the body opening if we just grabbed the
  // first `{` after the signature.
  let parenDepth = 0;
  let parenClose = -1;
  for (let index = parenOpen; index < source.length; index += 1) {
    if (source[index] === '(') parenDepth += 1;
    else if (source[index] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) { parenClose = index; break; }
    }
  }
  assert.ok(parenClose !== -1, `function ${name}'s parameter list never closes`);
  const open = source.indexOf('{', parenClose);
  assert.ok(open !== -1, `function ${name} must have a body`);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  throw new Error(`function ${name}'s body never closes its braces`);
}

/** Every `useEffect(() => { ... }, [deps])` call in a function body, as its
 * own `{ body, deps }` source slice pair, found the same brace-counting way.
 * `deps` is the literal `[...]` dependency-array source (including the
 * brackets) that follows the effect body -- kept as its own field (not just
 * folded into `body`) so a test can assert on what the effect depends on,
 * separately from what it does, which is exactly the distinction the
 * round-2 storm bug turned on: the body called `bridge.refreshTasks()`
 * while the deps array ALSO named the value that call mutated. */
export function effectEntries(source: string): { body: string; deps: string }[] {
  const entries: { body: string; deps: string }[] = [];
  for (let index = source.indexOf('useEffect('); index !== -1; index = source.indexOf('useEffect(', index + 1)) {
    const open = source.indexOf('{', index);
    if (open === -1) continue;
    let depth = 0;
    let bodyEnd = -1;
    for (let cursor = open; cursor < source.length; cursor += 1) {
      if (source[cursor] === '{') depth += 1;
      else if (source[cursor] === '}') {
        depth -= 1;
        if (depth === 0) { bodyEnd = cursor; break; }
      }
    }
    if (bodyEnd === -1) continue;
    const body = source.slice(open, bodyEnd + 1);
    const bracketOpen = source.indexOf('[', bodyEnd);
    if (bracketOpen === -1) continue;
    let bracketDepth = 0;
    let bracketClose = -1;
    for (let cursor = bracketOpen; cursor < source.length; cursor += 1) {
      if (source[cursor] === '[') bracketDepth += 1;
      else if (source[cursor] === ']') {
        bracketDepth -= 1;
        if (bracketDepth === 0) { bracketClose = cursor; break; }
      }
    }
    if (bracketClose === -1) continue;
    entries.push({ body, deps: source.slice(bracketOpen, bracketClose + 1) });
  }
  return entries;
}
