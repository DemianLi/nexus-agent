/**
 * per-thread 整合測試裡不屬於其他主題檔的：搜尋與 @ 會話候選、覆寫容量、對話行程死掉、落盤關掉時的提示、冷起動與併發量測。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { decodeSseData, WIRE_CHANNELS, WireRejectedError } from '@nexus/wire';
import type { Event, WireClient } from '@nexus/wire';
import { describe, expect, it, onTestFailed } from 'vitest';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

import { foldTurn } from './fixtures.js';
import { FrontForwarder } from './front-forward.js';
import { DOWN_WAIT_MS } from './front-downlinks.js';
import {
  childrenRunning,
  COMPOSITION,
  COMPOSITION_MODES,
  exitRecord,
  percentile,
  replies,
  settled,
  SOURCE_PATHS,
  SUPERVISOR,
  TSX,
  turn,
  usePerThread,
  WARM,
} from './per-thread.fixture.js';
import { SUPERVISOR_AUDIT_FILE } from './process-launcher.js';
import { scriptedPatchText } from './scripted-serve.js';
import {
  decodeConversationReport,
  encodeConversationCommand,
  frame,
  PROTOCOL_VERSION,
  takeFrames,
} from './supervisor-protocol.js';

const { temps, children, start, clientOf, muxClientOf } = usePerThread();

/** 量前台的併發（#2341 驗收）：設成要開幾條串流才跑，量完印數字，不斷言門檻。 */
const MEASURE_STREAMS = Number(process.env.NEXUS_MEASURE_FRONT ?? '0');

/** `/proc/<pid>/stat` 的 utime＋stime，單位是 clock tick（Linux 是 100 Hz）。 */
function cpuTicks(pid: number): number {
  const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return Number(fields[11]) + Number(fields[12]);
}

function socketOf(pid: number): string | undefined {
  const argv = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0');
  const index = argv.indexOf('--socket');
  return index === -1 ? undefined : argv[index + 1];
}

const COLD_START_SAMPLES = 5;

/**
 * 起一個對話行程（不經監督行程），量從 `spawn` 到收到 `ready` 的毫秒數，量完收掉。
 * 跑的是原始碼（`node --import tsx`），模型是腳本、沒有外掛，環境只有 `PATH`、暫存的 home 與 {@link SOURCE_PATHS}。
 */
async function coldStartMs(loop: 'default' | 'native'): Promise<number> {
  const dir = temps.tempDir('nexus-cold-start-');
  const sockets = join(dir, 'sockets');
  await mkdir(sockets, { mode: 0o700 });
  const patch = join(dir, 'script.patch.yml');
  await writeFile(patch, scriptedPatchText([{ content: '回覆。' }]), 'utf8');
  const home = join(dir, 'home');
  const startedAt = performance.now();
  const child = spawn(
    process.execPath,
    [
      '--import',
      TSX,
      fileURLToPath(new URL('./conversation-process.ts', import.meta.url)),
      '--socket',
      join(sockets, 'wire.sock'),
      '--patch',
      patch,
      ...(loop === 'native' ? ['--agent-loop', 'native'] : []),
    ],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        NEXUS_AGENT_HOME: join(home, 'harness-home'),
        ...SOURCE_PATHS,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise<never>((_resolve, reject) =>
    child.once('exit', (code) =>
      reject(new Error(`對話行程先結束了（exit ${String(code)}）：\n${stderr}`)),
    ),
  );
  const ready = new Promise<number>((resolve) => {
    let pending: Buffer = Buffer.alloc(0);
    child.stdout?.on('data', (chunk: Buffer) => {
      const taken = takeFrames(Buffer.concat([pending, chunk]));
      pending = taken.rest;
      for (const payload of taken.frames) {
        if (decodeConversationReport(payload).type === 'ready')
          resolve(performance.now() - startedAt);
      }
    });
  });
  child.stdin?.write(
    frame(
      encodeConversationCommand({
        type: 'hello',
        version: PROTOCOL_VERSION,
        token: '00112233445566778899aabbccddeeff',
        modelRequests: 0,
      }),
    ),
  );
  const elapsed = await Promise.race([
    ready,
    exited,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error(`60 秒內沒有 ready：\n${stderr}`)), 60_000).unref(),
    ),
  ]);
  child.stdin?.end();
  await new Promise((resolve) => child.once('exit', resolve));
  return elapsed;
}

describe.skipIf(SUPERVISOR === undefined || MEASURE_STREAMS === 0)(
  'per-thread：前台併發量測',
  () => {
    it('每輪約 2400 顆、開到指定條數：前台 CPU 與每顆經前台多出來的時間', async () => {
      const running = await start([{ content: 'x'.repeat(2400), tokenDelayMs: 2 }]);
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      const forwarder = new FrontForwarder();
      const abort = new AbortController();
      const threads = Array.from({ length: MEASURE_STREAMS }, (_, i) => `thread-load-${String(i)}`);
      const body = JSON.stringify({ channels: [...WIRE_CHANNELS] });
      const openDirect = (thread: string, socket: string) =>
        forwarder.forward(
          new Request(`http://localhost/threads/${thread}/stream`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            signal: abort.signal,
          }),
          socket,
        );

      /** 一條線上每一顆到的時間。 */
      const follow = async (stream: AsyncIterable<unknown>, times: number[]): Promise<void> => {
        for await (const _frame of stream) times.push(performance.now());
      };
      const lines: {
        viaFront: number[];
        direct: number[];
        control: number[];
        done: Promise<unknown>;
      }[] = [];
      for (const thread of threads) {
        const front = await client.openEvents(thread, { signal: abort.signal });
        // 這條綁到哪個 socket 監督行程沒講出來：每個對話行程都試，綁著的那一個才回 event-stream。
        let bound: { socket: string; body: ReadableStream<Uint8Array> } | undefined;
        for (let attempt = 0; bound === undefined && attempt < 50; attempt += 1) {
          for (const pid of childrenRunning(supervisor, 'conversation-process')) {
            const socket = socketOf(pid);
            if (socket === undefined) continue;
            const response = await openDirect(thread, socket).catch(() => undefined);
            if (
              response?.body != null &&
              response.headers.get('content-type')?.startsWith('text/event-stream') === true
            ) {
              bound = { socket, body: response.body };
              break;
            }
            await response?.body?.cancel();
          }
          if (bound === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(bound).toBeDefined();
        // 對照組：同一個 socket 再直接開一條，兩條直連之間的差是量具本身（這支測試的事件圈、排程）的雜訊。
        const controlBody = (await openDirect(thread, bound!.socket)).body!;
        const line = { viaFront: [], direct: [], control: [] } as Omit<
          (typeof lines)[number],
          'done'
        >;
        lines.push({
          ...line,
          done: Promise.all([
            follow(front, line.viaFront).catch(() => {}),
            follow(decodeSseData(bound!.body), line.direct).catch(() => {}),
            follow(decodeSseData(controlBody), line.control).catch(() => {}),
          ]),
        });
      }
      const [frontPid] = childrenRunning(supervisor, 'front-process');
      const loop = monitorEventLoopDelay({ resolution: 1 });
      loop.enable();
      const ticksBefore = cpuTicks(frontPid!);
      const began = performance.now();
      await Promise.all(threads.map((thread) => client.runStart(thread, '開始')));
      // 停的條件：每條的三條線收到一樣多顆（而且超過 2000）、一秒沒有新的；最多等 120 秒。
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        const last = Math.max(...lines.flatMap(({ viaFront }) => viaFront.slice(-1)));
        const even = lines.every(
          ({ viaFront, direct, control }) =>
            viaFront.length > 2000 &&
            viaFront.length === direct.length &&
            direct.length === control.length,
        );
        if (even && performance.now() - last > 1_000) break;
        if (performance.now() - began > 120_000) break;
      }
      const cpu = (cpuTicks(frontPid!) - ticksBefore) / 100;
      loop.disable();
      const lastFrame = Math.max(...lines.flatMap(({ viaFront }) => viaFront.slice(-1)));
      const wall = (lastFrame - began) / 1_000;
      const diff = (a: number[], b: number[]) => a.slice(0, b.length).map((at, i) => at - b[i]!);
      const hops = lines.flatMap(({ viaFront, direct }) => diff(viaFront, direct));
      const noise = lines.flatMap(({ control, direct }) => diff(control, direct));
      const ms = (values: number[]) =>
        `p50 ${percentile(values, 50).toFixed(3)}、p99 ${percentile(values, 99).toFixed(3)}、最大 ${percentile(values, 100).toFixed(3)} ms`;
      console.log(
        `[C3 併發量測] 條數 ${String(MEASURE_STREAMS)}；` +
          `每條顆數 ${JSON.stringify(lines.map(({ viaFront, direct, control }) => [viaFront.length, direct.length, control.length]))}；` +
          `前台 CPU ${cpu.toFixed(2)} 秒／牆鐘 ${wall.toFixed(2)} 秒＝${((cpu / wall) * 100).toFixed(1)}% 一核；` +
          `經前台多出來的時間 ${ms(hops)}（${String(hops.length)} 顆）；對照（兩條直連之差）${ms(noise)}；` +
          `量測端事件圈延遲 p99 ${(loop.percentile(99) / 1e6).toFixed(1)} ms、最大 ${(loop.max / 1e6).toFixed(1)} ms`,
      );
      abort.abort();
      await Promise.all(lines.map(({ done }) => done));
      forwarder.close();
    }, 600_000);
  },
);

describe.skipIf(SUPERVISOR === undefined)('per-thread：監督行程、前台與對話行程', () => {
  it('搜尋與 @ 會話候選只讀磁碟：照樣找得到剛講完的，落後多久印出來', async () => {
    const ROUNDS = 5;
    // 每條 thread 一個新的對話行程，腳本各自從第一輪吃起：回覆都一樣，命中照 threadId 分。回覆一字 20 毫秒慢慢串，
    // 才看得出串到一半的那一則搜不搜得到。
    const reply = `回覆 replymarker ${'後面還在串'.repeat(10)}`;
    const running = await start(
      [{ content: reply, tokenDelayMs: 20 }],
      `- id: thread-search\n  config:\n    openAt: startup\n`,
    );
    const client = await clientOf(await running.loginUrl(1));
    const until = async <T>(probe: () => Promise<T | undefined>): Promise<number> => {
      const began = performance.now();
      for (;;) {
        if ((await probe()) !== undefined) return performance.now() - began;
        if (performance.now() - began > 15_000) throw new Error('15 秒內沒看到');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    // 串流中的那條日誌一直在寫，前台冷讀它時穩定觀察可能兩次都對不上：ThreadSearch 拋 `persistence-failed`，線上只回
    // `unknown_error`、原因只進 serve 日誌，所以從日誌的 `[搜尋]` 行分辨。single 也會，只是前台要冷讀那個檔，窗口比較長。
    // 這種當作還沒搜到；其餘原因照丟。日誌經 pipe 進來，可能比回應晚到：每次失敗都等到多出一行才判。
    // 上限 1/20 遠高於實測（2 顆 CPU 約 5,400 次裡 2 次），只擋不穩退化成常態。
    const tally = { searches: 0, unstable: 0 };
    const searchLines = (): string[] =>
      running
        .log()
        .split('\n')
        .filter((line) => line.includes('[搜尋]'));
    const hit = (query: string, threadId: string) => async () => {
      tally.searches += 1;
      const seen = searchLines().length;
      const outcome = await client.searchThreads(query);
      if (outcome.kind !== 'ok') {
        const began = performance.now();
        while (searchLines().length === seen && performance.now() - began < 5_000) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const fresh = searchLines().slice(seen);
        if (fresh.length > 0 && fresh.every((line) => line.includes('一直在變'))) {
          tally.unstable += 1;
          return undefined;
        }
        throw new Error(`${outcome.message}\n${searchLines().join('\n')}`);
      }
      return outcome.result.items.find((item) => item.threadId === threadId);
    };
    const candidate = (from: string, threadId: string) => async () => {
      const outcome = await client.sessionReferences(from, '');
      if (outcome.kind !== 'ok') throw new Error(outcome.message);
      if (!outcome.result.available) throw new Error('候選沒開');
      return outcome.result.candidates.find(({ sessionId }) => sessionId === threadId);
    };

    const lags = { userMessage: [] as number[], reply: [] as number[], reference: [] as number[] };
    for (let i = 0; i < ROUNDS; i += 1) {
      const threadId = `thread-lag-${String(i)}`;
      const downlink = new AbortController();
      const events = await client.openEvents(threadId, { signal: downlink.signal });
      await client.runStart(threadId, `問題 asked${String(i)}marker`);
      const [userMessage, reference] = await Promise.all([
        until(hit(`asked${String(i)}marker`, threadId)),
        until(candidate('thread-lag-observer', threadId)),
      ]);
      const began = performance.now();
      const [replyHit, endedAt] = await Promise.all([
        until(hit('replymarker', threadId)),
        foldTurn(events).then((state) => {
          expect(replies(state)).toEqual([reply]);
          return performance.now() - began;
        }),
      ]);
      lags.userMessage.push(userMessage);
      lags.reference.push(reference);
      lags.reply.push(replyHit - endedAt);
      downlink.abort();
    }
    const round = (values: number[]) => values.map((value) => Math.round(value));
    console.log(
      `[C3 落後量測] 送出後搜得到使用者那句 ${JSON.stringify(round(lags.userMessage))} ms；` +
        `回覆在一輪結束之後幾毫秒搜得到（負的是還在串就搜得到）${JSON.stringify(round(lags.reply))} ms；` +
        `送出後別條 thread 的 @ 候選看得到 ${JSON.stringify(round(lags.reference))} ms；` +
        `搜尋 ${String(tally.searches)} 次，對帳不穩 ${String(tally.unstable)} 次`,
    );
    expect(tally.unstable).toBeLessThan(tally.searches / 20);
  }, 180_000);
});

/**
 * 冷起動量測（#2852）：給監督行程的 `--start-timeout-ms` 預設值一個有出處的數字。只印、不設門檻；樣本沒等到 `ready`（行程先結束或 60 秒逾時）就失敗。
 * 每個 loop 依序起 {@link COLD_START_SAMPLES} 個、各用新的暫存目錄，照順序印原始數字。tsx 的轉譯快取在 `/tmp/tsx-<uid>`（子行程沒有 `TMPDIR`），
 * 跨樣本、跨次都保留，所以沒有一個樣本是全冷的；第一個之後還多吃到同一輪的檔案快取。條件跟同檔其他測試一樣：只在有監督行程執行檔的 job 跑。
 */
describe.skipIf(SUPERVISOR === undefined)('per-thread：對話行程冷起動量測（#2852）', () => {
  for (const loop of ['default', 'native'] as const) {
    it(`loop=${loop}：起行程到 ready，依序 ${String(COLD_START_SAMPLES)} 次`, async () => {
      const samples: number[] = [];
      for (let index = 0; index < COLD_START_SAMPLES; index += 1) {
        samples.push(Math.round(await coldStartMs(loop)));
      }
      console.log(
        `[#2852 冷起動] arch=${process.arch} loop=${loop} 起行程到 ready（依序，ms）[${samples.join(',')}]`,
      );
      expect(samples).toHaveLength(COLD_START_SAMPLES);
    }, 300_000);
  }
});

describe.skipIf(SUPERVISOR === undefined)('per-thread：落盤關掉時起動後的提示（#2529）', () => {
  const listLinesWith = (log: string, text: string): number =>
    log.split('\n').filter((line) => line.includes('[清單]') && line.includes(text)).length;

  it.each([{ composition: false }, ...(COMPOSITION === undefined ? [] : [{ composition: true }])])(
    '起動之後改了清單：待重啟、掉列、未稽核覆蓋層各講一次（composition: $composition）',
    async ({ composition }) => {
      const dir = await mkdtemp(join(tmpdir(), 'nexus-per-thread-no-log-'));
      temps.trackTemp(dir);
      const running = await start(
        [{ content: '好' }],
        '- id: session-persistence\n  disabled: true\n',
        undefined,
        [],
        { dir, composition },
      );
      const client = await clientOf(await running.loginUrl(1));
      expect(replies(await turn(client, 'thread-a', '你好'))).toEqual(['好']);

      await appendFile(
        join(dir, 'script.patch.yml'),
        "- id: thread-title\n  config:\n    maxWords: 3\n    maxBytes: 40\n- id: todo\n  config:\n    allowParallelInProgress: '不是布林'\n",
      );
      expect(replies(await turn(client, 'thread-b', '再來'))).toEqual(['好']);

      const counts = (): number[] => [
        listLinesWith(running.log(), '「thread-title」改了，已儲存，待重啟'),
        listLinesWith(running.log(), '這一列沒掛上'),
        running
          .log()
          .split('\n')
          .filter((line) => line.includes('有未稽核的覆蓋層') && line.includes('todo')).length,
      ];
      await expect.poll(counts, { timeout: 30_000 }).toEqual([1, 1, 1]);
    },
    180_000,
  );
});

describe.skipIf(SUPERVISOR === undefined)('per-thread：管理者覆寫容量（#4286）', () => {
  type Events = Awaited<ReturnType<WireClient['openEvents']>>;

  const evictedRecord = (home: string, thread: string): Record<string, unknown> | undefined =>
    exitRecord(home, (record) => record.thread === thread);

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——maxProcesses: 2：第 3 條先逐出閒置的，沒有閒置的就回 thread_at_capacity',
    async (composition) => {
      const running = await start(
        [{ content: '好' }],
        '- id: thread-capacity\n  config:\n    maxProcesses: 2\n',
        undefined,
        [],
        { composition },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      const argv = readFileSync(`/proc/${String(supervisor)}/cmdline`, 'utf8').split('\0');
      expect(argv.slice(argv.indexOf('--capacity'), argv.indexOf('--capacity') + 2)).toEqual([
        '--capacity',
        '2',
      ]);
      expect(running.log()).toContain('容量 2 個對話行程（--capacity 給的，不照記憶體算）');
      expect(running.log()).not.toMatch(/容量 \d+ 個對話行程（記憶體上限/u);

      const aLine = new AbortController();
      const a = await client.openEvents('thread-a', { signal: aLine.signal });
      await client.runStart('thread-a', '你好');
      expect(replies(await foldTurn(a))).toEqual(['好']);
      aLine.abort();
      const bLine = new AbortController();
      const b = await client.openEvents('thread-b', { signal: bLine.signal });
      await client.runStart('thread-b', '你好');
      expect(replies(await foldTurn(b))).toEqual(['好']);
      const before = await settled(supervisor, 'conversation-process', 2);
      expect(before).toHaveLength(2);

      const cLine = new AbortController();
      let c: Events | undefined;
      await expect
        .poll(
          async () => {
            c = await client
              .openEvents('thread-c', { signal: cLine.signal })
              .catch(() => undefined);
            return c !== undefined;
          },
          { timeout: 30_000, interval: 500 },
        )
        .toBe(true);
      await client.runStart('thread-c', '你好');
      expect(replies(await foldTurn(c!))).toEqual(['好']);
      const after = childrenRunning(supervisor, 'conversation-process');
      expect(after).toHaveLength(2);
      expect(before.filter((pid) => !after.includes(pid))).toHaveLength(1);
      await expect
        .poll(() => evictedRecord(running.home, 'thread-a'), { timeout: 15_000 })
        .toMatchObject({ cause: 'evicted' });
      expect(evictedRecord(running.home, 'thread-b')).toBeUndefined();

      const refused: unknown = await client.openEvents('thread-d').then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(refused).toBeInstanceOf(WireRejectedError);
      expect((refused as WireRejectedError).code).toBe('thread_at_capacity');
      expect(await client.runStart('thread-d', '你好')).toMatchObject({
        type: 'error',
        error: 'thread_at_capacity',
      });
      expect(childrenRunning(supervisor, 'conversation-process').toSorted()).toEqual(
        after.toSorted(),
      );
      bLine.abort();
      cLine.abort();
    },
    180_000,
  );
});

describe.skipIf(SUPERVISOR === undefined)(
  'per-thread：對話行程死掉時客戶端收到什麼（#4278）',
  () => {
    it.each(
      COMPOSITION_MODES.flatMap((composition) =>
        [clientOf, muxClientOf].map((connect) => ({ composition, connect, name: connect.name })),
      ),
    )(
      '下行開著時行程被殺（組合模式 $composition、$name）：先收到 process/down 才結束，不寫進會話日誌',
      async ({ composition, connect }) => {
        const running = await start([{ content: '好' }], '', undefined, [], { composition });
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const supervisor = running.pid;
        const client = await connect(await running.loginUrl(1));
        expect(replies(await turn(client, 'thread-a', '你好'))).toEqual(['好']);
        const stream = await client.openEvents('thread-a');
        const events: Event[] = [];
        let endedAt: number | undefined;
        const done = (async () => {
          for await (const event of stream) events.push(event);
          endedAt = Date.now();
        })();

        const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
        const killedAt = Date.now();
        for (const pid of conversations) signalPid(pid, 'SIGKILL');
        await done;

        expect(events.at(-1)).toMatchObject({
          method: 'process/down',
          params: { namespace: [], data: { cause: 'crash' } },
        });
        console.log(`[量測] 從殺行程到下行結束：${String(endedAt! - killedAt)} ms`);
        expect(endedAt! - killedAt).toBeLessThan(DOWN_WAIT_MS);
        const logs = await readdir(join(running.home, 'sessions'), { recursive: true });
        const written = await Promise.all(
          logs
            .filter((name) => name.endsWith('.jsonl'))
            .map((name) => readFile(join(running.home, 'sessions', name), 'utf8')),
        );
        expect(written.join('')).toContain('你好');
        expect(written.join('')).not.toContain('process/down');
      },
      180_000,
    );

    it.each(COMPOSITION_MODES)(
      '清單在 serve 起好之後才寫壞（組合模式 %s）：開線回 thread_process_down 帶 cause，訊息指到的 serve 日誌查得到原因',
      async (composition) => {
        const dir = await mkdtemp(join(tmpdir(), 'nexus-per-thread-broken-'));
        temps.trackTemp(dir);
        const running = await start([{ content: '好' }], '', undefined, [], { dir, composition });
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        const warm = await settled(supervisor, 'conversation-process', WARM);
        expect(warm).toHaveLength(WARM);
        const mark = running.log().length;
        await appendFile(join(dir, 'script.patch.yml'), '- id: [\n');
        for (const pid of warm) signalPid(pid, 'SIGKILL');

        const refused = await client.openEvents('thread-b').then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(WireRejectedError);
        const { code, deathCause, serverMessage } = refused as WireRejectedError;
        expect({ code, deathCause }).toEqual({ code: 'thread_process_down', deathCause: 'crash' });
        expect(serverMessage).toContain('serve 的日誌');
        await expect
          .poll(() => running.log().slice(mark), { timeout: 30_000 })
          .toMatch(/script\.patch\.yml 不是合法的 YAML：YAMLParseError: .+ at line \d+/);
        const audit = await readFile(join(running.home, SUPERVISOR_AUDIT_FILE), 'utf8');
        expect(audit).not.toContain('script.patch.yml');
      },
      180_000,
    );
  },
);
