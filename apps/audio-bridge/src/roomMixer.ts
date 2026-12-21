import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute } from 'node:path';

export const samples = 960;
export interface RoomMixer {
  mix(people: readonly Int16Array[], bot: Int16Array): Promise<Int16Array[]>;
  close(): void;
}

/** Fixed 20 ms, 48 kHz mono PCM windows. One outstanding frame per room.
 * The executable is configured by the operator, never by a remote client. */
export class NativeRoomMixer implements RoomMixer {
  private readonly process: ChildProcessWithoutNullStreams;
  private current?: { output: Buffer; offset: number; resolve(value: Int16Array[]): void; reject(error: Error): void };
  private ended = false;
  private watchdog?: ReturnType<typeof setTimeout>;
  constructor(executable: string) {
    if (!isAbsolute(executable)) throw new Error('An absolute mixer path is required');
    this.process = spawn(executable, [], { env: {}, stdio: 'pipe' });
    this.process.stderr.resume();
    this.process.once('error', () => this.close());
    this.process.once('exit', () => this.close());
    this.process.stdin.on('error', () => this.close());
    this.process.stdout.on('data', (data: Buffer) => {
      const job = this.current;
      if (!job || job.offset + data.length > job.output.length) {
        this.close();
        return;
      }
      data.copy(job.output, job.offset);
      job.offset += data.length;
      data.fill(0);
      if (job.offset !== job.output.length) return;
      clearTimeout(this.watchdog);
      this.current = undefined;
      const result: Int16Array[] = [];
      for (let i = 0; i < job.output.length; i += samples * 2) {
        const pcm = new Int16Array(samples);
        for (let j = 0; j < samples; j++) pcm[j] = job.output.readInt16LE(i + j * 2);
        result.push(pcm);
      }
      job.output.fill(0);
      job.resolve(result);
    });
  }
  async mix(people: readonly Int16Array[], bot: Int16Array) {
    if (this.ended || this.current || !people.length || people.length > 32) throw new Error('Mixer unavailable');
    const data = Buffer.alloc(1 + (people.length + 1) * samples * 2);
    data[0] = people.length;
    let offset = 1;
    for (const frame of [...people, bot]) {
      if (frame.length !== samples) throw new Error('Invalid frame');
      for (const x of frame) {
        data.writeInt16LE(x, offset);
        offset += 2;
      }
    }
    return new Promise<Int16Array[]>((resolve, reject) => {
      this.current = { output: Buffer.alloc(people.length * samples * 2), offset: 0, resolve, reject };
      this.watchdog = setTimeout(() => this.close(), 2000);
      this.watchdog.unref();
      this.process.stdin.write(data, () => data.fill(0));
    });
  }
  close() {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.watchdog);
    this.current?.output.fill(0);
    this.current?.reject(new Error('Mixer closed'));
    this.current = undefined;
    this.process.kill();
  }
}
