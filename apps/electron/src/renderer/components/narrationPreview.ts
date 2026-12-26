/**
 * Limit parsing to a little beyond the eight visible lines. Keep complete
 * Markdown lines (including table rows) where possible. An unfinished fence
 * stays open so it can never turn into a valid proposal or Mermaid diagram.
 */
export function narrationPreview(source: string): string {
  const limit = 1600;
  const prefix = source.slice(0, limit + 1);
  const breaks = /\r\n?|\n/g;
  let lastBreak = -1;
  for (let lines = 1; lines <= 14; lines++) {
    const next = breaks.exec(prefix);
    if (!next) break;
    if (lines === 14 && next.index <= limit) return source.slice(0, next.index);
    lastBreak = next.index;
  }
  if (source.length <= limit) return source;
  if (lastBreak >= 640) return source.slice(0, lastBreak);
  // One very long line. Do not split a UTF-16 surrogate pair.
  return source.slice(0, /[\uD800-\uDBFF]/.test(source[limit - 1]!) ? limit - 1 : limit);
}
