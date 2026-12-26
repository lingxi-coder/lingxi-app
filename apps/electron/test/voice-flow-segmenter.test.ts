import { test } from 'node:test';
import assert from 'node:assert/strict';

import { StreamingSpeechSegmenter, sanitizeSpeakableText } from '../src/renderer/audio/flow/segmenter';

test('streaming segmenter emits a natural sentence before completion', () => {
  const segmenter = new StreamingSpeechSegmenter();

  const early = segmenter.append('第一句已经准备好了。第二句还在生成');

  assert.deepEqual(early, ['第一句已经准备好了。']);
  assert.deepEqual(segmenter.finish('第一句已经准备好了。第二句还在生成。'), ['第二句还在生成。']);
});

test('streaming segmenter suppresses fenced code from spoken output', () => {
  const segmenter = new StreamingSpeechSegmenter();

  const early = segmenter.append('先说这个重点。```ts\nconst secret = 1;\n');
  const final = segmenter.finish('先说这个重点。```ts\nconst secret = 1;\n```最后再补一句。');

  assert.deepEqual(early, ['先说这个重点。']);
  assert.deepEqual(final, ['最后再补一句。']);
});

test('sanitizeSpeakableText strips markdown noise while preserving readable text', () => {
  assert.equal(
    sanitizeSpeakableText('# 标题\n这是 [链接](https://example.com) 和 `code`。```ts\nconst x = 1\n```结尾。'),
    '标题 这是 链接 和。结尾。',
  );
});

test('long whitespace runs collapse before trimming spaces around punctuation', () => {
  const spaces = ' '.repeat(16_000);
  assert.deepEqual(new StreamingSpeechSegmenter().finish(spaces + 'X'), ['X']);
  assert.equal(sanitizeSpeakableText('甲' + spaces + '乙\n\t，\u3000！  丙 \r\n: \t 丁'), '甲 乙，！丙:丁');
});

test('incomplete links remain literal even with many opening delimiters', () => {
  const brackets = '['.repeat(16_000) + 'X';
  assert.equal(new StreamingSpeechSegmenter().finish(brackets).join(''), brackets);
  const incomplete = '[a]('.repeat(4096) + 'X';
  assert.equal(sanitizeSpeakableText(incomplete), incomplete);
});

test('only links with a nonempty label and URL lose their URL', () => {
  assert.equal(
    sanitizeSpeakableText('[a]() [](url) [备注][[条目](url)[下一个](url) []([内部](url)) [未完'),
    '[a]() [](url) [备注][条目下一个 [](内部) [未完',
  );
});

for (const markdown of ['**这句话已经说完了。**', '# 这句话已经说完了。', '[这句话已经说完了](https://example.com)。']) {
  test(`streaming Markdown is spoken once: ${markdown}`, () => {
    const segmenter = new StreamingSpeechSegmenter();
    assert.deepEqual(segmenter.append(markdown), ['这句话已经说完了。']);
    assert.deepEqual(segmenter.finish(markdown), []);
  });
}

test('split bold delimiters do not replay the prefix or lose the final suffix', () => {
  const segmenter = new StreamingSpeechSegmenter();
  assert.deepEqual(segmenter.append('*'), []);
  assert.deepEqual(segmenter.append('*这句话已经说完了。*'), ['这句话已经说完了。']);
  assert.deepEqual(segmenter.append('*还有尾句'), []);
  assert.deepEqual(segmenter.finish('**这句话已经说完了。**还有尾句。'), ['还有尾句。']);
});

for (const code of ['`不应该读出来的代码`', '``包含 ` 的代码``']) {
  test(`inline code stays silent and does not replay surrounding speech: ${code}`, () => {
    const segmenter = new StreamingSpeechSegmenter();
    const text = `先说 ${code}，然后再说结论。`;
    const output = [...text].flatMap((character) => segmenter.append(character));
    assert.deepEqual(output, ['先说，然后再说结论。']);
    assert.deepEqual(segmenter.finish(text), []);
  });
}

for (const text of ['a'.repeat(63) + '😀结束。', '😀😀😀😀😀完成。还有下一句。']) {
  test(`segment boundaries preserve Unicode: ${text}`, () => {
    const segmenter = new StreamingSpeechSegmenter();
    const output = [...segmenter.append(text), ...segmenter.finish(text)];
    assert.equal(output.join(''), text);
    for (const segment of output) assert.equal(segment.isWellFormed(), true);
  });
}

for (const chunkSize of [1, 7, 1000]) {
  test(`long Markdown links are spoken once without their URL (chunks ${chunkSize})`, () => {
    const text = '请查看 [官方文档](https://example.com/very-long-documentation-path-for-audio-configuration)。之后继续介绍。';
    const segmenter = new StreamingSpeechSegmenter();
    const output: string[] = [];
    for (let i = 0; i < text.length; i += chunkSize) output.push(...segmenter.append(text.slice(i, i + chunkSize)));
    output.push(...segmenter.finish(text));
    assert.equal(output.join(''), '请查看 官方文档。之后继续介绍。');
  });
}

test('each cut restarts the minimum length and prefers the first strong or last soft boundary', () => {
  const segmenter = new StreamingSpeechSegmenter({
    minimumSegmentLength: 3, softBoundaryThreshold: 6, hardBoundaryThreshold: 10,
  });
  const text = 'ab，cd！？ef，gh：ijklmn';
  assert.deepEqual(segmenter.append(text), ['ab，cd！', '？ef，gh：']);
  assert.deepEqual(segmenter.finish(text), ['ijklmn']);
});

test('hard cuts use the last eligible whitespace, then the full code point limit', () => {
  const segmenter = new StreamingSpeechSegmenter({
    minimumSegmentLength: 3, softBoundaryThreshold: 6, hardBoundaryThreshold: 10,
  });
  const text = 'ab cd\t😀abcdefghi。尾';
  assert.deepEqual(segmenter.append(text), ['ab cd', '😀abcdefghi']);
  assert.deepEqual(segmenter.finish(text), ['。尾']);
});

test('a UTF-16 chunk split at the hard limit never emits half a surrogate pair', () => {
  const segmenter = new StreamingSpeechSegmenter();
  const first = 'a'.repeat(63) + '😀';
  assert.deepEqual(segmenter.append(first.slice(0, -1)), []);
  assert.deepEqual(segmenter.append(first.slice(-1) + '结束。'), [first]);
  assert.deepEqual(segmenter.finish(first + '结束。'), ['结束。']);
});

test('literal brackets and links survive all UTF-16 split positions without replaying the prefix', () => {
  const text = '请看[备注][完整😀说明](https://example.com/docs)。未完';
  for (let index = 0; index <= text.length; index += 1) {
    const segmenter = new StreamingSpeechSegmenter();
    const segments = [...segmenter.append(text.slice(0, index)), ...segmenter.append(text.slice(index))];
    assert.deepEqual(segments, ['请看[备注]完整😀说明。']);
    assert.deepEqual(segmenter.finish(text + '待续。'), ['未完待续。']);
  }
});

test('a long URL streamed one character at a time stays silent through its closing delimiter', () => {
  const segmenter = new StreamingSpeechSegmenter();
  const link = '[这句话已经说完了。](https://example.com/' + 'a/?'.repeat(4096);
  for (const character of link) assert.equal(segmenter.append(character).length, 0);
  assert.deepEqual(segmenter.append(')'), ['这句话已经说完了。']);
  assert.deepEqual(segmenter.finish(link + ')'), []);
});

test('long completed replies and single-batch streams preserve every segment and the final tail', () => {
  const sentence = '这是第😀段文字。';
  const count = 4096;
  const text = sentence.repeat(count) + '尾声';
  const expected = Array<string>(count).fill(sentence);
  const streaming = new StreamingSpeechSegmenter();
  assert.deepEqual(streaming.append(text), expected);
  assert.deepEqual(streaming.finish(text), ['尾声']);
  assert.deepEqual(new StreamingSpeechSegmenter().finish(text), [...expected, '尾声']);
});
