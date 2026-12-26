/** OPFS synchronous access is confined to a worker: flush before acknowledging
 * each transfer window without rewriting/copying earlier downloaded bytes. */
import { FILE_WINDOW_BYTES, hashFile, validateFileOffer, type FileOffer } from '@lingxi/bridge-client/remote';
import { access, completeBytes, completionTag, pruneFileCache, type Access } from './fileCache';

let data: Access | undefined;
let checkpoint: Access | undefined;
let offer: FileOffer | undefined;
let offset = 0;
let durable = 0;
let verified = false;
let directory: FileSystemDirectoryHandle | undefined;
let handle: FileSystemFileHandle | undefined;
function release(): void {
  try { data?.close(); } finally { checkpoint?.close(); data = checkpoint = undefined; }
}
function restart(): void {
  // A crash anywhere after the first flush must be recoverable on the next open.
  checkpoint!.truncate(0); checkpoint!.flush();
  data!.truncate(0); data!.flush();
  durable = offset = 0;
  verified = false;
}
let queue = Promise.resolve();
globalThis.onmessage = event => {
  const message = event.data as { seq: number; t: string; scope?: string; offer?: FileOffer; offset?: number; bytes?: Uint8Array };
  queue = queue.then(async () => {
    try {
      let result: unknown;
      switch (message.t) {
        case 'open': {
          release();
          offer = validateFileOffer(message.offer);
          if (!/^[0-9a-f]{64}$/.test(message.scope ?? '')) throw new Error('invalid file scope');
          const root = await navigator.storage.getDirectory();
          const scope = `rc-files-${message.scope}`;
          await pruneFileCache(root, scope, offer.transfer_id, offer.size).catch(() => undefined);
          directory = await root.getDirectoryHandle(scope, { create: true });
          checkpoint = await access(await directory.getFileHandle(`${offer.transfer_id}.offset`, { create: true }));
          handle = await directory.getFileHandle(offer.transfer_id, { create: true });
          data = await access(handle);
          const length = checkpoint.getSize();
          const bytes = new Uint8Array(8);
          if (length >= 8 && checkpoint.read(bytes, { at: 0 }) !== 8) throw new Error('short checkpoint read');
          offset = length >= 8 ? Number(new DataView(bytes.buffer).getBigUint64(0)) : 0;
          verified = false;
          if (!Number.isSafeInteger(offset) || offset > offer.size || offset > data.getSize() || (length > 0 && length < 8)) {
            restart();
          } else {
            verified = length === completeBytes && offset === offer.size;
            if (!verified && length > 8) { checkpoint.truncate(8); checkpoint.flush(); }
            if (data.getSize() !== offset) data.truncate(offset);
            durable = offset;
          }
          result = offset;
          break;
        }
        case 'checkpoint': {
          const bytes = message.bytes;
          if (!data || !checkpoint || !offer || !bytes?.length || bytes.length > FILE_WINDOW_BYTES || message.offset !== offset || offset + bytes.length > offer.size) throw new Error('invalid file chunk');
          let written = 0;
          while (written < bytes.length) {
            const n = data.write(bytes.subarray(written), { at: offset + written });
            if (!n) throw new Error('short file write');
            written += n;
          }
          offset += bytes.length;
          data.flush();
          const saved = new Uint8Array(8); new DataView(saved.buffer).setBigUint64(0, BigInt(offset));
          if (checkpoint.write(saved, { at: 0 }) !== 8) throw new Error('short checkpoint write');
          checkpoint.flush(); durable = offset; result = durable;
          break;
        }
        case 'finish': {
          if (!data || !offer || durable !== offer.size) throw new Error('incomplete file');
          const file = data;
          const hash = await hashFile({ size: offer.size, read: async (at, length) => {
            const bytes = new Uint8Array(length);
            const count = file.read(bytes, { at });
            return bytes.subarray(0, count);
          } });
          if (hash !== offer.sha256) {
            restart();
            throw new Error('file checksum mismatch');
          }
          const tag = completionTag();
          if (checkpoint!.write(tag, { at: 8 }) !== tag.length) throw new Error('short completion tag write');
          checkpoint!.flush();
          verified = true;
          release();
          result = await handle!.getFile(); // disk-backed Blob, never assembled as an array of chunks.
          break;
        }
        case 'cancel':
          if (directory && offer && data && checkpoint && !verified) {
            data.close(); data = undefined;
            await directory.removeEntry(offer.transfer_id);
            release();
            await directory.removeEntry(`${offer.transfer_id}.offset`);
          } else release();
          break;
        case 'close': release(); break;
        default: throw new Error('invalid file worker operation');
      }
      globalThis.postMessage({ seq: message.seq, result });
    } catch (error) {
      release();
      globalThis.postMessage({ seq: message.seq, error: error instanceof Error ? error.message : String(error) });
    }
  });
};
