/**
 * Electron's `nativeImage` as the {@link ImageCodec} that fits an image into
 * what `image.get` may return. One of the files in this directory that import
 * Electron's runtime values (see `electronBindings.ts`).
 */

import { nativeImage } from 'electron';

import { createImageCodec } from './imageCodec.js';

export const nativeImageCodec = createImageCodec(bytes => nativeImage.createFromBuffer(bytes));
