/**
 * 控制面走 stdin／stdout 的行程（`conversation-process.ts`、`front-process.ts`）：stdout 只放框。
 *
 * @module
 */

import { Writable } from 'node:stream';

/** 回寫框用的串流；呼叫之後 `process.stdout.write` 改寫到 stderr，別人印的字混不進框裡。 */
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
