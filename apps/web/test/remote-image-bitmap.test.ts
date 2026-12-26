import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeImage } from '../../../packages/teams/image-bitmap';
import { shrinkImage } from '../src/remote/imageShrink';

test('small uploads preserve bytes and oversized pictures are rejected before an unbounded fallback decode', async context => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  let closed = 0, decoded = 0;
  Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: async () => {
    decoded++;
    return { width: 1, height: 1, close() { closed++; } };
  } });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, 'createImageBitmap', previous);
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
  });
  const small = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+bK1sAAAAASUVORK5CYII=';
  const bytes = Uint8Array.from(Buffer.from(small, 'base64'));
  const png = new Blob([bytes], { type: 'image/png' });
  assert.deepEqual(await shrinkImage(png), { media_type: png.type, base64: small });
  const dimensions = new DataView(bytes.buffer);
  dimensions.setUint32(16, 12000);
  dimensions.setUint32(20, 8000);
  await assert.rejects(decodeImage(new Blob([bytes], { type: png.type }), 96, 'avatar'), /Image too large/);
  await assert.rejects(decodeImage(new Blob([bytes], { type: 'image/webp' }), 96, 'avatar'), /Invalid photo/);
  await assert.rejects(decodeImage(new Blob([new Uint8Array(100)]), 160, 'avatar'), /Invalid photo/);
  assert.equal(decoded, 1);
  assert.equal(closed, 1);
});

test('JPEGs with ICC segments larger than the metadata window stay readable with bounded reads', async context => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: async () => ({
    width: 1, height: 1, close() {},
  }) });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, 'createImageBitmap', previous);
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
  });
  const reads: number[] = [];
  class Photo extends Blob {
    override slice(start?: number, end?: number) {
      const part = super.slice(start, end);
      reads.push(part.size);
      return part;
    }
  }
  const section = new Uint8Array(2 + 0xffff);
  section.set([0xff, 0xe2, 0xff, 0xff]);
  const blob = new Photo([Uint8Array.of(0xff, 0xd8), section, section, section, section, section,
    Uint8Array.of(0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 17, 0, 0xff, 0xd9)], { type: 'image/jpeg' });
  const { bitmap, resize } = await decodeImage(blob, 160, 'avatar');
  bitmap.close();
  assert.equal(resize, false);
  assert.ok(reads.length > 1 && reads.every(size => size <= 256 * 1024));
});
