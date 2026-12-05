import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/** 檔案內容的 sha256 與位元組數；串流讀，檔案可以很大。 */
export async function digestFile(path: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest('hex') };
}
