/**
 * 量 harness 自己加在 TTFT 與 TPOT 上的時間（算式在 `harness-overhead.ts`）。假端點、client 與量具是同一個行程，
 * 兩邊的時刻是同一個鐘；不打任何真端點。只在 Linux 跑，量出貨組態（`per-thread` 加組合模式），跑的是編好的 `lib/serve.js`。
 *
 * 一次性準備（在 repo 根）：
 *
 * ```
 * pnpm install --frozen-lockfile && pnpm build:lib
 * (cd harness/native/sandbox-spawner && cargo build --release --locked -p nexus-host -p nexus-sandbox-spawner)
 * ```
 *
 * 跑（在 `harness/apps/harness`）：
 *
 * ```
 * pnpm exec tsx --tsconfig ../../../tsconfig.runtime.json src/measure/harness-overhead-driver.ts
 * ```
 *
 * 改過產品程式碼要重跑 `pnpm build:lib` 才量得到。JSON 印到 stdout（`OUT=<檔>` 另存一份），過程印到 stderr。
 *
 * 環境變數（括號內是預設）：
 * - `D`（200）：假端點收到請求後等幾毫秒送第一個字。
 * - `I`（20）：之後每隔幾毫秒送一個字。
 * - `CHARS`（40）：每個回覆幾個字，一個串流塊一個字。
 * - `CONVERSATIONS`（10）：短、長 prompt 各開幾條對話；這也是第一句的樣本數。
 * - `SENTENCES`（5）：每條對話送幾句；後續句子的樣本數是 `CONVERSATIONS × (SENTENCES − 1)`。
 * - `LONG_CHARS`（8000）：長 prompt 的字數。
 * - `GAP_MS`（500）：同一條對話兩句之間等多久。
 * - `WARM_MS`（4000）：開下一條對話之前等多久，讓預熱的對話行程補好。
 * - `NEXUS_SUPERVISOR_BIN`（`harness/native/sandbox-spawner/target/release/nexus-supervisor`）：組合行程與宿主要在它旁邊。
 *
 * 第一句的起算點在開下行之前（新對話的行程在那時起或指派）；之後的句子起算點在送出 `run.start` 之前。
 * 關掉 `thread-title-llm` 與 `turn-label-llm` 兩個旁路請求；上游收到的請求數對不上句數就失敗。
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createWireClient } from '@nexus/wire';
import type { WireClient } from '@nexus/wire';
import { loginToServe } from '../fixtures.js';
import { servePid, spawnServe } from '../spawn-serve.js';
import {
  assertCompositions,
  isRootDelta,
  observeComposition,
  refusalOf,
  rootEnd,
  stopChild,
  waitServeUrl,
} from './switch-footprint-3980.js';
import {
  charTimes,
  markerOf,
  overheadOf,
  requestMismatch,
  sentenceOfRequest,
  summarizeOverhead,
} from './harness-overhead.js';
import type { Delta, PromptSize, Sample, UpstreamTiming } from './harness-overhead.js';

const E = process.env;
function positiveInt(name: string, fallback: number): number {
  const value = Number(E[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${name} 要是正整數：${E[name] ?? ''}`);
  return value;
}
const D = positiveInt('D', 200);
const I = positiveInt('I', 20);
const CHARS = positiveInt('CHARS', 40);
const CONVERSATIONS = positiveInt('CONVERSATIONS', 10);
const SENTENCES = positiveInt('SENTENCES', 5);
const LONG_CHARS = positiveInt('LONG_CHARS', 8000);
const GAP_MS = positiveInt('GAP_MS', 500);
const WARM_MS = positiveInt('WARM_MS', 4000);
const TURN_TIMEOUT_MS = 60_000;

const HARNESS = fileURLToPath(new URL('../..', import.meta.url));
const SUPERVISOR =
  E.NEXUS_SUPERVISOR_BIN ??
  join(HARNESS, '../../native/sandbox-spawner/target/release/nexus-supervisor');
const LONG_FILLER = '這是一段用來撐長度的內文。';
const MODEL = 'nvidia/nemotron-3-super-120b-a12b';
const REPLY = Array.from({ length: CHARS }, (_, k) => String.fromCodePoint(0x4e00 + k)).join('');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const log = (line: string): void => void process.stderr.write(`${line}\n`);

const upstream: { sentence: number | undefined; timing: UpstreamTiming }[] = [];

async function fakeEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parts: Buffer[] = [];
  for await (const chunk of req) parts.push(chunk as Buffer);
  const receivedAt = performance.now();
  const raw = Buffer.concat(parts).toString('utf8');
  const body = JSON.parse(raw) as { stream?: boolean };
  const charAt: number[] = [];
  upstream.push({ sentence: sentenceOfRequest(body), timing: { receivedAt, charAt } });
  if (body.stream !== true) {
    res.writeHead(400).end();
    return;
  }
  const base = {
    id: `chatcmpl-${randomUUID()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: MODEL,
  };
  const send = (o: object): boolean => res.write(`data: ${JSON.stringify({ ...base, ...o })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  send({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] });
  let k = 0;
  for (const char of REPLY) {
    await sleep(k++ === 0 ? D : I);
    charAt.push(performance.now());
    send({ choices: [{ index: 0, delta: { content: char } }] });
  }
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  const prompt = Math.ceil(raw.length / 4);
  send({
    choices: [],
    usage: { prompt_tokens: prompt, completion_tokens: CHARS, total_tokens: prompt + CHARS },
  });
  res.end('data: [DONE]\n\n');
}

/** patch 的 `config` 是整份替換，`live-model` 與 `process-model` 兩列要寫全。 */
function patchText(baseUrl: string): string {
  return `- id: live-model
  config:
    baseUrl: '${baseUrl}'
    modelId: '${MODEL}'
    timeoutMs: 180000
    streamIdleTimeoutMs: 90000
    retryPolicy:
      mode: normal
      maxRetries: 6
      retryableCodes: [EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT]
      backoff: { initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 }
    models:
      - id: '${MODEL}'
        contextWindow: 700045
        maxTokens: 16384
        input: [text]
        reasoningEfforts: { off: null, default: default }
        tokenizer: { digits: single }
        compat:
          chatTemplateKwargs:
            enable_thinking: { $var: thinking.enabled }
- id: thread-title-llm
  disabled: true
- id: turn-label-llm
  disabled: true
- id: process-model
  config:
    mode: per-thread
    composition: true
    supervisorBinary: ${JSON.stringify(SUPERVISOR)}
`;
}

function descendantCommands(root: number): string[] {
  const parent = new Map<number, number>();
  const cmd = new Map<number, string>();
  for (const entry of readdirSync('/proc').filter((e) => /^\d+$/u.test(e))) {
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      parent.set(Number(entry), Number(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[1]));
      cmd.set(Number(entry), readFileSync(`/proc/${entry}/cmdline`, 'utf8').replaceAll('\0', ' '));
    } catch {
      // 掃描中途結束的行程
    }
  }
  return [...parent.keys()]
    .filter((pid) => {
      for (let p: number | undefined = pid; p !== undefined && p > 1; p = parent.get(p))
        if (p === root) return true;
      return false;
    })
    .map((pid) => cmd.get(pid) ?? '');
}

interface Received {
  readonly at: number;
  readonly frame: unknown;
}

/** 下行在背景一直讀，每顆 frame 在讀到的那一刻蓋時刻：等 `run.start` 回應的時間不算進首字。 */
function pump(events: AsyncGenerator<unknown, void, undefined>): () => Promise<Received> {
  const queue: Received[] = [];
  let wake: () => void = () => undefined;
  let ended: Error | undefined;
  void (async () => {
    try {
      for await (const frame of events) {
        queue.push({ at: performance.now(), frame });
        wake();
      }
      ended = new Error('下行結束了');
    } catch (error) {
      ended = error as Error;
    }
    wake();
  })();
  return async () => {
    for (;;) {
      const next = queue.shift();
      if (next !== undefined) return next;
      if (ended !== undefined) throw ended;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
}

async function readReply(next: () => Promise<Received>): Promise<Delta[]> {
  const deltas: Delta[] = [];
  for (;;) {
    const { at, frame } = await next();
    if (isRootDelta(frame)) {
      const text = (frame as { params: { data: { delta: { text?: string } } } }).params.data.delta
        .text;
      if (text !== undefined && text !== '') deltas.push({ at, text });
    }
    const end = rootEnd(frame);
    if (end === 'failed') throw new Error('這一輪失敗了');
    if (end === 'completed') return deltas;
  }
}

function withTimeout<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 逾時`)), TURN_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

interface Sent {
  readonly prompt: PromptSize;
  readonly position: Sample['position'];
  readonly sentAt: number;
  readonly deltas: readonly Delta[];
}

async function conversation(
  client: WireClient,
  prompt: PromptSize,
  sent: Sent[],
  afterFirst: () => void,
): Promise<void> {
  const thread = randomUUID();
  const abort = new AbortController();
  let next: (() => Promise<Received>) | undefined;
  try {
    for (let i = 0; i < SENTENCES; i++) {
      const filler =
        prompt === 'long' ? LONG_FILLER.repeat(Math.ceil(LONG_CHARS / LONG_FILLER.length)) : '';
      const text = `${markerOf(sent.length)}${filler.slice(0, LONG_CHARS)}請回答。`;
      if (i > 0) await sleep(GAP_MS);
      // 第一句從開下行起算（新對話的行程在那時起或指派），之後的句子從送出 `run.start` 起算。
      const sentAt = performance.now();
      if (next === undefined) {
        next = pump(await client.openEvents(thread, { signal: abort.signal }));
      }
      const reply = readReply(next);
      // `run.start` 失敗時先丟它的錯，讀下行那邊的 rejection 不能沒人接。
      reply.catch(() => undefined);
      const refused = refusalOf(await client.runStart(thread, text));
      if (refused !== undefined) throw new Error(`run.start 被拒：${refused}`);
      const deltas = await withTimeout(reply, `第 ${String(sent.length)} 句`);
      if (deltas.map((d) => d.text).join('') !== REPLY) {
        throw new Error(`第 ${String(sent.length)} 句收到的字跟上游送的不一樣`);
      }
      sent.push({ prompt, position: i === 0 ? 'first' : 'later', sentAt, deltas });
      if (i === 0) afterFirst();
    }
  } finally {
    abort.abort();
  }
}

function git(...args: string[]): string {
  return spawnSync('git', args, { cwd: HARNESS, encoding: 'utf8' }).stdout.trim();
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') throw new Error('只在 Linux 跑');
  for (const file of [SUPERVISOR, join(HARNESS, 'lib/serve.js')]) {
    if (!existsSync(file)) throw new Error(`找不到 ${file}，先照檔頭編`);
  }
  const loadavgStart = readFileSync('/proc/loadavg', 'utf8').trim();
  const dir = mkdtempSync(join(tmpdir(), 'nexus-overhead-'));
  const home = join(dir, 'home');
  const workspace = join(dir, 'workspace');
  const temp = join(dir, 't');
  for (const d of [home, workspace, temp]) mkdirSync(d, { recursive: true, mode: 0o700 });

  const endpoint = createServer((req, res) => {
    fakeEndpoint(req, res).catch((error: unknown) => {
      log(`假端點出錯：${String(error)}`);
      res.destroy();
    });
  });
  await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  const patch = join(dir, 'patch.yml');
  writeFileSync(
    patch,
    patchText(`http://127.0.0.1:${String((endpoint.address() as AddressInfo).port)}/v1`),
  );

  // serve 不帶呼叫端的環境：真的金鑰進不去，工作目錄裡也沒有 `.env`。
  const serve = spawnServe(
    [join(HARNESS, 'lib/serve.js'), '--live', '--workspace', workspace, '--patch', patch].concat([
      '--port',
      '0',
    ]),
    {
      cwd: dir,
      env: {
        PATH: E.PATH ?? '',
        HOME: home,
        TMPDIR: temp,
        NEXUS_AGENT_HOME: home,
        NVIDIA_API_KEY: 'nvapi-fake-for-measure',
      },
    },
  );
  const pid = servePid(serve);
  let serveLog = '';
  const sent: Sent[] = [];
  let observed = false;
  try {
    const url = await waitServeUrl(serve, 'serve', 120_000, (chunk) => {
      serveLog = (serveLog + chunk.toString('utf8')).slice(-4000);
    });
    const cookie = await loginToServe({ url, home });
    const client = createWireClient({
      baseUrl: url,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('cookie', cookie);
        return fetch(input, { ...init, headers });
      },
    });
    const servePidValue = await pid;
    const afterFirst = (): void => {
      if (observed) return;
      observed = true;
      assertCompositions({
        'per-thread-composition': observeComposition(
          'per-thread-composition',
          descendantCommands(servePidValue),
        ),
      });
    };
    for (let c = 0; c < CONVERSATIONS; c++) {
      // 短、長交錯，機器狀況隨時間的漂移兩邊分攤。
      for (const prompt of ['short', 'long'] as const) {
        await sleep(WARM_MS);
        await conversation(client, prompt, sent, afterFirst);
        log(`${prompt} 對話 ${String(c + 1)}/${String(CONVERSATIONS)} 完成`);
      }
    }
  } catch (error) {
    log(`serve 最後的輸出：\n${serveLog}`);
    throw error;
  } finally {
    await stopChild(serve, 15_000);
    endpoint.closeAllConnections();
    endpoint.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const mismatch = requestMismatch(
    sent.length,
    upstream.map((u) => u.sentence),
  );
  if (mismatch !== undefined) throw new Error(mismatch);
  const byId = new Map(upstream.map((u) => [u.sentence, u.timing]));
  const samples: Sample[] = sent.map((s, id) => ({
    prompt: s.prompt,
    position: s.position,
    ...overheadOf({ sentAt: s.sentAt, charAt: charTimes(s.deltas) }, byId.get(id)!),
  }));
  const report = JSON.stringify(
    {
      commit: git('rev-parse', 'HEAD'),
      dirty: git('status', '--porcelain') !== '',
      cpus: availableParallelism(),
      node: process.version,
      loadavg: { start: loadavgStart, end: readFileSync('/proc/loadavg', 'utf8').trim() },
      D,
      I,
      chars: CHARS,
      conversationsPerPrompt: CONVERSATIONS,
      sentencesPerConversation: SENTENCES,
      longChars: LONG_CHARS,
      sentences: sent.length,
      upstreamRequests: upstream.length,
      groups: summarizeOverhead(samples),
    },
    null,
    2,
  );
  if (E.OUT !== undefined) writeFileSync(E.OUT, `${report}\n`);
  process.stdout.write(`${report}\n`);
}

await main();
