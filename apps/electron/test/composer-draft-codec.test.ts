import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftPreview, parseComposerDraft, type ComposerDraftContent } from '../src/shared/composerDraft';
import { contextMentionHref } from '../src/renderer/bridge/composerMentions';
import { MAX_IMAGE_ATTACHMENTS, MAX_IMAGE_BYTES } from '../src/shared/imageInput';

const png = { name: '截图 01.png', media_type: 'image/png', base64: 'iVBORw0KGgo=' } as const;
const skill = contextMentionHref({ kind: 'skill', name: '审查 [A&B]', target: '/My Skills/审查 #1/SKILL.md' });
const plugin = contextMentionHref({ kind: 'plugin', name: '工具', target: 'example@local' });

test('draft content round-trips literal code, full-width text, local paths, skills, plugins and inline images', () => {
  const content: ComposerDraftContent = {
    parts: [
      { kind: 'text', text: '　修复：\n' },
      { kind: 'file', path: 'C:\\My Repo\\src\\文件 A.ts' },
      { kind: 'text', text: ' ' },
      { kind: 'context', href: skill },
      { kind: 'text', text: '\r\n' },
      { kind: 'context', href: plugin },
      { kind: 'text', text: ' <input type="text">' },
    ],
    images: [png],
  };
  const restored = parseComposerDraft(JSON.parse(JSON.stringify(content)));
  assert.deepEqual(restored, content);
  assert.equal(draftPreview(restored), '修复： @文件 A.ts @审查 [A&B] @工具 <input type="text">');
  for (const path of ['src/a.ts', 'src/a.tsx', 'src/..backup/', '/Users/me/临时 文件.txt']) {
    const file = { parts: [{ kind: 'file', path }], images: [] };
    assert.deepEqual(parseComposerDraft(file), file);
  }
});

test('image-only and file-only drafts have compact previews without private paths or broken surrogate pairs', () => {
  assert.equal(draftPreview(parseComposerDraft({ parts: [], images: [png] })), png.name);
  assert.equal(draftPreview({ parts: [{ kind: 'file', path: '/home/name/folder/' }], images: [] }), '@folder');
  const prefix = '字'.repeat(79);
  assert.equal(draftPreview({ parts: [{ kind: 'text', text: prefix + '😊more' }], images: [] }), prefix);
});

test('draft parser rejects markup fields, renderer state, empty and oversized content, including split text', () => {
  const valid = { kind: 'text', text: 'hello' };
  const half = { kind: 'text', text: '文'.repeat(128 * 1024) };
  assert.equal(parseComposerDraft({ parts: [half, half], images: [] }).parts.length, 2);
  for (const parts of [
    [], [null], new Array(1), [{ ...valid, text: '\n　 ' }], [{ ...valid, text: 'bad\0text' }],
    [{ kind: 'html', html: '<img>' }], [{ ...valid, html: '<img>' }], [{ ...valid, href: skill }],
    Array(4097).fill(valid), [half, half, valid],
  ]) assert.throws(() => parseComposerDraft({ parts, images: [] }));
  assert.throws(() => parseComposerDraft({ parts: [valid], images: [], html: '<span>' }));
});

test('only local paths and exact composer mention links can be restored as chips', () => {
  for (const path of ['', '  ', 'a\nb', 'a\0b', 'a'.repeat(4097), '../secret', 'foo\\..\\secret',
    'file:///x', 'https://example.com', 'javascript:alert(1)']) {
    assert.throws(() => parseComposerDraft({ parts: [{ kind: 'file', path }], images: [] }));
  }
  for (const href of [
    'javascript:alert(1)', 'https://example.com', 'lingxi-mention://unknown?name=x&target=y',
    'lingxi-mention://skill?name=x&target=..%2Fsecret', 'lingxi-mention://skill?name=x%00&target=ok',
    skill + '&target=other', skill + '#fragment', plugin + '&onclick=alert(1)',
  ]) assert.throws(() => parseComposerDraft({ parts: [{ kind: 'context', href }], images: [] }));
});

test('image validation rejects stale URLs, spoofed types, invalid padding, excessive counts and excessive bytes', () => {
  for (const image of [
    { ...png, previewUrl: 'blob:stale' }, { ...png, id: 'previous-process' }, { ...png, name: '' },
    { ...png, media_type: 'image/jpeg' }, { ...png, media_type: 'image/svg+xml' },
    { ...png, base64: 'data:image/png;base64,' + png.base64 },
    { ...png, base64: 'iVBORw0KGgp=' }, { ...png, base64: 'iVBORw0KGgo=xxxx' },
  ]) assert.throws(() => parseComposerDraft({ parts: [], images: [image] }));
  assert.throws(() => parseComposerDraft({ parts: [], images: Array(MAX_IMAGE_ATTACHMENTS + 1).fill(png) }));
  // A 20 MiB image and one byte more have the same base64 string length.
  const prefix = 'iVBORw0KGgoA'.padEnd(Math.ceil(MAX_IMAGE_BYTES / 3) * 4 - 4, 'A');
  const image = { ...png, base64: prefix + 'AAA=' };
  assert.equal(parseComposerDraft({ parts: [], images: [image] }).images[0]?.base64, image.base64);
  assert.throws(() => parseComposerDraft({ parts: [], images: [{ ...png, base64: prefix + 'AAAA' }] }));
});
