/**
 * 量瀏覽器下行 WebSocket 開／關壓縮的位元組、記憶體、CPU（見 `ws-deflate.ts`）。
 *
 * 先 `pnpm run build:lib`。serve 的暫存資料夾開在 `os.tmpdir()` 底下，要改位置就帶 `TMPDIR`。
 * 用 `node --import tsx` 起：`tsx` 指令會在 `TMPDIR` 開 socket，路徑太長就起不來。
 *
 * ```bash
 * # 一條連線的位元組與各組壓縮參數的比較
 * pnpm --filter @nexus/harness exec node --import tsx src/measure/ws-deflate-cli.ts bytes
 * # 信封逐欄位的組成，與去掉重複編號、增量合併各省多少（壓縮關、開各錄一輪）
 * pnpm --filter @nexus/harness exec node --import tsx src/measure/ws-deflate-cli.ts envelope --token-delay 20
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
  composeEnvelope,
  drainTurn,
  hostCpu,
  openViewer,
  plainWireBytes,
  serveUsage,
  simulateDeflate,
  slimFrames,
  startMeasuredServe,
} from './ws-deflate.js';
import type { Slimming, Viewer } from './ws-deflate.js';
import { MUX_DEFLATE } from '../wire-mux.js';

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
    windows: { type: 'string', default: '16,33,50,100,200' },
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

/** 一輪回覆錄下的下行訊息與上線位元組。 */
async function record(compression: boolean) {
  const serve = await startMeasuredServe({ compression, replyChars, tokenDelayMs });
  const viewer = openViewer(serve, { recordMessages: true });
  try {
    const events = await viewer.client.openEvents(THREAD);
    await viewer.client.runStart(THREAD, '請說明本案的採購程序。');
    await drainTurn(events);
    await sleep(500);
    const raws = viewer.messages.map((message) => message.raw);
    const recorded = { raws, wire: viewer.wireBytes(), negotiated: viewer.extensions() };
    await events.return?.(undefined);
    return recorded;
  } finally {
    viewer.close();
    await serve.close();
  }
}

/** 出貨參數下模擬壓縮後的位元組。保留字典時 `ws` 每顆都壓，所以門檻是 0。 */
const shippingDeflate = (raws: readonly string[]): Promise<number> =>
  simulateDeflate(raws, {
    level: MUX_DEFLATE.zlibDeflateOptions.level,
    windowBits: MUX_DEFLATE.serverMaxWindowBits,
    memLevel: MUX_DEFLATE.zlibDeflateOptions.memLevel,
    skipDeflateAndDictionaryBelowBytes: 0,
  });

async function envelope(): Promise<void> {
  const off = await record(false);
  const on = await record(true);
  const composition = composeEnvelope(off.raws);
  console.log(
    JSON.stringify({
      replyChars,
      tokenDelayMs,
      messages: composition.messages,
      deltas: composition.deltas,
      // 兩組「實收／算出」用來核對算法：不壓要一位元組不差，壓的是模擬值。
      off: { wire: off.wire, computed: plainWireBytes(off.raws) },
      on: { negotiated: on.negotiated, wire: on.wire, simulated: await shippingDeflate(on.raws) },
    }),
  );
  const total = plainWireBytes(off.raws);
  console.log('\n| 欄位 | byte | 占比 | 每顆增量 |\n| --- | ---: | ---: | ---: |');
  for (const [field, size] of Object.entries(composition.fields).sort((a, b) => b[1] - a[1])) {
    const perDelta = field.includes('以外') ? '—' : (size / composition.deltas).toFixed(1);
    console.log(`| ${field} | ${size} | ${((size / total) * 100).toFixed(1)}% | ${perDelta} |`);
  }
  const dedup: Slimming = { dropIdLine: true, dropEventId: true };
  const variants: [string, Slimming][] = [
    ['現況', {}],
    ['去 `id:` 行', { dropIdLine: true }],
    ['去 `event_id`', { dropEventId: true }],
    ['去重複編號（兩者）', dedup],
    ['去重複編號＋`event:` 行', { ...dedup, dropEventLine: true }],
    ...values.windows.split(',').flatMap((text): [string, Slimming][] => [
      [`合併 ${text} ms`, { windowMs: Number(text) }],
      [`合併 ${text} ms＋去重複編號`, { ...dedup, windowMs: Number(text) }],
    ]),
  ];
  const deflated = await shippingDeflate(off.raws);
  console.log(
    '\n| 做法 | 訊息數 | 不壓 byte | 省 | 壓 byte | 省 | 多等 p50／p95／max ms（推算） |\n| --- | ---: | ---: | ---: | ---: | ---: | --- |',
  );
  const saved = (now: number, base: number): string => `${((1 - now / base) * 100).toFixed(1)}%`;
  for (const [name, slimming] of variants) {
    const { raws, addedDelaysMs } = slimFrames(off.raws, slimming);
    const plain = plainWireBytes(raws);
    const compressed = await shippingDeflate(raws);
    const delays = [...addedDelaysMs].sort((a, b) => a - b);
    const delay =
      slimming.windowMs === undefined
        ? '—'
        : [percentile(delays, 0.5), percentile(delays, 0.95), delays.at(-1)].join('／');
    console.log(
      `| ${name} | ${raws.length} | ${plain} | ${saved(plain, total)} | ${compressed} | ${saved(compressed, deflated)} | ${delay} |`,
    );
  }
  const stamps = off.raws.flatMap((raw) => {
    const found = /\\"timestamp\\":(\d+)/u.exec(raw);
    return found === null ? [] : [Number(found[1])];
  });
  const gaps = stamps
    .slice(1)
    .map((at, index) => at - stamps[index]!)
    .sort((a, b) => a - b);
  console.log(`\n事件時間戳間隔 p50 ${percentile(gaps, 0.5)} ms、p95 ${percentile(gaps, 0.95)} ms`);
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
if (mode === 'envelope') {
  for (let round = 0; round < Number(values.repeat); round += 1) await envelope();
  process.exit(0);
}
for (let round = 0; round < Number(values.repeat); round += 1) {
  for (const compression of values.modes.split(',').map((name) => name === 'on')) {
    if (mode === 'load') await load(compression, Number(values.connections));
    else await bytes(compression);
  }
}
process.exit(0);
