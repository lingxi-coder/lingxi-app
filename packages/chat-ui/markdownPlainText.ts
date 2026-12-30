/** Drop formatting for sidebar previews or a multiline plain-text copy. */
export function markdownPlainText(markdown: string, multiline = false): string {
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n');
  const out: string[] = [];
  let fence = '';
  let inTable = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    const opening = /^\s*(`{3,}|~{3,})/u.exec(line);
    if (fence) {
      if (opening && opening[1]!.startsWith(fence)) fence = '';
      else out.push(line);
      continue;
    }
    if (opening) { fence = opening[1]!.slice(0, 3); continue; }
    const separator = (row: string | undefined): boolean => row !== undefined && row.includes('|') && row.includes('-') && /^[\s|:-]+$/u.test(row);
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/u.test(line) || separator(line)) { inTable = false; continue; }
    line = line.replace(/^\s*(?:>\s*)+/u, '');
    if (/^\s{0,3}#{1,6}\s/u.test(line)) line = line.replace(/^\s*#{1,6}\s+/u, '').replace(/\s+#+\s*$/u, '');
    else line = line.replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/u, '');
    if (line.includes('|') && (inTable || /^\s*\||\|\s*$/u.test(line) || separator(lines[i + 1]))) {
      inTable = true;
      line = line.replace(/\\\||\|/gu, pipe => pipe === '|' ? ' ' : '|');
    } else inTable = false;
    out.push(line
      .replace(/!\[([^\]]*)\]\(\s*(?:[^\s()]|\([^\s()]*\))+(?:\s+"[^"]*")?\s*\)/gu, '$1')
      .replace(/\[([^\]]+)\]\(\s*(?:[^\s()]|\([^\s()]*\))+(?:\s+"[^"]*")?\s*\)/gu, '$1')
      .replace(/\*\*|__|~~|`/gu, '')
      .replace(/(^|[^\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])/gu, '$1$2')
      .replace(/(^|\W)_(?=[^\s_])([^_]*?[^\s_])_(?!\w)/gu, '$1$2'));
  }
  return multiline ? out.join('\n').trim() : out.join(' ').replace(/\s+/gu, ' ').trim();
}
