/**
 * 量具：一個 Node 行程接 k 條對話（`group-node-host.ts`），每條一個真的 `nexus-composition`；對照是真的 per-thread＋組合模式。
 * 這一支扮演監督行程：起組合行程、給 `hello`（token）、`leaf`（pid）、`bind`，收心跳，照 `supervisor/composition.rs` 的順序。
 * 前台不起，wire 直接打組合行程的 `--socket`。模型是這個行程裡的假端點，不打任何真端點。
 *
 * 參數不自己拼：真的啟動器（`lib/serve.js`）照跑，只把 `supervisorBinary` 換成一支把 argv 存檔的腳本，再從那份 argv 拆出來。
 *
 * 用法見 `group-node-run.sh`。環境變數：OUT、TAG、SCENARIO、ROOT_DIR（home 的上層，要短：socket 路徑最長 108 bytes）、R（次數）。
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { createWireClient, emptyConversation, reduceConversation } from '@nexus/wire';
import type { WireClient } from '@nexus/wire';

import { loginToServe } from '../fixtures.js';
import { servePid, spawnServe, stopServe } from '../spawn-serve.js';
import {
  PROTOCOL_VERSION,
  decodeConversationReport,
  decodeHostReport,
  encodeConversationCommand,
  encodeHostCommand,
  frame,
  takeFrames,
} from '../supervisor-protocol.js';
import type { ConversationReport } from '../supervisor-protocol.js';
import {
  fileText,
  foreignMarkers,
  maxSilence,
  parseScript,
  replyText,
  turnProblems,
  userText,
} from './group-node.js';
import type { Script, TurnResult } from './group-node.js';
import { isRootDelta, kbField, refusalOf, rootEnd, waitServeUrl } from './switch-footprint-3980.js';

export const HARNESS = fileURLToPath(new URL('../..', import.meta.url));
const NATIVE = join(HARNESS, '../../native');
/** 被量的 Node 的 `--max-old-space-size`（MiB）；沒給就是出貨 systemd 單元檔的 2867。 */
export const HEAP_MB = Number(process.env.HEAP_MB ?? '2867');
/** 啟動器一律照出貨值跑，只有被量的 Node 換掉旗標（{@link GroupOptions.heapMb}）：上限太低時死的要是被量的那一個。 */
export const NODE_FLAGS = ['--max-old-space-size=2867'];
const ROOT_DIR = process.env.ROOT_DIR ?? '/tmp/gn';
export const OUT = process.env.OUT ?? '/tmp/gn-out';
mkdirSync(ROOT_DIR, { recursive: true });
mkdirSync(`${OUT}/logs`, { recursive: true });

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
export const now = (): number => performance.now();
const round = (x: number): number => Math.round(x * 10) / 10;

export function log(...parts: unknown[]): void {
  const line = `${new Date().toISOString().slice(11, 23)} ${parts.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
  console.log(line);
  appendFileSync(`${OUT}/driver.log`, `${line}\n`);
}

// ── 假模型 ─────────────────────────────────────────────

export const llm = {
  port: 0,
  requests: 0,
  bad: [] as string[],
  /** 請求 body 裡看到別格標記的次數與內容。 */
  mixed: [] as string[],
  /** 自證用：有值就不管誰問，一律用這一格的字回。 */
  collideAs: undefined as number | undefined,
  firstMs: 200,
  /** `true`：認得產品的摘要請求，回一份固定的摘要。沒開就是上一次的行為（照舊腳本回，見報告）。 */
  answerSummary: false,
  summaries: 0,
  /** `prompt_tokens` 怎麼算：`quarter` 是整份 body 四字元一個（上一次的）；`cjk` 是非 ASCII 一字一個、其餘四字元一個。 */
  tokens: 'quarter' as 'quarter' | 'cjk',
  maxPromptTokens: 0,
};

/** 型錄裡假模型那一列的窗口與輸出上限；第 2 項換成 32K。 */
export const modelRow = { contextWindow: 700_045, maxTokens: 16_384 };

/** 產品的 `SUMMARY_INSTRUCTION` 開頭那一句。 */
const SUMMARY_MARK = 'You are now acting as a compaction engine';
const SUMMARY_TEXT = `## Primary Request and Intent\n${'- 量測用的摘要：整理重點並列出下一步要做的事。\n'.repeat(40)}`;
const promptTokens = (raw: string): number => {
  if (llm.tokens === 'quarter') return Math.ceil(raw.length / 4);
  const wide = raw.match(/\P{ASCII}/gu)?.length ?? 0;
  return wide + Math.ceil((raw.length - wide) / 4);
};

interface ChatMessage {
  readonly role: string;
  readonly content: unknown;
}
const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block: { text?: string }) => block.text ?? '').join('')
      : '';

/** `read_file` 讀回來連行號前綴共 1,024 字。 */
const BLOB = 'abcdefghijklmnopqrstuvwxyz 0123456789 '.repeat(30).slice(0, 1_017);

async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parts: Buffer[] = [];
  for await (const chunk of req) parts.push(chunk as Buffer);
  const raw = Buffer.concat(parts).toString('utf8');
  llm.requests += 1;
  const body = JSON.parse(raw) as {
    model?: string;
    stream?: boolean;
    tools?: unknown[];
    messages: ChatMessage[];
  };
  const base = {
    id: `chatcmpl-${randomUUID()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: body.model,
  };
  const usage = { prompt_tokens: promptTokens(raw), completion_tokens: 200 };
  llm.maxPromptTokens = Math.max(llm.maxPromptTokens, usage.prompt_tokens);
  const total = { ...usage, total_tokens: usage.prompt_tokens + 200 };
  const at = body.messages.findLastIndex(
    (m) => m.role === 'user' && parseScript(textOf(m.content)) !== undefined,
  );
  const script = at === -1 ? undefined : parseScript(textOf(body.messages[at]!.content));
  const summarizing =
    llm.answerSummary && textOf(body.messages.at(-1)?.content).includes(SUMMARY_MARK);
  if (summarizing) llm.summaries += 1;
  if (body.tools === undefined || script === undefined || summarizing) {
    // 標題那一類不帶工具的請求，與摘要。
    const short = summarizing ? SUMMARY_TEXT : '量測標題';
    if (body.stream === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o: unknown): boolean => res.write(`data: ${JSON.stringify(o)}\n\n`);
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: short } }] });
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      send({ ...base, choices: [], usage: total });
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    const message = { role: 'assistant', content: short };
    res.end(
      JSON.stringify({
        ...base,
        object: 'chat.completion',
        choices: [{ index: 0, message, finish_reason: 'stop' }],
        usage: total,
      }),
    );
    return;
  }
  const foreign = foreignMarkers(script.slot, raw);
  if (foreign.length > 0) llm.mixed.push(`格 ${String(script.slot)} 的請求帶 ${foreign.join('')}`);
  const step = body.messages.slice(at + 1).filter((m) => m.role === 'tool').length;
  const path = `/notes-${String(script.turn)}.txt`;
  const call =
    script.mode === 'tools' && step === 0
      ? {
          name: 'write_file',
          args: { file_path: path, content: fileText(script.slot, script.turn) },
        }
      : script.mode === 'tools' && step === 1
        ? { name: 'read_file', args: { file_path: path } }
        : script.mode === 'block' && step === 0
          ? { name: 'gn_block', args: { ms: script.blockMs ?? 20_000 } }
          : undefined;
  const calls =
    script.mode === 'batch' && step === 0
      ? [{ name: 'write_file', args: { file_path: '/blob.txt', content: BLOB } }]
      : script.mode === 'batch' && step === 1
        ? Array.from({ length: script.calls ?? 1 }, () => ({
            name: 'read_file',
            args: { file_path: '/blob.txt' },
          }))
        : call === undefined
          ? []
          : [call];
  await sleep(llm.firstMs);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (o: unknown): boolean => res.write(`data: ${JSON.stringify(o)}\n\n`);
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] });
  if (calls.length > 0) {
    for (const [index, { name, args }] of calls.entries()) {
      const tool = {
        index,
        id: `call_${randomUUID().slice(0, 12)}`,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      };
      send({ ...base, choices: [{ index: 0, delta: { tool_calls: [tool] } }] });
    }
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  } else {
    const reply = replyText(llm.collideAs ?? script.slot, script.turn);
    const size = Math.ceil(reply.length / script.chunks);
    for (let i = 0; i < reply.length; i += size) {
      if (i > 0 && script.gapMs > 0) await sleep(script.gapMs);
      if (res.destroyed) return;
      send({ ...base, choices: [{ index: 0, delta: { content: reply.slice(i, i + size) } }] });
    }
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  }
  send({ ...base, choices: [], usage: total });
  res.end('data: [DONE]\n\n');
}
const llmServer = createHttpServer((req, res) => {
  answer(req, res).catch((error: unknown) => {
    llm.bad.push(String(error).slice(0, 200));
    res.destroy();
  });
});
await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', resolve));
llm.port = (llmServer.address() as { port: number }).port;

// ── 組態 ─────────────────────────────────────────────

const patchText = (extra: string): string => `- id: live-model
  config:
    baseUrl: 'http://127.0.0.1:${String(llm.port)}/v1'
    modelId: 'nvidia/nemotron-3-super-120b-a12b'
    timeoutMs: 180000
    streamIdleTimeoutMs: 90000
    retryPolicy:
      mode: normal
      maxRetries: 6
      retryableCodes: [EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT]
      backoff: { initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 }
    models:
      - id: 'nvidia/nemotron-3-super-120b-a12b'
        contextWindow: ${String(modelRow.contextWindow)}
        maxTokens: ${String(modelRow.maxTokens)}
        input: [text]
        reasoningEfforts: { off: null, default: default }
        tokenizer: { digits: single }
        compat:
          chatTemplateKwargs:
            enable_thinking: { $var: thinking.enabled }
${extra}`;

const capacityRow = (more = ''): string => `- id: thread-capacity
  config:
    maxProcesses: 50
    warmProcesses: 0
    idleEvictAfterMs: 0
${more}`;

/** 這個驅動跑在 tsx 底下；被量的行程拿掉 loader 設定，是純 node。 */
function childEnv(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k === 'NODE_OPTIONS' || k === 'NODE_PATH' || k.startsWith('TSX'))
      continue;
    if (/_proxy$/iu.test(k)) continue;
    out[k] = v;
  }
  return { ...out, NEXUS_AGENT_HOME: home, NVIDIA_API_KEY: 'nvapi-fake-for-measure' };
}

/** 驅動跑的是另外拷貝的一份 node（`group-node-run.sh`），不跟被量的行程共用程式碼頁；被量的用這一份。 */
const NODE = realpathSync(process.env.MEASURED_NODE ?? process.execPath);

export interface Layout {
  readonly dir: string;
  readonly home: string;
  readonly run: string;
  readonly workspace: string;
  readonly patch: string;
}

export function layout(rows = capacityRow()): Layout {
  const dir = mkdtempSync(join(ROOT_DIR, 'r'));
  const home = join(dir, 'h');
  const workspace = join(dir, 'ws');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'README.md'), '# 量測用的工作區\n');
  const patch = join(dir, 'p.yml');
  writeFileSync(patch, patchText(rows));
  return { dir, home, run: join(home, 'run'), workspace, patch };
}

const serveArgs = (at: Layout, port: number): string[] => [
  ...NODE_FLAGS,
  'lib/serve.js',
  '--live',
  '--workspace',
  at.workspace,
  '--patch',
  at.patch,
  '--port',
  String(port),
];

/** 經看守程式起 serve，用被量的那份 node：`spawnServe` 用的是 `process.execPath`，那是驅動自己的拷貝。 */
function spawnMeasured(args: readonly string[], home: string): ReturnType<typeof spawnServe> {
  const own = process.execPath;
  process.execPath = NODE;
  try {
    return spawnServe(args, { cwd: HARNESS, env: childEnv(home) });
  } finally {
    process.execPath = own;
  }
}

type LauncherArgv = Record<'composition' | 'conversation' | 'host', string[]>;

/** 跑一次真的啟動器，拿它會交給監督行程的 argv；它該寫的檔（期望樹、宿主清單、寫根）也由它寫好。 */
async function launcherArgv(at: Layout): Promise<LauncherArgv> {
  const bin = join(at.dir, 'bin');
  mkdirSync(bin);
  const dump = join(bin, 'argv');
  writeFileSync(join(bin, 'sup.sh'), `#!/bin/sh\nprintf '%s\\0' "$@" > '${dump}'\n`, {
    mode: 0o755,
  });
  for (const name of ['nexus-host', 'nexus-composition'])
    symlinkSync(join(NATIVE, name), join(bin, name));
  const patch = join(bin, 'p.yml');
  writeFileSync(
    patch,
    `${readFileSync(at.patch, 'utf8')}- id: process-model\n  config:\n    mode: per-thread\n    composition: true\n    supervisorBinary: ${join(bin, 'sup.sh')}\n`,
  );
  const proc = spawnMeasured(serveArgs({ ...at, patch }, 1), at.home);
  let output = '';
  proc.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  proc.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  await new Promise((resolve) => proc.once('close', resolve));
  if (!existsSync(dump)) throw new Error(`啟動器沒走到監督行程：${output}`);
  const argv = readFileSync(dump, 'utf8').split('\0').slice(0, -1);
  const each = (flag: string): string[] =>
    argv.flatMap((arg, index) => (argv[index - 1] === flag ? [arg] : []));
  const conversation = each('--conversation-arg').map((arg) => (arg === patch ? at.patch : arg));
  return { composition: each('--composition-arg'), conversation, host: each('--host-arg') };
}

// ── 讀記憶體 ─────────────────────────────────────────────

export interface Mem {
  readonly pss: number;
  readonly priv: number;
  readonly rss: number;
}
export const readMem = (pid: number): Mem => {
  const text = readFileSync(`/proc/${String(pid)}/smaps_rollup`, 'utf8');
  return {
    pss: kbField(text, 'Pss'),
    priv: kbField(text, 'Private_Clean') + kbField(text, 'Private_Dirty'),
    rss: kbField(text, 'Rss'),
  };
};
const plus = (a: Mem, b: Mem): Mem => ({
  pss: a.pss + b.pss,
  priv: a.priv + b.priv,
  rss: a.rss + b.rss,
});
const ZERO: Mem = { pss: 0, priv: 0, rss: 0 };

export interface Reading {
  readonly node: Mem;
  readonly compositions: Mem;
  /** spawner：產品每個對話行程一個，這裡一個 Node 行程一個。不在判斷線的範圍，另列。 */
  readonly spawners: Mem;
  readonly nodes: number;
  readonly count: number;
  /** 讀的時刻（`Date.now()`），用來對上 Node 自己的 {@link HeapSample}。 */
  readonly at: number;
}

function childrenOf(parents: ReadonlySet<number>): Map<number, string> {
  const found = new Map<number, string>();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/u.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      if (!parents.has(Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]))) continue;
      found.set(Number(name), readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' '));
    } catch {
      // 掃描中途結束的行程。
    }
  }
  return found;
}

export interface Subject {
  /** 對話所在的 Node 行程。 */
  nodePids(): number[];
  compositionPids(): number[];
}

export function read(subject: Subject): Reading {
  const nodes = subject.nodePids();
  const compositions = subject.compositionPids();
  const spawners = [...childrenOf(new Set(nodes))]
    .filter(([, cmd]) => cmd.includes('nexus-sandbox-spawner'))
    .map(([pid]) => pid);
  const sum = (pids: readonly number[]): Mem => pids.map(readMem).reduce(plus, ZERO);
  return {
    node: sum(nodes),
    compositions: sum(compositions),
    spawners: sum(spawners),
    nodes: nodes.length,
    count: compositions.length,
    at: Date.now(),
  };
}

export const totalPss = (r: Reading): number => r.node.pss + r.compositions.pss;

/** 每 250 ms 讀一次，留總 Pss 最高的那一次。 */
export function peakOf(subject: Subject): () => Reading | undefined {
  let peak: Reading | undefined;
  const sample = (): void => {
    try {
      const reading = read(subject);
      if (peak === undefined || totalPss(reading) > totalPss(peak)) peak = reading;
    } catch {
      // 行程剛走。
    }
  };
  sample();
  const timer = setInterval(sample, 250);
  return () => {
    clearInterval(timer);
    sample();
    return peak;
  };
}

// ── 送一輪 ─────────────────────────────────────────────

export async function runTurn(
  client: WireClient,
  thread: string,
  script: Script,
  limitMs = 300_000,
): Promise<TurnResult> {
  const { slot, turn } = script;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), limitMs);
  const t0 = now();
  let acceptMs = 0;
  let firstMs: number | null = null;
  let maxGapMs = 0;
  let last = t0;
  const done = (outcome: TurnResult['outcome'], reply = '', detail?: string): TurnResult => ({
    slot,
    turn,
    outcome,
    ...(detail !== undefined && { detail: detail.slice(0, 300) }),
    acceptMs: round(acceptMs),
    firstMs: firstMs === null ? null : round(firstMs),
    totalMs: round(now() - t0),
    maxGapMs: round(maxGapMs),
    reply,
  });
  try {
    const events = await client.openEvents(thread, { signal: abort.signal });
    const response = await client.runStart(thread, userText(script));
    acceptMs = now() - t0;
    const code = refusalOf(response);
    if (code !== undefined) return done('refused', '', JSON.stringify(response));
    let state = emptyConversation();
    for await (const event of events) {
      const at = now();
      maxGapMs = Math.max(maxGapMs, at - last);
      last = at;
      if (firstMs === null && isRootDelta(event)) firstMs = at - t0;
      state = reduceConversation(state, event);
      const end = rootEnd(event);
      if (end === undefined) continue;
      const reply = state.entries.filter((e) => e.kind === 'ai').at(-1);
      return done(
        end,
        reply?.kind === 'ai' ? reply.text : '',
        end === 'failed' ? JSON.stringify(event).slice(0, 300) : undefined,
      );
    }
    return done('cut', '', '下行斷了');
  } catch (error) {
    return done(
      'cut',
      '',
      error instanceof Error ? `${error.message} ${String(error.cause ?? '')}` : String(error),
    );
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

// ── 一組 ─────────────────────────────────────────────

interface UndiciLike {
  readonly Agent: new (options: object) => { destroy(): Promise<void> };
  readonly fetch: (input: unknown, init: object) => Promise<Response>;
}
const undici = createRequire(join(HARNESS, '../../packages/nexus-core/package.json'))(
  'undici',
) as UndiciLike;

export interface SlotClosed {
  readonly slot: number;
  readonly why: string;
  readonly settled: boolean;
  readonly ms: number;
  readonly failure?: string;
}

export interface Slot {
  readonly slot: number;
  readonly thread: string;
  readonly serial: number;
  readonly composition: ChildProcess;
  readonly compositionPid: number;
  readonly client: WireClient;
  readonly openMs: number;
  /** 收到葉子（控制通道）任何一框的時間；從 `bind` 起。 */
  readonly heard: number[];
  readonly compositionHeard: number[];
  readonly closed: Promise<SlotClosed>;
  readonly compositionExit: Promise<{ code: number | null; signal: string | null }>;
  endControl(): void;
  release(): Promise<void>;
}

const token = (): string => randomBytes(16).toString('hex');

function until<T>(what: string, ms: number, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`等 ${what} 超過 ${String(ms)} 毫秒`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Node 自己每 250 毫秒送一筆（`group-node-host.ts`）；同步卡住時沒有，所以看得到隔多久。 */
export interface HeapSample {
  readonly at: number;
  readonly heapUsed: number;
  readonly heapTotal: number;
  readonly external: number;
  readonly arrayBuffers: number;
}

/** 產品算會話日誌額度那一刻讀到的數（`defaultLogBudgetBytes`），量具在 Node 裡攔下來的。 */
export interface BudgetSeen {
  readonly at: number;
  readonly heapLimit: number;
  readonly heapUsed: number;
  readonly budgetBytes: number;
}

export class Group implements Subject {
  readonly samples: HeapSample[] = [];
  readonly budgets: BudgetSeen[] = [];
  readonly #compositions = new Set<{ proc: ChildProcess; exit: Promise<unknown> }>();
  readonly at: Layout;
  readonly node: ChildProcess;
  readonly logFile: string;
  readonly slots = new Map<number, Slot>();
  exited: { code: number | null; signal: string | null } | undefined;
  readonly #argv: LauncherArgv;
  readonly #host: ChildProcess;
  readonly #events: Record<string, unknown>[] = [];
  readonly #waiters = new Set<(message: Record<string, unknown>) => void>();
  readonly #token = token();
  /** 起 Node 行程的那一刻。 */
  readonly spawnedAt: number;
  #serial = 0;
  #command = 0;
  #generation = 1;

  private constructor(at: Layout, argv: LauncherArgv, tag: string, heapMb: number) {
    this.at = at;
    this.#argv = argv;
    mkdirSync(at.run, { recursive: true, mode: 0o700 });
    chmodSync(at.run, 0o700);
    this.logFile = `${OUT}/logs/${tag}.log`;
    const fd = openSync(this.logFile, 'a');
    // 宿主：同監督行程的 `start_host`。
    this.#host = spawn(
      join(NATIVE, 'nexus-host'),
      [...this.#argv.host, '--mcp-composition-only', '--socket', join(at.run, 'host.sock')],
      { cwd: HARNESS, env: childEnv(at.home), stdio: ['pipe', 'pipe', fd] },
    );
    this.#host.stdin!.write(frame(encodeHostCommand({ type: 'hello', version: PROTOCOL_VERSION })));
    const tmp = join(at.run, 't1');
    mkdirSync(tmp, { mode: 0o700 });
    const flags = this.#argv.conversation
      .filter((arg) => arg.startsWith('--max-old-space-size'))
      .map(() => `--max-old-space-size=${String(heapMb)}`);
    if (flags.length !== 1) throw new Error('啟動器沒有把 heap 旗標交給對話行程');
    this.spawnedAt = now();
    this.node = spawn(NODE, [...flags, 'lib/measure/group-node-host.js'], {
      cwd: HARNESS,
      env: { ...childEnv(at.home), TMPDIR: tmp },
      stdio: ['ignore', fd, fd, 'ipc'],
    });
    this.node.on('exit', (code, signal) => {
      this.exited = { code, signal };
      this.#emit({ event: 'node-exit' });
    });
    // 行程死掉時，還沒送出去的 IPC 會以 `error` 回來；死活看 `exited`。
    this.node.on('error', () => undefined);
    this.node.on('message', (message) => {
      const got = message as Record<string, unknown>;
      if (got.event === 'sample') this.samples.push(got as unknown as HeapSample);
      else if (got.event === 'budget') this.budgets.push(got as unknown as BudgetSeen);
      else this.#emit(got);
    });
  }

  static async start(tag: string, rows?: string, heapMb = HEAP_MB): Promise<Group> {
    const at = layout(rows);
    const group = new Group(at, await launcherArgv(at), tag, heapMb);
    await Promise.all([
      until('宿主 ready', 20_000, group.#hostReady()),
      until(
        'group node',
        20_000,
        group.wait((m) => m.event === 'up'),
      ),
    ]);
    return group;
  }

  async #hostReady(): Promise<void> {
    let pending: Buffer = Buffer.alloc(0);
    await new Promise<void>((resolve) => {
      this.#host.stdout!.on('data', (chunk: Buffer) => {
        const taken = takeFrames(Buffer.concat([pending, chunk]));
        pending = taken.rest;
        for (const payload of taken.frames) {
          const report = decodeHostReport(payload);
          if (report.type === 'ready') resolve();
          else if (report.type !== 'hello') log('宿主回報', report);
        }
      });
    });
    this.#tellHost({ type: 'synced' });
  }

  #tellHost(command: Parameters<typeof encodeHostCommand>[0]): void {
    this.#host.stdin!.write(frame(encodeHostCommand(command)));
  }

  #emit(message: Record<string, unknown>): void {
    this.#events.push(message);
    for (const waiter of [...this.#waiters]) waiter(message);
  }

  /** 等一則符合的訊息；已經到過的也算。 */
  wait(match: (message: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const found = this.#events.find(match);
    if (found !== undefined) return Promise.resolve(found);
    return new Promise((resolve) => {
      const waiter = (message: Record<string, unknown>): void => {
        if (!match(message)) return;
        this.#waiters.delete(waiter);
        resolve(message);
      };
      this.#waiters.add(waiter);
    });
  }

  async tell(command: Record<string, unknown>, limitMs = 60_000): Promise<unknown> {
    const id = ++this.#command;
    this.node.send({ ...command, id });
    const reply = await until(
      `group node 回 ${String(command.op)}`,
      limitMs,
      this.wait((m) => m.id === id || m.event === 'node-exit'),
    );
    if (reply.event === 'node-exit') throw new Error('group node 結束了');
    if (reply.ok !== true) throw new Error(String(reply.error));
    return reply.result;
  }

  nodePids(): number[] {
    return this.exited === undefined ? [this.node.pid!] : [];
  }
  compositionPids(): number[] {
    return [...this.slots.values()].map((slot) => slot.compositionPid);
  }

  /** 起一格，順序照 `supervisor/composition.rs`：組合行程 `hello` → 葉子 → `leaf`、葉子的 `hello` → `ready` → `bind` → `bound`。 */
  async open(
    slot: number,
    options: { readonly thread?: string; readonly rows?: string; readonly limitMs?: number } = {},
  ): Promise<Slot> {
    const t0 = now();
    const serial = ++this.#serial;
    const thread = options.thread ?? randomUUID();
    const path = (suffix: string): string => join(this.at.run, `c${String(serial)}.${suffix}`);
    const fd = openSync(this.logFile, 'a');
    const hostArgs = ['--host-socket', join(this.at.run, 'host.sock')];
    const composition = spawn(
      join(NATIVE, 'nexus-composition'),
      [
        ...this.#argv.composition,
        '--socket',
        path('sock'),
        '--pair-socket',
        path('p.sock'),
        '--leaf-socket',
        path('l.sock'),
        ...hostArgs,
      ],
      { cwd: HARNESS, env: childEnv(this.at.home), stdio: ['pipe', 'pipe', fd] },
    );
    composition.stdin!.on('error', () => undefined);
    const compositionPid = composition.pid!;
    const compositionExit = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      composition.once('exit', (code, signal) => resolve({ code, signal })),
    );
    const tracked = { proc: composition, exit: compositionExit };
    this.#compositions.add(tracked);
    void compositionExit.then((exit) => {
      this.#compositions.delete(tracked);
      this.slots.delete(slot);
      this.#tellHost({ type: 'revoke', pid: compositionPid });
      log(`格 ${String(slot)} 的組合行程 ${String(compositionPid)} 結束`, exit);
    });
    const compositionToken = token();
    this.#tellHost({
      type: 'grant',
      pid: compositionPid,
      generation: ++this.#generation,
      token: compositionToken,
      role: 'composition',
      thread,
    });
    const heard: number[] = [];
    const compositionHeard: number[] = [];
    const reader = (onReport: (report: ConversationReport) => void) => {
      let pending: Buffer = Buffer.alloc(0);
      return (chunk: Buffer): void => {
        const taken = takeFrames(Buffer.concat([pending, chunk]));
        pending = taken.rest;
        for (const payload of taken.frames) onReport(decodeConversationReport(payload));
      };
    };
    const seen = { composition: new Set<string>(), leaf: new Set<string>() };
    const waiting: { side: 'composition' | 'leaf'; type: string; resolve: () => void }[] = [];
    const mark = (side: 'composition' | 'leaf', type: string): void => {
      seen[side].add(type);
      for (const w of waiting) if (w.side === side && w.type === type) w.resolve();
    };
    const report = (side: 'composition' | 'leaf', type: string, ms = 60_000): Promise<void> =>
      seen[side].has(type)
        ? Promise.resolve()
        : until(
            `格 ${String(slot)} ${side} 的 ${type}`,
            ms,
            Promise.race([
              new Promise<void>((resolve) => waiting.push({ side, type, resolve })),
              compositionExit.then((exit) => {
                throw new Error(`組合行程先結束了：${JSON.stringify(exit)}`);
              }),
            ]),
          );
    let isBound = false;
    composition.stdout!.on(
      'data',
      reader((r) => {
        if (isBound) compositionHeard.push(now());
        mark('composition', r.type);
      }),
    );
    const toComposition = (command: Parameters<typeof encodeConversationCommand>[0]): void =>
      void composition.stdin!.write(frame(encodeConversationCommand(command)));
    toComposition({
      type: 'hello',
      version: PROTOCOL_VERSION,
      token: compositionToken,
      modelRequests: 0,
    });
    await report('composition', 'hello');

    const ctl = path('ctl');
    let channel: Socket | undefined;
    const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
      channel = socket;
      server.close();
      socket.on('error', () => undefined);
      socket.on(
        'data',
        reader((r) => {
          if (isBound) heard.push(now());
          mark('leaf', r.type);
        }),
      );
      // 先告訴組合行程葉子的 pid，才把 `hello` 交給葉子。k 格的 pid 都是同一個 Node。
      toComposition({ type: 'leaf', pid: this.node.pid! });
      socket.write(
        frame(
          encodeConversationCommand({
            type: 'hello',
            version: PROTOCOL_VERSION,
            token: this.#token,
            modelRequests: 0,
          }),
        ),
      );
    });
    await new Promise<void>((resolve) => server.listen(ctl, resolve));
    if (slot === 1 || !this.#granted) {
      // 宿主的身分表一個 pid 只有一筆：同一個 Node 的 k 格只能共用一個 token。
      this.#granted = true;
      this.#tellHost({
        type: 'grant',
        pid: this.node.pid!,
        generation: 1,
        token: this.#token,
        role: 'conversation',
        thread,
      });
    }
    const entry = this.#argv.conversation.findIndex((arg) => arg.endsWith('.js'));
    const argv = this.#argv.conversation.slice(entry + 1);
    if (options.rows !== undefined) {
      const extra = join(this.at.dir, `p${String(serial)}.yml`);
      writeFileSync(extra, options.rows);
      argv.unshift('--patch', extra);
      // 後面的 patch 疊在上面；兩份改的列不重疊，順序不影響結果。
    }
    const opened = this.tell(
      {
        op: 'open',
        slot,
        ctl,
        argv: [...argv, '--socket', path('l.sock'), '--pair-socket', path('p.sock'), ...hostArgs],
      },
      60_000,
    );
    await Promise.all([opened, report('composition', 'ready')]);
    isBound = true;
    heard.push(now());
    compositionHeard.push(now());
    toComposition({ type: 'bind', threadId: thread });
    await report('composition', 'bound', options.limitMs ?? 60_000);
    const agent = new undici.Agent({
      connect: { socketPath: path('sock') },
      headersTimeout: 0,
      bodyTimeout: 0,
    });
    const client = createWireClient({
      baseUrl: 'http://localhost',
      fetch: ((input: unknown, init: object | undefined) =>
        undici.fetch(input, { ...init, dispatcher: agent })) as typeof fetch,
    });
    const eventsFrom = this.#events.length;
    const opening: Slot = {
      slot,
      thread,
      serial,
      composition,
      compositionPid,
      client,
      openMs: round(now() - t0),
      heard,
      compositionHeard,
      closed: this.wait(
        (m) =>
          m.event === 'slot-closed' && m.slot === slot && this.#events.indexOf(m) >= eventsFrom,
      ) as unknown as Promise<SlotClosed>,
      compositionExit,
      endControl: () => void channel?.end(),
      release: async () => {
        await agent.destroy();
        channel?.destroy();
      },
    };
    this.slots.set(slot, opening);
    return opening;
  }
  #granted = false;

  /** 正常關一格：控制通道 EOF → 葉子收完 → 組合行程 EOF，逾時照監督行程的 6 秒 EOF 寬限再 SIGTERM。 */
  async close(slot: number): Promise<SlotClosed & { readonly compositionMs: number }> {
    const at = this.slots.get(slot)!;
    at.endControl();
    const closed = await until(`格 ${String(slot)} 收完`, 30_000, at.closed);
    const t0 = now();
    at.composition.stdin!.end();
    const term = setTimeout(() => at.composition.kill('SIGTERM'), 6_000);
    await until(`格 ${String(slot)} 的組合行程`, 20_000, at.compositionExit);
    clearTimeout(term);
    await at.release();
    return { ...closed, compositionMs: round(now() - t0) };
  }

  /** 每一格的私有工作資料夾與會話日誌，只能有自己的標記。回問題清單與日誌是誰寫的。 */
  audit(threads: ReadonlyMap<number, string>): { problems: string[]; files: number; logs: number } {
    const problems: string[] = [];
    let files = 0;
    let logs = 0;
    const walk = (dir: string): string[] =>
      existsSync(dir)
        ? readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
            e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
          )
        : [];
    const slotOf = new Map([...threads].map(([slot, thread]) => [thread, slot]));
    const owners = new Map<string, string>();
    for (const file of walk(join(this.at.home, 'thread-roots')).filter((f) => f.endsWith('.txt'))) {
      files += 1;
      const markers = [...new Set(readFileSync(file, 'utf8').match(/【格\d{2}】/gu) ?? [])].join(
        '',
      );
      const root = dirname(file);
      if ((owners.get(root) ?? markers) !== markers || markers.length !== 5) {
        problems.push(`${file} 是 ${markers}，同一個資料夾有 ${owners.get(root) ?? '（無）'}`);
      }
      owners.set(root, markers);
    }
    if (new Set(owners.values()).size !== owners.size) problems.push('兩個資料夾是同一格的');
    for (const file of walk(join(this.at.home, 'sessions')).filter((f) => f.endsWith('.jsonl'))) {
      const thread = [...slotOf.keys()].find((id) => file.includes(id));
      if (thread === undefined) continue;
      logs += 1;
      const foreign = foreignMarkers(slotOf.get(thread)!, readFileSync(file, 'utf8'));
      if (foreign.length > 0) problems.push(`${file} 帶 ${foreign.join('')}`);
    }
    return { problems, files, logs };
  }

  /** 誰握著會話的寫租約（`session.lock` 的 flock，`host/src/session_log/writer.rs`）：寫日誌的是組合行程，不是 Node。 */
  logHolders(): { node: number; compositions: number } {
    const holds = (pid: number): number => {
      let count = 0;
      for (const fd of readdirSync(`/proc/${String(pid)}/fd`)) {
        try {
          if (/\/sessions\/.*\/session\.lock$/u.test(readlinkSync(`/proc/${String(pid)}/fd/${fd}`)))
            count += 1;
        } catch {
          // fd 剛關。
        }
      }
      return count;
    };
    return {
      node: holds(this.node.pid!),
      compositions: this.compositionPids().filter((pid) => holds(pid) > 0).length,
    };
  }

  async stop(): Promise<void> {
    if (this.exited === undefined) {
      this.node.kill('SIGKILL');
      await this.wait((m) => m.event === 'node-exit');
    }
    for (const slot of [...this.slots.values()]) {
      slot.composition.kill('SIGKILL');
      await slot.compositionExit;
      await slot.release();
    }
    // 開到一半失敗的那幾格沒有進 `slots`。
    for (const { proc, exit } of [...this.#compositions]) {
      proc.kill('SIGKILL');
      await exit;
    }
    this.#host.kill('SIGKILL');
    rmSync(this.at.dir, { recursive: true, force: true });
  }
}

// ── 對照：真的 per-thread＋組合模式 ─────────────────────────────

export class Baseline implements Subject {
  private constructor(
    readonly at: Layout,
    readonly proc: ChildProcess,
    readonly pid: number,
    readonly client: WireClient,
  ) {}

  static async start(tag: string): Promise<Baseline> {
    const at = layout();
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = probe.address() as { port: number };
        probe.close(() => resolve(free));
      });
    });
    const proc = spawnMeasured(serveArgs(at, port), at.home);
    const pid = servePid(proc);
    const file = createWriteStream(`${OUT}/logs/${tag}.log`);
    const url = await waitServeUrl(
      proc as never,
      'per-thread-composition',
      60_000,
      (chunk) => void file.write(chunk),
    );
    const cookie = await loginToServe({ url, home: at.home });
    const client = createWireClient({
      baseUrl: url,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('cookie', cookie);
        return fetch(input, { ...init, headers });
      },
    });
    return new Baseline(at, proc, await pid, client);
  }

  #children(entry: string): number[] {
    return [...childrenOf(new Set([this.pid]))]
      .filter(([, cmd]) => cmd.includes(entry))
      .map(([pid]) => pid);
  }
  nodePids(): number[] {
    return this.#children('conversation-process');
  }
  compositionPids(): number[] {
    return this.#children('nexus-composition ');
  }

  /** 開一條，下行留著不關：斷了就是前台放手，只開沒送話的那一對馬上被監督行程收掉。 */
  async open(thread: string): Promise<number> {
    const t0 = now();
    await this.client.openEvents(thread, { signal: this.#downlinks.signal });
    return round(now() - t0);
  }
  readonly #downlinks = new AbortController();

  async stop(): Promise<void> {
    this.#downlinks.abort();
    await stopServe(this.proc);
    rmSync(this.at.dir, { recursive: true, force: true });
  }
}

export { capacityRow, maxSilence, turnProblems };
