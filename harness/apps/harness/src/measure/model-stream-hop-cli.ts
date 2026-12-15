/**
 * 跑一次模型串流多一跳的量測（#4166），量法見 `model-stream-hop.ts`。先建組合行程那一端，socket 放在 `TMPDIR`：
 *
 * ```sh
 * cargo build --offline --release -p nexus-host --example model_stream_hop   # 在 harness/native/sandbox-spawner
 * TMPDIR=<短資料夾> pnpm --filter @nexus/harness exec tsx src/measure/model-stream-hop-cli.ts \
 *   <model_stream_hop 的路徑> <runs> <warmup> <chunks> <interval_us> [<原始輸出檔>]
 * ```
 *
 * stdout 印兩臂的統計與判定（JSON）；給了原始輸出檔就把 Rust 那一端印的每一行原樣寫進去。
 *
 * @module
 */

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseHopArgs, serveLeaf, summarizeHop } from './model-stream-hop.js';

const { peer, peerArgs, rawOut } = parseHopArgs(process.argv.slice(2));

const socketPath = join(tmpdir(), `hop-${String(process.pid)}.sock`);
const server = await serveLeaf(socketPath);
const child = spawn(peer, [socketPath, ...peerArgs], {
  stdio: ['ignore', 'pipe', 'inherit'],
});
let stdout = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (data: string) => {
  stdout += data;
});
const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
server.close();
if (code !== 0) throw new Error(`組合行程那一端結束碼 ${String(code)}`);
if (rawOut !== undefined) writeFileSync(rawOut, stdout);
process.stdout.write(
  `${JSON.stringify({ chunks: Number(peerArgs[2]), intervalUs: Number(peerArgs[3]), ...summarizeHop(stdout.split('\n')) }, null, 2)}\n`,
);
