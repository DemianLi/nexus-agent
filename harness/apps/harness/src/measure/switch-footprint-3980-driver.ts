/**
 * 只在 Linux 容器裡跑：讀 `/proc`，假模型起在容器內 loopback（`--network=none`），不打任何真端點。
 *
 * `MemAvailable` 是容器看到的 `/proc/meminfo`，也就是整台 Linux VM（主機層）的數字。
 *
 * 環境變數：OUT、TAG、ARMS（預設 `single,per-thread`）、NS（預設 `10,50,100`）、K（預設 5）、R（預設 1）、SETTLE_MS（預設 3000）、
 * WARM_SETTLE_MS（開對話之前等預熱池補好的毫秒，預設 4000）、PAIR_GAP_MS（成對開時兩條之間隔的毫秒，預設 50）、
 * LLM_FIRST_MS（假模型第一塊之前等的毫秒，預設 200）、HARNESS。輸出 `<OUT>/<TAG>.json`（`leafRuns` 與 `rounds` 原始，`summary` 是 `leafStandalone` 加兩臂各一份的 `arms`）。
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createWireClient } from '@nexus/wire';
import type { WireClient } from '@nexus/wire';
import { loginToServe } from '../fixtures.js';
import {
  census,
  isRootDelta,
  kbField,
  parseArms,
  parseNs,
  refusalOf,
  roleOf,
  rootEnd,
  summarizeArm,
  summarizeLeaf,
  thrownCode,
} from './switch-footprint-3980.js';
import type {
  Arm,
  ArmRound,
  LeafStandalone,
  LoadSample,
  LoadThread,
  OpenGroup,
  OpenSample,
  ProcMem,
} from './switch-footprint-3980.js';

const E = process.env;
const OUT = E.OUT ?? '/out';
const TAG = E.TAG ?? 'switch-footprint';
const ARM_LIST = parseArms(E.ARMS ?? 'single,per-thread');
const NS = parseNs(E.NS ?? '10,50,100');
const [K, R, SETTLE_MS, WARM_SETTLE_MS, PAIR_GAP_MS, LLM_FIRST_MS] = parseNs(
  [
    E.K ?? '5',
    E.R ?? '1',
    E.SETTLE_MS ?? '3000',
    E.WARM_SETTLE_MS ?? '4000',
    E.PAIR_GAP_MS ?? '50',
    E.LLM_FIRST_MS ?? '200',
  ].join(','),
) as [number, number, number, number, number, number];
const HARNESS = E.HARNESS ?? '/opt/nexus/harness/apps/harness';
const LLM_PORT = 18081;
const TURN_TIMEOUT_MS = 300_000;

mkdirSync(`${OUT}/logs`, { recursive: true });
const rounds: ArmRound[] = [];
const leafRuns: LeafStandalone[] = [];
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
function log(...parts: unknown[]): void {
  const line = `${new Date().toISOString().slice(11, 23)} ${parts.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
  console.log(line);
  appendFileSync(`${OUT}/${TAG}.log`, `${line}\n`);
}
const env = {
  ARMS: ARM_LIST,
  NS,
  K,
  R,
  SETTLE_MS,
  WARM_SETTLE_MS,
  PAIR_GAP_MS,
  LLM_FIRST_MS,
  node: process.version,
};
function flush(extra: Record<string, unknown> = {}): void {
  writeFileSync(
    `${OUT}/${TAG}.json`,
    JSON.stringify({ tag: TAG, env, llm: llmStats, leafRuns, rounds, ...extra }, null, 2),
  );
}

const llmStats = { requests: 0, bad: 0 };
const REPLY = '量測用的回覆：整理重點並附上下一步建議。'.repeat(75);
async function fakeLlm(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let raw = '';
  for await (const chunk of req) raw += String(chunk);
  llmStats.requests++;
  const body = JSON.parse(raw) as { model?: string; stream?: boolean };
  const base = {
    id: `chatcmpl-${randomUUID()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: body.model,
  };
  const usage = { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: 200 };
  await sleep(LLM_FIRST_MS);
  if (body.stream !== true) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ...base,
        object: 'chat.completion',
        choices: [
          { index: 0, message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' },
        ],
        usage: { ...usage, total_tokens: usage.prompt_tokens + 200 },
      }),
    );
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (o: unknown): boolean => res.write(`data: ${JSON.stringify(o)}\n\n`);
  send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] });
  for (let i = 0; i < REPLY.length; i += 75)
    send({ ...base, choices: [{ index: 0, delta: { content: REPLY.slice(i, i + 75) } }] });
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  send({ ...base, choices: [], usage: { ...usage, total_tokens: usage.prompt_tokens + 200 } });
  res.end('data: [DONE]\n\n');
}
const llm = createServer((req, res) => {
  fakeLlm(req, res).catch(() => {
    llmStats.bad++;
    res.destroy();
  });
});
await new Promise<void>((resolve) => llm.listen(LLM_PORT, '127.0.0.1', resolve));

const memAvailableKiB = (): number =>
  kbField(readFileSync('/proc/meminfo', 'utf8'), 'MemAvailable');

function tree(root: number): ProcMem[] {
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
  const mine = [...parent.keys()].filter((pid) => {
    for (let p: number | undefined = pid; p !== undefined && p > 1; p = parent.get(p))
      if (p === root) return true;
    return false;
  });
  return mine.flatMap((pid) => {
    try {
      const rssKiB = kbField(readFileSync(`/proc/${pid}/status`, 'utf8'), 'VmRSS');
      const pssKiB = kbField(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'), 'Pss');
      return [{ pid, cmd: cmd.get(pid) ?? '', rssKiB, pssKiB }];
    } catch {
      return [];
    }
  });
}
const conversationPids = (root: number): Set<number> =>
  new Set(
    tree(root)
      .filter((p) => roleOf(p.cmd) === 'conversation')
      .map((p) => p.pid),
  );

// 驅動自己跑在 tsx 底下；被量的 serve 與子行程拿掉 loader 設定，是純 node。
function childEnv(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && k !== 'NODE_OPTIONS' && !k.startsWith('TSX') && k !== 'NODE_PATH')
      out[k] = v;
  return { ...out, NEXUS_AGENT_HOME: home, NVIDIA_API_KEY: 'nvapi-fake-for-measure' };
}

const PATCH = `- id: live-model
  config:
    baseUrl: 'http://127.0.0.1:${LLM_PORT}/v1'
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
        contextWindow: 700045
        maxTokens: 16384
        input: [text]
        reasoningEfforts: { off: null, default: default }
        tokenizer: { digits: single }
        compat:
          chatTemplateKwargs:
            enable_thinking: { $var: thinking.enabled }
- id: thread-capacity
  config:
    maxThreads: 100000
    idleEvictAfterMs: 0
`;

interface Running {
  readonly proc: ChildProcess;
  readonly pid: number;
  readonly readyMs: number;
  readonly client: WireClient;
}
const stopping = new Set<ChildProcess>();
const unexpectedExits: unknown[] = [];
let serial = 0;

async function startServe(arm: Arm): Promise<Running> {
  serial++;
  const home = `/tmp/homes/${arm}-${String(serial)}`;
  mkdirSync(home, { recursive: true });
  const patch = `/tmp/patch-${arm}-${String(serial)}.yml`;
  writeFileSync(patch, PATCH);
  const args = [
    'lib/serve.js',
    '--live',
    '--workspace',
    '/work',
    '--patch',
    patch,
    '--port',
    '9003',
  ];
  const t0 = performance.now();
  const proc = spawn('node', [...args, '--process-model', arm], {
    cwd: HARNESS,
    env: childEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logf = `${OUT}/logs/${TAG}-${arm}-${String(serial)}.log`;
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${arm} 120 秒內沒印出網址`));
    }, 120_000);
    // per-thread 的前台把自己的輸出寫到 stderr；兩條都看。
    const onData = (d: Buffer): void => {
      appendFileSync(logf, d);
      const m = /nexus-agent 在 (http:\/\/[^\s/]+)\//u.exec(d.toString());
      if (m?.[1] !== undefined) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      if (!stopping.has(proc)) unexpectedExits.push({ arm, serial, code, signal });
      reject(new Error(`${arm} 結束 code=${String(code)} signal=${String(signal)}`));
    });
  });
  const readyMs = +(performance.now() - t0).toFixed(1);
  const cookie = await loginToServe({ url, home });
  const client = createWireClient({
    baseUrl: url,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('cookie', cookie);
      return fetch(input, { ...init, headers });
    },
  });
  return { proc, pid: proc.pid ?? -1, readyMs, client };
}

async function stopServe(s: Running): Promise<void> {
  stopping.add(s.proc);
  const done = new Promise((resolve) => s.proc.once('exit', resolve));
  s.proc.kill('SIGTERM');
  const timer = setTimeout(() => s.proc.kill('SIGKILL'), 15_000);
  await done;
  clearTimeout(timer);
  await sleep(1000);
}

interface Turn {
  readonly acceptMs: number;
  readonly thread: LoadThread;
  readonly abort: AbortController;
}

async function oneTurn(s: Running, text: string): Promise<Turn> {
  const id = randomUUID();
  const abort = new AbortController();
  const t0 = performance.now();
  const refused = (code: string): Turn => ({
    acceptMs: +(performance.now() - t0).toFixed(1),
    thread: { firstTokenMs: null, outcome: 'refused', refused: code },
    abort,
  });
  let events: AsyncGenerator<unknown, void, undefined>;
  let response: unknown;
  try {
    events = await s.client.openEvents(id, { signal: abort.signal });
    response = await s.client.runStart(id, text);
  } catch (error) {
    return refused(thrownCode(error));
  }
  const acceptMs = +(performance.now() - t0).toFixed(1);
  const code = refusalOf(response);
  if (code !== undefined) return refused(code);
  const timer = setTimeout(() => abort.abort(), TURN_TIMEOUT_MS);
  let firstTokenMs: number | null = null;
  let outcome: LoadThread['outcome'] = 'failed';
  try {
    for await (const frame of events) {
      if (firstTokenMs === null && isRootDelta(frame))
        firstTokenMs = +(performance.now() - t0).toFixed(1);
      const end = rootEnd(frame);
      if (end !== undefined) {
        outcome = end;
        break;
      }
    }
  } catch {
    // 迭代中斷（逾時 abort、連線斷）：outcome 留 failed
  }
  clearTimeout(timer);
  return { acceptMs, thread: { firstTokenMs, outcome }, abort };
}

function leafStandalone(): LeafStandalone {
  const t0 = performance.now();
  const out = spawnSync(
    'node',
    ['--expose-gc', '--import', 'tsx', 'src/measure/process-footprint-3026.ts', 'plugins'],
    { cwd: HARNESS, encoding: 'utf8' },
  );
  const wallMs = +(performance.now() - t0).toFixed(1);
  if (out.status !== 0) throw new Error(`葉子單獨起失敗：${out.stderr.slice(0, 500)}`);
  const r = JSON.parse(out.stdout) as {
    loadMs: number;
    rows: number;
    rssMb: number;
    heapUsedMb: number;
  };
  return { wallMs, loadMs: r.loadMs, rssMiB: r.rssMb, heapUsedMiB: r.heapUsedMb, rows: r.rows };
}

function sample(turn: Turn, group: OpenGroup, pair?: number): OpenSample {
  log(group, pair ?? '', turn.acceptMs, turn.thread.outcome, turn.thread.refused ?? '');
  turn.abort.abort();
  return { acceptMs: turn.acceptMs, firstTokenMs: turn.thread.firstTokenMs, group, pair };
}

async function measureArm(arm: Arm): Promise<ArmRound> {
  const opens: OpenSample[] = [];
  let rolesAfterFirstTurn = {};
  const s = await startServe(arm);
  for (let i = 0; i < K; i++) {
    await sleep(WARM_SETTLE_MS);
    const before = conversationPids(s.pid);
    const turn = await oneTurn(s, `第 ${String(i + 1)} 條：請整理重點。`);
    if (i === 0) {
      const refill = new Set([...conversationPids(s.pid)].filter((pid) => !before.has(pid)));
      rolesAfterFirstTurn = census(tree(s.pid), refill);
    }
    opens.push(sample(turn, 'settled'));
  }
  await stopServe(s);
  const p = await startServe(arm);
  for (let i = 0; i < K; i++) {
    await sleep(WARM_SETTLE_MS);
    const first = oneTurn(p, `第 ${String(i + 1)} 對的第一條。`);
    await sleep(PAIR_GAP_MS);
    const second = oneTurn(p, `第 ${String(i + 1)} 對的第二條。`);
    opens.push(sample(await first, 'pairFirst', i), sample(await second, 'pairSecond', i));
  }
  await stopServe(p);
  const readyMs = [s.readyMs, p.readyMs];
  const loads: LoadSample[] = [];
  for (const n of NS) {
    const noServe = memAvailableKiB();
    const l = await startServe(arm);
    await sleep(SETTLE_MS);
    const before = memAvailableKiB();
    let min = before;
    const sampler = setInterval(() => {
      min = Math.min(min, memAvailableKiB());
    }, 250);
    const turns = await Promise.all(
      Array.from({ length: n }, (_, i) => oneTurn(l, `N=${String(n)} 第 ${String(i + 1)} 條。`)),
    );
    clearInterval(sampler);
    const after = memAvailableKiB();
    const roles = census(tree(l.pid));
    for (const t of turns) t.abort.abort();
    loads.push({
      n,
      memAvailableNoServeKiB: noServe,
      memAvailableBeforeKiB: before,
      memAvailableAfterKiB: after,
      memAvailableMinKiB: Math.min(min, after),
      threads: turns.map((t) => t.thread),
      roles,
    });
    log(arm, 'load', { n, before, after, min, roles });
    await stopServe(l);
  }
  return { arm, readyMs, rolesAfterFirstTurn, opens, loads };
}

log('start', env, {
  memAvailableKiB: memAvailableKiB(),
  loadavg: readFileSync('/proc/loadavg', 'utf8').trim(),
});
let failure: string | undefined;
try {
  for (let r = 1; r <= R; r++) {
    leafRuns.push(leafStandalone());
    log('leaf', leafRuns.at(-1));
    for (const arm of r % 2 === 0 ? [...ARM_LIST].reverse() : ARM_LIST) {
      rounds.push(await measureArm(arm));
      flush();
    }
  }
} catch (error) {
  failure = String((error as Error).stack ?? error).slice(0, 2000);
  log('ERROR', failure);
}
const summary = {
  leafStandalone: summarizeLeaf(leafRuns),
  arms: ARM_LIST.map((arm) => summarizeArm(arm, rounds)),
};
flush({ summary, unexpectedExits, failure, done: true });
log('done', { llmStats, unexpectedExits: unexpectedExits.length, summary });
llm.close();
process.exit(failure === undefined && unexpectedExits.length === 0 ? 0 : 1);
