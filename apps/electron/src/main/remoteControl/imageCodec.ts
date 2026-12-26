import type { ImageCodec } from './remoteCommands.js';

/** Keep the original and resized image local to a single synchronous request. */
export function createImageCodec(decode: (bytes: Buffer) => Electron.NativeImage): ImageCodec {
  return {
    decode(bytes) {
      const image = decode(bytes);
      if (image.isEmpty()) return undefined;
      const { width, height } = image.getSize();
      if (width <= 0 || height <= 0) return undefined;
      return {
        width, height,
        resize(targetWidth, targetHeight) {
          const scaled = width === targetWidth && height === targetHeight
            ? image : image.resize({ width: targetWidth, height: targetHeight, quality: 'best' });
          return encode => {
            const out = encode.type === 'png' ? scaled.toPNG() : scaled.toJPEG(encode.quality);
            return out.length > 0 ? out : undefined;
          };
        },
      };
    },
  };
}
