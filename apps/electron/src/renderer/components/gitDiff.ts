/** Preserve complete unified hunks, including their file headers, for Git apply. */
export interface ReviewHunk { heading: string; lines: string[]; patch: string; oldStart: number; newStart: number; filePath: string }
export function reviewHunks(patch: string): ReviewHunk[] {
  const lines = patch.split('\n');
  const result: ReviewHunk[] = [];
  let header: string[] = [];
  let current: ReviewHunk | undefined;
  let oldPath = '';
  let newPath = '';
  for (const line of lines) {
    if (line.startsWith('diff --git ')) { header = [line]; current = undefined; oldPath = ''; newPath = ''; }
    else if (!current && line.startsWith('--- ')) { header.push(line); oldPath = reviewFilePath(line.slice(4), 'a/'); }
    else if (!current && line.startsWith('+++ ')) { header.push(line); newPath = reviewFilePath(line.slice(4), 'b/'); }
    else if (line.startsWith('@@ ')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      current = { heading: line, lines: [], patch: [...header, line].join('\n') + '\n', oldStart: Number(match?.[1] ?? 0), newStart: Number(match?.[2] ?? 0), filePath: newPath && newPath !== '/dev/null' ? newPath : oldPath };
      result.push(current);
    } else if (current && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ') || line.startsWith('\\'))) {
      current.lines.push(line); current.patch += line + '\n';
    } else if (!current && line) header.push(line);
  }
  return result;
}
function reviewFilePath(value: string, prefix: string): string {
  const path = value.trim();
  const unquoted = path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}
export interface ReviewLine { old?: number; next?: number; text: string; kind: 'add' | 'remove' | 'context' | 'note' }
export function reviewLines(hunk: ReviewHunk): ReviewLine[] {
  let old = hunk.oldStart; let next = hunk.newStart;
  return hunk.lines.map((line) => line.startsWith('+') ? { next: next++, text: line.slice(1), kind: 'add' } : line.startsWith('-') ? { old: old++, text: line.slice(1), kind: 'remove' } : line.startsWith('\\') ? { text: line, kind: 'note' } : { old: old++, next: next++, text: line.slice(1), kind: 'context' });
}
export function splitReviewLines(lines: ReviewLine[]): [ReviewLine | undefined, ReviewLine | undefined][] {
  const rows: [ReviewLine | undefined, ReviewLine | undefined][] = [];
  for (let i = 0; i < lines.length;) {
    if (lines[i].kind === 'remove' || lines[i].kind === 'add') {
      const removed: ReviewLine[] = []; const added: ReviewLine[] = [];
      while (i < lines.length && lines[i].kind === 'remove') removed.push(lines[i++]);
      while (i < lines.length && lines[i].kind === 'add') added.push(lines[i++]);
      for (let j = 0; j < Math.max(removed.length, added.length); j++) rows.push([removed[j], added[j]]);
    } else { rows.push([lines[i], lines[i]]); i++; }
  }
  return rows;
}

// Header and code line heights in CSS pixels. Index hunks, not DOM nodes, so
// even one very large hunk can be scrolled without materializing its rows.
export const REVIEW_HEADER_HEIGHT = 32;
export const REVIEW_LINE_HEIGHT = 21;
export function reviewLayout(hunks: readonly ReviewHunk[], split: boolean) {
  let height = 0;
  const blocks = hunks.map(hunk => {
    const lines = reviewLines(hunk);
    const rows = split ? splitReviewLines(lines) : lines;
    const top = height;
    height += REVIEW_HEADER_HEIGHT + rows.length * REVIEW_LINE_HEIGHT;
    return { hunk, rows, top, bottom: height };
  });
  return { blocks, height };
}

export function reviewWindow(layout: ReturnType<typeof reviewLayout>, offset: number, viewport: number) {
  const overscan = 12 * REVIEW_LINE_HEIGHT;
  const top = Math.max(0, offset - overscan);
  const bottom = offset + viewport + overscan;
  const { blocks } = layout;
  let first = 0, end = blocks.length;
  while (first < end) {
    const mid = (first + end) >>> 1;
    if (blocks[mid].bottom <= top) first = mid + 1;
    else end = mid;
  }
  const visible = [];
  for (let index = first; index < blocks.length && blocks[index].top < bottom; ++index) {
    const block = blocks[index];
    const start = block.top + REVIEW_HEADER_HEIGHT;
    const from = Math.max(0, Math.floor((top - start) / REVIEW_LINE_HEIGHT));
    const to = Math.min(block.rows.length, Math.max(0, Math.ceil((bottom - start) / REVIEW_LINE_HEIGHT)));
    visible.push({ block, index, from, to, header: top < start });
  }
  return visible;
}

const REVIEW_LANGUAGES: Readonly<Record<string, string>> = {
  bash: 'bash', c: 'c', cc: 'cpp', cjs: 'javascript', cpp: 'cpp', cs: 'csharp', cts: 'typescript', css: 'css', go: 'go', graphql: 'graphql', h: 'c', hpp: 'cpp', htm: 'xml', html: 'xml', java: 'java', js: 'javascript', json: 'json', jsonc: 'json', kt: 'kotlin', kts: 'kotlin', less: 'less', lua: 'lua', md: 'markdown', mjs: 'javascript', mm: 'objectivec', mts: 'typescript', objc: 'objectivec', php: 'php', pl: 'perl', py: 'python', rb: 'ruby', rs: 'rust', sass: 'scss', scala: 'scala', scss: 'scss', sh: 'bash', sql: 'sql', swift: 'swift', ts: 'typescript', tsx: 'typescript', toml: 'ini', vb: 'vbnet', xml: 'xml', yaml: 'yaml', yml: 'yaml', zsh: 'bash',
};
export function reviewLanguage(path: string): string | undefined {
  const name = path.replace(/\\/g, '/').split('/').at(-1)?.replace(/^"|"$/g, '').toLowerCase() ?? '';
  if (name === 'makefile' || name === 'gnumakefile') return 'makefile';
  if (name === 'dockerfile') return 'dockerfile';
  const extension = /\.([^./"]+)"?$/.exec(name)?.[1];
  const language = extension ? REVIEW_LANGUAGES[extension] : undefined;
  return typeof language === 'string' ? language : undefined;
}
