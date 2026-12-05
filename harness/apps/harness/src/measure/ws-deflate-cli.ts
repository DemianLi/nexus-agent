/**
 * 量瀏覽器下行 WebSocket 開／關壓縮的位元組、記憶體、CPU（見 `ws-deflate.ts`）。
 *
 * 先 `pnpm run build:lib`。serve 的暫存資料夾開在 `os.tmpdir()` 底下，要改位置就帶 `TMPDIR`。
 * 用 `node --import tsx` 起：`tsx` 指令會在 `TMPDIR` 開 socket，路徑太長就起不來。
 *
 * ```bash
 * # 一條連線的位元組與各組壓縮參數的比較
 * pnpm --filter @nexus/harness exec node --import tsx src/measure/ws-deflate-cli.ts bytes
 * # N 條連線看同一輪回覆：serve 的記憶體、CPU、送完的時間
 * pnpm --filter @nexus/harness exec node --import tsx src/measure/ws-deflate-cli.ts load --connections 1024 --chars 300 --token-delay 60 --repeat 3
 * # 同一個 serve 行程跑 20 輪，看記憶體有沒有逐輪往上爬；`--reconnect` 每輪換一批新連線
 * pnpm --filter @nexus/harness exec node --import tsx src/measure/ws-deflate-cli.ts load --connections 1024 --chars 300 --token-delay 60 --rounds 20 --reconnect
 * ```
 *
 * `load` 的 `--repeat` 每次重起一個 serve；`--rounds` 是同一個 serve 裡接連跑。
 */

import { parseArgs } from 'node:util';
import {
  breakdown,
  drainTurn,
  hostCpu,
  openViewer,
  serveUsage,
  simulateDeflate,
  startMeasuredServe,
} from './ws-deflate.js';
import type { Viewer } from './ws-deflate.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    chars: { type: 'string', default: '1464' },
    'token-delay': { type: 'string', default: '5' },
    connections: { type: 'string', default: '256' },
    repeat: { type: 'string', default: '1' },
    rounds: { type: 'string', default: '1' },
    reconnect: { type: 'boolean', default: false },
    modes: { type: 'string', default: 'off,on' },
  },
});
const replyChars = Number(values.chars);
const tokenDelayMs = Number(values['token-delay']);
const rounds = Number(values.rounds);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const percentile = (sorted: number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
const THREAD = 'measure';

async function bytes(compression: boolean): Promise<void> {
  const serve = await startMeasuredServe({ compression, replyChars, tokenDelayMs });
  const viewer = openViewer(serve, { recordMessages: true });
  try {
    const events = await viewer.client.openEvents(THREAD);
    await viewer.client.runStart(THREAD, '請說明本案的採購程序。');
    await drainTurn(events);
    await sleep(500);
    const raws = viewer.messages.map((message) => message.raw);
    const parts = breakdown(raws);
    const wire = viewer.wireBytes();
    const arrivals = viewer.messages.map((message) => message.at);
    const gaps = arrivals
      .slice(1)
      .map((at, index) => at - arrivals[index]!)
      .sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        compression,
        negotiated: viewer.extensions(),
        replyChars,
        ...parts,
        wireBytes: wire,
        wirePerMessage: Math.round(wire / parts.messages),
        wirePerText: +(wire / parts.textBytes).toFixed(1),
        gapP50Ms: +percentile(gaps, 0.5).toFixed(2),
        gapP99Ms: +percentile(gaps, 0.99).toFixed(2),
      }),
    );
    if (!compression) {
      for (const level of [1, 6]) {
        for (const [windowBits, memLevel] of [
          [15, 8],
          [12, 5],
          [10, 4],
        ] as const) {
          for (const minBytes of [0, 1024]) {
            const total = await simulateDeflate(raws, {
              level,
              windowBits,
              memLevel,
              skipDeflateAndDictionaryBelowBytes: minBytes,
            });
            console.log(
              `模擬 level=${level} windowBits=${windowBits} memLevel=${memLevel} minBytes=${minBytes}：${total} byte，對文字 ${(total / parts.textBytes).toFixed(1)}x`,
            );
          }
        }
      }
    }
    await events.return?.(undefined);
  } finally {
    viewer.close();
    await serve.close();
  }
}

async function assembleThreadBeforeBaseline(viewer: Viewer, thread: string) {
  const events = await viewer.client.openEvents(thread);
  await sleep(2000);
  return events;
}

const mib = (value: number): number => +(value / 1024 / 1024).toFixed(1);

async function load(compression: boolean, connections: number): Promise<void> {
  const serve = await startMeasuredServe({
    compression,
    replyChars,
    tokenDelayMs,
    turns: rounds,
  });
  let viewers: Viewer[] = [];
  let streams: Awaited<ReturnType<typeof assembleThreadBeforeBaseline>>[] = [];
  let thread = THREAD;
  let baseBytes = 0;
  try {
    for (let round = 1; round <= rounds; round += 1) {
      if (viewers.length === 0) {
        thread = values.reconnect ? `${THREAD}-${round}` : THREAD;
        viewers = [openViewer(serve, { recordMessages: false })];
        streams = [await assembleThreadBeforeBaseline(viewers[0]!, thread)];
        if (round === 1) baseBytes = (await serveUsage(serve.child)).memoryBytes;
        while (viewers.length < connections) {
          const batch = Array.from({ length: Math.min(64, connections - viewers.length) }, () =>
            openViewer(serve, { recordMessages: false }),
          );
          viewers.push(...batch);
          streams.push(...(await Promise.all(batch.map((v) => v.client.openEvents(thread)))));
        }
        await sleep(2000);
      }
      const idle = await serveUsage(serve.child);
      const cpuBefore = await hostCpu(serve.child);
      const wireBefore = viewers[0]!.wireBytes();
      const started = performance.now();
      const done = Promise.all(streams.map((events) => drainTurn(events)));
      await viewers[0]!.client.runStart(thread, '請說明本案的採購程序。');
      await done;
      const elapsedMs = performance.now() - started;
      const after = await serveUsage(serve.child);
      const cpuAfter = await hostCpu(serve.child);
      const spent = (key: 'serveMainThread' | 'viewerProcess' | 'viewerMainThread' | 'host') =>
        cpuBefore && cpuAfter ? +(cpuAfter[key] - cpuBefore[key]).toFixed(2) : undefined;
      await sleep(3000);
      const settled = await serveUsage(serve.child);
      const negotiated = viewers[0]!.extensions();
      const wireBytesFirst = viewers[0]!.wireBytes() - wireBefore;
      let closedMiB: number | undefined;
      if (values.reconnect || round === rounds) {
        for (const viewer of viewers) viewer.close();
        viewers = [];
        await sleep(3000);
        closedMiB = mib((await serveUsage(serve.child)).memoryBytes);
      }
      const perConnection = (value: number): number =>
        +((value - baseBytes) / 1024 / connections).toFixed(1);
      console.log(
        JSON.stringify({
          compression,
          negotiated,
          connections,
          reconnect: values.reconnect,
          round,
          baseMiB: mib(baseBytes),
          idleMiB: mib(idle.memoryBytes),
          afterMiB: mib(after.memoryBytes),
          settledMiB: mib(settled.memoryBytes),
          closedMiB,
          idlePerConnectionKiB: perConnection(idle.memoryBytes),
          settledPerConnectionKiB: perConnection(settled.memoryBytes),
          cpuSeconds: +(after.cpuSeconds - idle.cpuSeconds).toFixed(2),
          serveMainThreadCpuSeconds: spent('serveMainThread'),
          viewerCpuSeconds: spent('viewerProcess'),
          viewerMainThreadCpuSeconds: spent('viewerMainThread'),
          hostBusyCpuSeconds: spent('host'),
          elapsedMs: Math.round(elapsedMs),
          wireBytesFirst,
        }),
      );
    }
  } finally {
    for (const viewer of viewers) viewer.close();
    await serve.close();
  }
}

const mode = positionals[0] ?? 'bytes';
for (let round = 0; round < Number(values.repeat); round += 1) {
  for (const compression of values.modes.split(',').map((name) => name === 'on')) {
    if (mode === 'load') await load(compression, Number(values.connections));
    else await bytes(compression);
  }
}
process.exit(0);
