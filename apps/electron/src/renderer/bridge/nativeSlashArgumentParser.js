/**
 * Slash prompt arguments follow Claude Code 2.1.358 word boundaries, matching
 * command-api's argument_words. Shell punctuation is ordinary user input.
 * Index UTF-16 units so editing never normalizes source strings.
 */
export function parseSlashArguments(input) {
  if (!input.trim()) return [];
  const words = [];
  let word = '';
  let started = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (started) words.push(word);
      word = '';
      started = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let end = i + 1;
      while (end < input.length && input[end] !== ch) {
        end += ch === '"' && input[end] === '\\' ? 2 : 1;
      }
      if (end < input.length) {
        word += input.slice(i + 1, end);
        i = end;
      } else if (!started) {
        // While the user is still typing, an unfinished opening quote
        // consumes the tail. An apostrophe inside a word stays literal.
        words.push(input.slice(i));
        return words;
      } else {
        word += ch;
      }
    } else if (ch === '\\' && input[i + 1] === '\n') {
      i++;
      continue;
    } else if (ch === '\\' && i + 1 < input.length && !/\w/.test(input[i + 1])) {
      word += input[++i];
    } else {
      word += ch;
    }
    started = true;
  }
  if (started) words.push(word);
  return words;
}
