import { Writable } from 'node:stream';

export function claimStdoutForFrames(): Writable {
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const frames = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      stdoutWrite(chunk, (error) => callback(error ?? null));
    },
  });
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  return frames;
}
