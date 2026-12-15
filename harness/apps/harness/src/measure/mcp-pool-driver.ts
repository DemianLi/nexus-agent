/**
 * MCP 連線池前後測的量測驅動。以 #1947 第 1 步的穩態每輪 CPU 驅動為基底，SSE 收尾判準、
 * /proc 的讀法與 patch 的模型段沿用，數字才能對照；假模型叫的工具、臂與 CPU 的加總範圍是 MCP 池的情境。
 *
 * ARMS 列的各臂同時活著、逐輪交錯（第 k 輪各臂的先後依 (k + r) 輪轉）：
 *   single      一個 `node lib/serve.js` 放所有 thread，MCP 連線池整個行程一份。
 *   per-thread  `--process-model per-thread`：監督行程起前台、宿主與每條 thread 一個對話行程，池是每個行程一份。
 *   per-thread-composition  同上加組合模式：每條 thread 一對（組合行程加葉子）。per-thread 兩臂的 `composition` 由 patch 明寫（`processModelPatch`）。
 * 每回合每一臂都重新起（home 也是新的），開 N 條 thread，暖機 W 輪＋量測 T 輪。每一輪是一道柵欄：N 條同時送出，全部收尾才進下一輪。
 *
 * 每台 serve（pool 模式）掛 M=3 台 MCP server：兩台 stdio（{@link ./mcp-pool-stdio-server.ts}，純 node）、一台 HTTP（{@link ./mcp-pool-http-fixture.ts}，
 * 起在驅動裡、每臂一台）。假模型一輪依序叫三台的 `lookup`，再回一段文字。
 * 摘要請求（最後一則 user 是摘要指令）回文字，見 {@link ./mcp-pool-fake-summary.ts}。
 *
 * 每道柵欄的 `cpuMs` 是該臂整棵行程樹（根 pid 的所有後代，加上 cmdline 帶 `--tag <臂>` 的行程）所有 thread 的 schedstat 增量，
 * 只在柵欄上取樣；除以 N 的每輪 CPU 總和在彙總算。
 * 柵欄之間出生的行程從 0 起算；死掉的行程丟了增量，記在 `died`。讀不到的（不是消失的）記在 `readErrors`。
 *
 * `MODE=hostkill` 時只起一臂 per-thread、只掛 `mcpa` 一台 stdio：建一條綁定後，殺宿主 KILLS 次（每次先等宿主活過 HOST_STABLE_MS＋2 秒），
 * 再連續殺 CONSEC_ROUNDS 輪、每輪 CONSEC_KILLS 次。段 A、B 的時間點由 {@link ./host-kill-preload.ts} 在對話行程裡記。
 *
 * 環境變數：OUT、TAG、ARMS（逗號分隔，預設 `single,per-thread`）、N、R、W、T、HARNESS、MODE；hostkill 另有 KILLS、CONSEC_ROUNDS、CONSEC_KILLS、HOST_STABLE_MS。
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createWireClient } from '@nexus/wire';
import type { WireClient } from '@nexus/wire';
import { loginToServe } from '../fixtures.js';
import { lastUserText, summaryReply } from './mcp-pool-fake-summary.js';
import { startHttpPoolFixture } from './mcp-pool-http-fixture.js';
import type { HttpPoolCounters, HttpPoolFixture } from './mcp-pool-http-fixture.js';
import { watchServeExit } from './mcp-pool-serve-exit.js';
import {
  argvHas,
  compositionMismatch,
  observeComposition,
  parseArms,
  processModelOf,
  processModelPatch,
  waitServeUrl,
} from './switch-footprint-3980.js';
import type { Arm } from './switch-footprint-3980.js';

const E = process.env;
const OUT = E.OUT ?? '/out';
const TAG = E.TAG ?? 'mcp-pool';
const ARMS = parseArms(E.ARMS ?? 'single,per-thread');
const N = Number(E.N ?? 4);
const R = Number(E.R ?? 3);
const T = Number(E.T ?? 40);
const W = Number(E.W ?? 5);
const LLM_PORT = 18080;
/** `pool`：池的前後測（預設）；`hostkill`：殺宿主量段 A、B（`host-kill-preload.ts` 記時）。 */
const MODE = E.MODE ?? 'pool';
if (MODE !== 'pool' && MODE !== 'hostkill') throw new Error(`MODE 只收 pool、hostkill：${MODE}`);
const KILLS = Number(E.KILLS ?? 30);
const CONSEC_ROUNDS = Number(E.CONSEC_ROUNDS ?? 3);
const CONSEC_KILLS = Number(E.CONSEC_KILLS ?? 4);
/** 殺之前要等宿主活多久；須等於監督行程的 `--host-stable-ms`（預設 60 秒，驅動不傳這個旗標）：宿主活過它，下一次重起的退避才回到最低一級。 */
const HOST_STABLE_MS = Number(E.HOST_STABLE_MS ?? 60_000);
// session-file-exempt: 殺宿主量測的記時預載逐行寫的時間點日誌（onReady／openReady／loaded），驅動讀回來算段 A、B，不是會話檔
const HOSTKILL_LOG = `${E.OUT ?? '/out'}/hostkill-preload.jsonl`;
const PRELOAD = `${E.HARNESS ?? '/opt/nexus/harness/apps/harness'}/src/measure/host-kill-preload.ts`;
for (const [k, v] of Object.entries({ N, R, T, W })) {
  if (!Number.isInteger(v) || v < 0) throw new Error(`${k} 要是非負整數：${String(E[k])}`);
}
const HARNESS = E.HARNESS ?? '/opt/nexus/harness/apps/harness';
const STDIO_SERVER = `${HARNESS}/src/measure/mcp-pool-stdio-server.ts`;
const MCP_LOG_DIR = `${OUT}/mcp-log`;
/** 假模型一輪依序叫的工具（`MODE=hostkill` 只叫 mcpa 一支），跟 patch 裡的 serverName 對上。 */
const POOL_TOOLS = (
  MODE === 'hostkill'
    ? ['mcp__mcpa__lookup']
    : ['mcp__mcpa__lookup', 'mcp__mcpb__lookup', 'mcp__mcph__lookup']
) as readonly string[];

type Json = Record<string, unknown>;

mkdirSync(`${OUT}/logs`, { recursive: true });
mkdirSync(MCP_LOG_DIR, { recursive: true });
const results: Json[] = [];
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
function log(...parts: unknown[]): void {
  const line = `${new Date().toISOString().slice(11, 23)} ${parts.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
  console.log(line);
  appendFileSync(`${OUT}/${TAG}.log`, `${line}\n`);
}
function flush(extra: Json = {}): void {
  writeFileSync(
    `${OUT}/${TAG}.json`,
    JSON.stringify(
      { tag: TAG, env: { ARMS, N, R, T, W }, results, llm: llmStats, ...extra },
      null,
      2,
    ),
  );
}

const llmStats = {
  requests: 0,
  tool: 0,
  reply: 0,
  notools: 0,
  summary: 0,
  missingTool: 0,
  bad: 0,
};
function replyText(seed: number): string {
  const parts: string[] = [];
  for (let i = 0; parts.join('').length < 3000; i++) {
    parts.push(
      `第 ${seed} 輪第 ${i} 段：根據查到的資料，整理出 ${(seed * 31 + i).toString(36)} 這個要點，並附上說明與下一步建議。\n`,
    );
  }
  return parts.join('');
}
interface Msg {
  readonly role: string;
  readonly content?: unknown;
}
interface ChatBody {
  readonly messages: readonly Msg[];
  readonly tools?: readonly { readonly function: { readonly name: string } }[];
  readonly model?: string;
  readonly stream?: boolean;
}
type Plan =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool'; readonly tool: string; readonly args: Json };
function plan(body: ChatBody): Plan {
  const tools = (body.tools ?? []).map((t) => t.function.name);
  const msgs = body.messages;
  const userCount = msgs.filter((m) => m.role === 'user').length;
  if (tools.length === 0) {
    llmStats.notools++;
    return { kind: 'text', text: '量測會話' };
  }
  const summary = summaryReply(lastUserText(msgs), userCount);
  if (summary !== undefined) {
    llmStats.summary++;
    return { kind: 'text', text: summary };
  }
  let lastUser = -1;
  msgs.forEach((m, i) => {
    if (m.role === 'user') lastUser = i;
  });
  const toolMsgs = msgs.slice(lastUser + 1).filter((m) => m.role === 'tool').length;
  const next = POOL_TOOLS[toolMsgs];
  if (next !== undefined) {
    if (tools.includes(next)) {
      llmStats.tool++;
      return { kind: 'tool', tool: next, args: { q: `item-${userCount % 50}` } };
    }
    llmStats.missingTool++;
  }
  llmStats.reply++;
  return { kind: 'text', text: replyText(userCount) };
}
async function fakeLlm(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let raw = '';
  for await (const chunk of req) raw += String(chunk);
  llmStats.requests++;
  if (req.url?.endsWith('/chat/completions') !== true) {
    llmStats.bad++;
    res.writeHead(404).end();
    return;
  }
  const body = JSON.parse(raw) as ChatBody;
  const p = plan(body);
  const id = `chatcmpl-${randomUUID()}`;
  const model = body.model;
  const promptTokens = Math.ceil(raw.length / 4);
  const base = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
  };
  const toolCall = (q: Plan & { kind: 'tool' }): Json => ({
    id: `call_${randomUUID()}`,
    type: 'function',
    function: { name: q.tool, arguments: JSON.stringify(q.args) },
  });
  if (body.stream !== true) {
    const message =
      p.kind === 'text'
        ? { role: 'assistant', content: p.text }
        : { role: 'assistant', content: null, tool_calls: [toolCall(p)] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id,
        object: 'chat.completion',
        created: base.created,
        model,
        choices: [{ index: 0, message, finish_reason: p.kind === 'text' ? 'stop' : 'tool_calls' }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 100,
          total_tokens: promptTokens + 100,
        },
      }),
    );
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (o: unknown): void => {
    res.write(`data: ${JSON.stringify(o)}\n\n`);
  };
  send({
    ...base,
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  });
  if (p.kind === 'text') {
    const step = Math.ceil(p.text.length / 20);
    for (let i = 0; i < p.text.length; i += step) {
      send({
        ...base,
        choices: [{ index: 0, delta: { content: p.text.slice(i, i + step) }, finish_reason: null }],
      });
    }
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  } else {
    send({
      ...base,
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, ...toolCall(p) }] },
          finish_reason: null,
        },
      ],
    });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  }
  send({
    ...base,
    choices: [],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: 200,
      total_tokens: promptTokens + 200,
    },
  });
  res.write('data: [DONE]\n\n');
  res.end();
}
const llm = createServer((req, res) => {
  fakeLlm(req, res).catch(() => {
    llmStats.bad++;
    res.destroy();
  });
});
await new Promise<void>((resolve) => llm.listen(LLM_PORT, '127.0.0.1', resolve));

const CLK = 100;
const loadavg = (): string => readFileSync('/proc/loadavg', 'utf8').trim();

/** 行程在這個時刻的樣子；`statMs` 是 `/proc/<pid>/stat` 的 utime＋stime（含已結束的 thread，解析度 10 ms），拿來跟 schedstat 對帳。 */
interface ProcSample {
  readonly pid: number;
  readonly ppid: number;
  readonly cmd: string;
  readonly schedNs: number;
  readonly statMs: number;
  readonly rssKB: number;
  readonly pssKB: number;
  readonly threads: number;
}
interface Scan {
  readonly procs: Map<number, ProcSample>;
  /** 讀的時候已經消失的（不算錯）。 */
  readonly vanished: number;
  /** 讀不到、但還在的（權限之類）：量測輪的每道柵欄都要是 0，彙總照這條標記回合。 */
  readonly readErrors: number;
}
const isGone = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  ['ENOENT', 'ESRCH'].includes(String((error as { code?: unknown }).code));

function num(text: string, key: string): number {
  return Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0);
}

interface ProcBasic {
  readonly pid: number;
  readonly ppid: number;
  readonly cmd: string;
  readonly statMs: number;
}

/** 認行程用的：`stat` 與 `cmdline`，誰都讀得到。 */
function readBasic(pid: number): ProcBasic {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
  const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
  return {
    pid,
    ppid: Number(fields[1]),
    cmd,
    statMs: ((Number(fields[11]) + Number(fields[12])) * 1000) / CLK,
  };
}

/** 被量的行程才讀的：所有 thread 的 schedstat，與（要的話）記憶體。 */
function readDetail(b: ProcBasic, withMem: boolean): ProcSample {
  const { pid } = b;
  let schedNs = 0;
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try {
      schedNs += Number(readFileSync(`/proc/${pid}/task/${tid}/schedstat`, 'utf8').split(' ')[0]);
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  }
  let rssKB = 0;
  let pssKB = 0;
  let threads = 0;
  if (withMem) {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    rssKB = num(status, 'VmRSS');
    threads = num(status, 'Threads');
    pssKB = num(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'), 'Pss');
  }
  return { ...b, schedNs, rssKB, pssKB, threads };
}

/**
 * 這一臂的行程樹：根的所有後代，加上 cmdline 帶 `--tag <臂>` 的（被 reparent 的 MCP 子行程只能這樣撈到）。
 * `readErrors` 只算認得出、卻讀不到細節的被量行程，加上連 `stat` 都讀不到（認不出是誰）的；後者在容器裡也必須是 0：量測輪的柵欄上不是 0，彙總就標記整回合。
 */
function scanArm(root: number, arm: Arm, withMem = false): Scan {
  const all = new Map<number, ProcBasic>();
  let vanished = 0;
  let readErrors = 0;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const p = readBasic(Number(entry));
      all.set(p.pid, p);
    } catch (error) {
      if (isGone(error)) vanished++;
      else readErrors++;
    }
  }
  const children = new Map<number, number[]>();
  for (const p of all.values()) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
  const mine = new Set<number>();
  const stack = all.has(root) ? [root] : [];
  for (let pid = stack.pop(); pid !== undefined; pid = stack.pop()) {
    if (mine.has(pid)) continue;
    mine.add(pid);
    stack.push(...(children.get(pid) ?? []));
  }
  for (const p of all.values()) if (argvHas(p.cmd, '--tag', arm)) mine.add(p.pid);
  const procs = new Map<number, ProcSample>();
  for (const pid of mine) {
    const b = all.get(pid);
    if (b === undefined) continue;
    try {
      procs.set(pid, readDetail(b, withMem));
    } catch (error) {
      if (isGone(error)) vanished++;
      else readErrors++;
    }
  }
  return { procs, vanished, readErrors };
}

function roleOf(cmd: string): string {
  if (cmd.includes('mcp-pool-stdio-server')) return 'mcp-stdio';
  if (cmd.includes('nexus-supervisor')) return 'supervisor';
  if (cmd.includes('nexus-host')) return 'host';
  if (cmd.includes('nexus-sandbox-spawner')) return 'spawner';
  if (cmd.includes('nexus-composition')) return 'composition';
  if (cmd.includes('front-process')) return 'front';
  if (cmd.includes('conversation-process')) return 'conversation';
  if (cmd.includes('lib/serve.js')) return 'serve';
  return 'other';
}

const ms2 = (ns: number): number => +(ns / 1e6).toFixed(2);

/** 兩次掃描之間的 CPU：總和、按角色、對話行程逐個；出生從 0 起算，死掉的記數。 */
function cpuBetween(a: Scan, b: Scan): Json {
  const byRole: Record<string, number> = {};
  const conversations: number[] = [];
  let total = 0;
  let statTotal = 0;
  for (const p of b.procs.values()) {
    const before = a.procs.get(p.pid);
    const d = p.schedNs - (before?.schedNs ?? 0);
    const role = roleOf(p.cmd);
    total += d;
    statTotal += p.statMs - (before?.statMs ?? 0);
    byRole[role] = (byRole[role] ?? 0) + d;
    if (role === 'conversation') conversations.push(ms2(d));
  }
  const died = [...a.procs.keys()].filter((pid) => !b.procs.has(pid)).length;
  const born = [...b.procs.keys()].filter((pid) => !a.procs.has(pid)).length;
  return {
    cpuMs: ms2(total),
    statMs: +statTotal.toFixed(0),
    byRole: Object.fromEntries(Object.entries(byRole).map(([k, v]) => [k, ms2(v)])),
    conversations,
    born,
    died,
    readErrors: a.readErrors + b.readErrors,
  };
}

function census(s: Scan): Json {
  const roles: Record<string, { count: number; rssMB: number; pssMB: number; threads: number }> =
    {};
  for (const p of s.procs.values()) {
    const r = (roles[roleOf(p.cmd)] ??= { count: 0, rssMB: 0, pssMB: 0, threads: 0 });
    r.count++;
    r.rssMB = +(r.rssMB + p.rssKB / 1024).toFixed(1);
    r.pssMB = +(r.pssMB + p.pssKB / 1024).toFixed(1);
    r.threads += p.threads;
  }
  return { roles, readErrors: s.readErrors };
}

const stdioCount = (s: Scan): number =>
  [...s.procs.values()].filter((p) => roleOf(p.cmd) === 'mcp-stdio').length;

/** 每個 `mcp-stdio` 子行程的父行程角色，逐角色數個數（後測過關條件 2）；父行程不在這一臂的行程樹裡記成 `outside`。 */
function stdioParents(s: Scan): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of s.procs.values()) {
    if (roleOf(p.cmd) !== 'mcp-stdio') continue;
    const parent = s.procs.get(p.ppid);
    const role = parent === undefined ? 'outside' : roleOf(parent.cmd);
    out[role] = (out[role] ?? 0) + 1;
  }
  return out;
}

function patchFor(arm: Arm, http: HttpPoolFixture, logFile: string): string {
  const stdio = (id: string, server: string): string => `  - id: mcp-pool-${id}
    name: '@nexus/plugin-mcp'
    config:
      serverName: ${server}
      connection:
        transport: stdio
        command: node
        args: ['${STDIO_SERVER}', '--tag', '${arm}']
        env:
          MCP_POOL_LOG: '${logFile}'
          MCP_POOL_SERVER: '${arm}-${server}'
      approval:
        exempt: [lookup]
`;
  return `- id: live-model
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
${processModelPatch(arm)}- insert:
${
  MODE === 'hostkill'
    ? stdio('a', 'mcpa')
    : `${stdio('a', 'mcpa')}${stdio('b', 'mcpb')}  - id: mcp-pool-h
    name: '@nexus/plugin-mcp'
    config:
      serverName: mcph
      connection:
        transport: http
        url: '${http.url}'
      approval:
        exempt: [lookup]
`
}`;
}

// 驅動自己跑在 tsx 底下；拿掉它的 loader 設定，被量的 serve 與子行程才是純 node，RSS 與 CPU 不含轉譯器。
// `MODE=hostkill` 另設 `NODE_OPTIONS=--import <記時預載>`（只在對話行程裡動作，這個模式不拿 CPU、RSS 當數字）。
function childEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === 'NODE_OPTIONS' || k.startsWith('TSX') || k === 'NODE_PATH') continue;
    env[k] = v;
  }
  const hostkill: Record<string, string> =
    MODE === 'hostkill' ? { NODE_OPTIONS: `--import ${PRELOAD}`, HOSTKILL_LOG } : {};
  return { ...env, ...hostkill, NEXUS_AGENT_HOME: home, NVIDIA_API_KEY: 'nvapi-fake-for-measure' };
}

function isRootEnd(v: unknown): string | undefined {
  const e = v as {
    method?: string;
    params?: {
      namespace?: unknown[];
      data?: { event?: string; graph_name?: string } | null;
    };
  };
  const d = e.params?.data;
  if (
    e.method === 'lifecycle' &&
    e.params?.namespace?.length === 0 &&
    d?.graph_name === 'root' &&
    (d.event === 'completed' || d.event === 'failed')
  )
    return d.event;
  return undefined;
}

interface ArmProc {
  readonly arm: Arm;
  readonly proc: ChildProcess;
  readonly pid: number;
  readonly readyMs: number;
  readonly startup: Json;
  readonly client: WireClient;
  readonly http: HttpPoolFixture;
  readonly logFile: string;
  /** spawn 前一刻（`Date.now()`）：池的指標從這裡起算，含起動時的握手。 */
  readonly startedAt: number;
}
const stopping = new Set<ChildProcess>();
const unexpectedExits: Json[] = [];

async function startArm(arm: Arm, round: number): Promise<ArmProc> {
  const home = `/tmp/homes/${arm}-${round}`;
  mkdirSync(home, { recursive: true });
  const http = await startHttpPoolFixture(`${arm}-mcph`);
  // session-file-exempt: stdio fixture 自己追加的 MCP 事件日誌（start／initialized／call），不是會話檔
  const logFile = `${MCP_LOG_DIR}/${arm}-${round}.jsonl`;
  writeFileSync(logFile, '');
  const patch = `/tmp/patch-${arm}-${round}.yml`;
  writeFileSync(patch, patchFor(arm, http, logFile));
  const port = { single: 9001, 'per-thread': 9002, 'per-thread-composition': 9004 }[arm];
  const args = [
    'lib/serve.js',
    '--live',
    '--workspace',
    '/work',
    '--patch',
    patch,
    '--port',
    String(port),
  ];
  args.push('--process-model', processModelOf(arm));
  const startedAt = Date.now();
  const t0 = performance.now();
  const proc = spawn('node', args, {
    cwd: HARNESS,
    env: childEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logf = `${OUT}/logs/${TAG}-${arm}-${round}.log`;
  watchServeExit(proc, stopping, { arm, round }, loadavg, (ev) => {
    unexpectedExits.push(ev);
    log('serve 意外結束', ev);
  });
  const url = await waitServeUrl(proc, arm, 120000, (chunk) => {
    appendFileSync(logf, chunk);
  });
  const readyMs = +(performance.now() - t0).toFixed(1);
  const pid = proc.pid ?? -1;
  const startup = {
    ...cpuBetween(emptyScan, scanArm(pid, arm)),
    census: census(scanArm(pid, arm, true)),
  };
  const cookie = await loginToServe({ url, home });
  const client = createWireClient({
    baseUrl: url,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('cookie', cookie);
      return fetch(input, { ...init, headers });
    },
  });
  return { arm, proc, pid, readyMs, startup, client, http, logFile, startedAt };
}
const emptyScan: Scan = { procs: new Map(), vanished: 0, readErrors: 0 };

async function stopArm(p: ArmProc): Promise<Json> {
  stopping.add(p.proc);
  if (p.proc.exitCode === null && p.proc.signalCode === null) {
    const done = new Promise((resolve) => p.proc.once('exit', resolve));
    p.proc.kill('SIGTERM');
    const timer = setTimeout(() => p.proc.kill('SIGKILL'), 15000);
    await done;
    clearTimeout(timer);
  }
  // 收完之後還留著、cmdline 帶 --tag <臂> 的（孤兒）：記下來再清掉，不讓它吃下一回合的 CPU。
  await sleep(500);
  const left = [...scanArm(-1, p.arm).procs.values()].map((x) => ({
    pid: x.pid,
    cmd: x.cmd.slice(0, 120),
  }));
  for (const x of left) {
    try {
      process.kill(x.pid, 'SIGKILL');
    } catch {
      // 已經不在了
    }
  }
  await p.http.close();
  return { leftovers: left };
}

interface StdioEvent {
  readonly server: string;
  readonly pid: number;
  readonly ev: string;
  readonly at: number;
}
function stdioEvents(file: string): StdioEvent[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as StdioEvent);
}

/** 池的指標：stdio 起了幾個行程、完成幾次握手、收到幾次呼叫（server 自己記的）；HTTP 的方法次數、initialize、呼叫與連線數（fixture 記的）。 */
function poolMetrics(p: ArmProc, sinceAt: number): Json {
  const evs = stdioEvents(p.logFile);
  const per = (ev: string): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const e of evs)
      if (e.ev === ev && e.at >= sinceAt) out[e.server] = (out[e.server] ?? 0) + 1;
    return out;
  };
  const h: HttpPoolCounters = p.http.counters();
  return {
    stdioStarted: per('start'),
    stdioInitialized: per('initialized'),
    stdioCalls: per('call'),
    http: {
      initialize: h.initializeAt.filter((t) => t >= sinceAt).length,
      calls: h.callAt.filter((t) => t >= sinceAt).length,
      methods: h.methods,
      openConnections: h.openConnections,
      peakConnections: h.peakConnections,
      acceptedConnections: h.acceptedConnections,
    },
  };
}

/** 每台 server 在 `at0` 之後第一次收到 `tools/call` 的時間差（ms）。 */
function firstCallMs(p: ArmProc, at0: number): Json {
  const out: Record<string, number | null> = {};
  for (const server of ['mcpa', 'mcpb']) {
    const first = stdioEvents(p.logFile).find(
      (e) => e.ev === 'call' && e.server === `${p.arm}-${server}` && e.at >= at0,
    );
    out[server] = first === undefined ? null : first.at - at0;
  }
  const h = p.http.counters().callAt.find((t) => t >= at0);
  out.mcph = h === undefined ? null : h - at0;
  return out;
}

interface Downlink {
  readonly id: string;
  readonly events: AsyncGenerator<unknown, void, undefined>;
  readonly abort: AbortController;
}

async function runOne(p: ArmProc, d: Downlink, text: string): Promise<Json> {
  const t0 = performance.now();
  const r = await p.client.runStart(d.id, text);
  if ('error' in r && r.error !== undefined && r.error !== null)
    throw new Error(`${p.arm} run.start 失敗：${JSON.stringify(r.error)}`);
  let n = 0;
  for (;;) {
    const next = await d.events.next();
    if (next.done === true) throw new Error(`${p.arm} 下行在收尾前斷了`);
    n++;
    const end = isRootEnd(next.value);
    if (end !== undefined)
      return { wallMs: +(performance.now() - t0).toFixed(1), events: n, outcome: end };
  }
}

/** 一道柵欄：N 條同時送出、全部收尾；CPU 只在柵欄兩端取樣。 */
async function barrier(p: ArmProc, links: readonly Downlink[], text: string): Promise<Json> {
  const la = loadavg();
  const req0 = llmStats.requests;
  const s0 = scanArm(p.pid, p.arm);
  const at0 = Date.now();
  const t0 = performance.now();
  const per = await Promise.all(links.map((d) => runOne(p, d, text)));
  const wallMs = +(performance.now() - t0).toFixed(1);
  const s1 = scanArm(p.pid, p.arm);
  return {
    at0,
    wallMs,
    ...cpuBetween(s0, s1),
    stdioBefore: stdioCount(s0),
    stdioAfter: stdioCount(s1),
    stdioParentsBefore: stdioParents(s0),
    stdioParentsAfter: stdioParents(s1),
    procsBefore: s0.procs.size,
    procsAfter: s1.procs.size,
    threadWallMs: per.map((x) => x.wallMs),
    outcomes: per.map((x) => x.outcome),
    llmReq: llmStats.requests - req0,
    la,
  };
}

async function closeDownlink(d: Downlink): Promise<void> {
  d.abort.abort();
  try {
    await d.events.return(undefined);
  } catch {
    // 中止之後 return 可能拋，收線本身已經完成
  }
}

/** `/proc/<pid>` 的存活毫秒（`stat` 第 22 欄 starttime 對 `/proc/uptime`）。 */
function ageMs(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const start = Number(fields[19]) / CLK;
  const up = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
  return Math.round((up - start) * 1000);
}

function hostPidOf(p: ArmProc): number | undefined {
  for (const x of scanArm(p.pid, p.arm).procs.values()) if (roleOf(x.cmd) === 'host') return x.pid;
  return undefined;
}

interface PreloadEvent {
  readonly ev: string;
  readonly t: string;
  readonly seq?: number;
  readonly server?: string;
  readonly pid?: number;
  readonly [k: string]: unknown;
}
function preloadEvents(): PreloadEvent[] {
  if (!existsSync(HOSTKILL_LOG)) return [];
  return readFileSync(HOSTKILL_LOG, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as PreloadEvent);
}

interface KillRecord {
  readonly label: string;
  readonly valid: boolean;
  readonly why: string;
  readonly hostAgeMsAtKill: number;
  readonly aMs?: number;
  readonly bMs?: number;
  readonly backoffMs?: number;
  readonly onReady: number;
  readonly openReady: number;
  /** 90 秒內綁定沒有恢復：驅動不再往下殺。 */
  readonly bindingLost: boolean;
}

/**
 * 殺一次宿主並等恢復（只看 `boundPid` 的事件）。自我檢查：`openReady` 恰好一筆、`onReady` 每個登記序號恰好一筆。
 * 找不到宿主、90 秒內沒恢復、自我檢查不過、段 B 為負，都回 `valid: false`，不 throw。`waitStable` 時先等宿主活過 `HOST_STABLE_MS`＋2 秒。
 */
async function killOnce(
  p: ArmProc,
  label: string,
  waitStable: boolean,
  boundPid: number,
): Promise<KillRecord> {
  let pid = hostPidOf(p);
  for (let i = 0; pid === undefined && i < 600; i++) {
    await sleep(100);
    pid = hostPidOf(p);
  }
  if (pid === undefined)
    return {
      label,
      valid: false,
      why: '找不到宿主行程',
      hostAgeMsAtKill: -1,
      onReady: 0,
      openReady: 0,
      bindingLost: false,
    };
  if (waitStable) {
    const need = HOST_STABLE_MS + 2000 - ageMs(pid);
    if (need > 0) await sleep(need);
  }
  const age = ageMs(pid);
  const logf = `${OUT}/logs/${TAG}-${p.arm}-1.log`;
  const logOffset = existsSync(logf) ? readFileSync(logf).length : 0;
  const tKill = process.hrtime.bigint();
  process.kill(pid, 'SIGKILL');
  const deadline = Date.now() + 90_000;
  let ready: PreloadEvent[] = [];
  let open: PreloadEvent[] = [];
  const pick = (): void => {
    // 預熱池裡那個對話行程也有自己的 HostClient 與 onReady，不是被量的；只看接了 thread、做過 open 的那一個。
    const evs = preloadEvents().filter((e) => BigInt(e.t) > tKill && e.pid === boundPid);
    ready = evs.filter((e) => e.ev === 'onReady');
    open = evs.filter((e) => e.ev === 'openReady');
  };
  for (;;) {
    pick();
    if (ready.length > 0 && open.length > 0) break;
    if (Date.now() > deadline) break;
    await sleep(20);
  }
  await sleep(1500); // 多等一下，抓重複的紀錄
  pick();
  const backoffMatch = [
    ...readFileSync(logf)
      .subarray(logOffset)
      .toString('utf8')
      .matchAll(/宿主 (\d+) ms 後重起/gu),
  ];
  const backoffMs =
    backoffMatch.length === 0 ? undefined : Number(backoffMatch[backoffMatch.length - 1]?.[1]);
  const seqCounts = new Map<number, number>();
  for (const e of ready) seqCounts.set(e.seq ?? -1, (seqCounts.get(e.seq ?? -1) ?? 0) + 1);
  const base = {
    label,
    hostAgeMsAtKill: age,
    onReady: ready.length,
    openReady: open.length,
    bindingLost: false,
  };
  if (ready.length === 0 || open.length === 0) {
    return { ...base, valid: false, why: '90 秒內綁定沒有恢復', bindingLost: true, backoffMs };
  }
  if ([...seqCounts.values()].some((c) => c !== 1) || open.length !== 1) {
    return {
      ...base,
      valid: false,
      why: `自我檢查不過：onReady 各序號次數 ${JSON.stringify([...seqCounts])}、openReady ${String(open.length)}`,
      backoffMs,
    };
  }
  const tReady = ready.map((e) => BigInt(e.t)).reduce((a, b) => (a < b ? a : b));
  const tOpen = BigInt(open[0]?.t ?? '0');
  const aMs = Number(tReady - tKill) / 1e6;
  const bMs = Number(tOpen - tReady) / 1e6;
  if (bMs < 0)
    return { ...base, valid: false, why: `段 B 為負（${bMs.toFixed(1)} ms）`, aMs, bMs, backoffMs };
  return { ...base, valid: true, why: '', aMs, bMs, backoffMs };
}

async function hostKillMain(): Promise<void> {
  const p = await startArm('per-thread', 1);
  const id = randomUUID();
  const abort = new AbortController();
  const events = await p.client.openEvents(id, { signal: abort.signal });
  const tr = await barrier(p, [{ id, events, abort }], '叫一次工具，建立綁定。');
  const outcomes = tr.outcomes as string[];
  if (outcomes.some((o) => o !== 'completed'))
    throw new Error(`建綁定的那一輪沒完成：${outcomes.join(',')}`);
  const loaded = preloadEvents().filter((e) => e.ev === 'loaded');
  const bound = preloadEvents().filter((e) => e.ev === 'openReady');
  if (bound.length !== 1 || bound[0]?.pid === undefined) {
    throw new Error(`建綁定之後 openReady 應該恰好 1 筆，實際 ${String(bound.length)}：停下回報`);
  }
  const boundPid = bound[0].pid;
  log('loaded', loaded);
  if (loaded.length === 0)
    throw new Error('預載沒有在對話行程裡動作（沒有 loaded 記錄）：包不到，停下回報');
  let lost = false;
  const single: KillRecord[] = [];
  for (let i = 1; i <= KILLS && !lost; i++) {
    const rec = await killOnce(p, `single-${String(i)}`, true, boundPid);
    single.push(rec);
    log('kill', rec);
    results.push({ ...rec, label: `kill single-${String(i)}` });
    flush({ loaded });
    lost = rec.bindingLost;
  }
  const consecutive: KillRecord[][] = [];
  for (let r = 1; r <= CONSEC_ROUNDS && !lost; r++) {
    const round: KillRecord[] = [];
    for (let i = 1; i <= CONSEC_KILLS && !lost; i++) {
      const rec = await killOnce(p, `consec-${String(r)}-${String(i)}`, i === 1, boundPid);
      round.push(rec);
      log('kill', rec);
      results.push({ ...rec, label: `kill consec-${String(r)}-${String(i)}` });
      flush({ loaded });
      lost = rec.bindingLost;
    }
    consecutive.push(round);
  }
  await closeDownlink({ id, events, abort });
  const stopped = await stopArm(p);
  results.push({ label: 'hostkill-summary', single, consecutive, loaded, stopped });
  flush({ loaded });
}

log('start', { ARMS, N, R, T, W, MODE, loadavg: loadavg(), node: process.version });
try {
  if (MODE === 'hostkill') await hostKillMain();
  else
    for (let r = 1; r <= R; r++) {
      const laBefore = loadavg();
      const order = r % 2 === 0 ? [...ARMS].reverse() : [...ARMS];
      const arms: Partial<Record<Arm, ArmProc>> = {};
      for (const a of order) arms[a] = await startArm(a, r);
      const get = (a: Arm): ArmProc => {
        const p = arms[a];
        if (p === undefined) throw new Error(`第 ${r} 回合沒有 ${a}`);
        return p;
      };
      const links: Partial<Record<Arm, Downlink[]>> = {};
      const open: Json = {};
      for (const a of ARMS) {
        const p = get(a);
        const s0 = scanArm(p.pid, a);
        const t0 = performance.now();
        links[a] = await Promise.all(
          Array.from({ length: N }, async () => {
            const id = randomUUID();
            const abort = new AbortController();
            const events = await p.client.openEvents(id, { signal: abort.signal });
            return { id, events, abort };
          }),
        );
        open[a] = {
          wallMs: +(performance.now() - t0).toFixed(1),
          ...cpuBetween(s0, scanArm(p.pid, a)),
        };
      }
      const turns: Record<string, Json[]> = Object.fromEntries(ARMS.map((a) => [a, []]));
      const firstCall: Json = {};
      for (let k = 1; k <= W + T; k++) {
        const rot = (k + r) % ARMS.length;
        const turnOrder = [...ARMS.slice(rot), ...ARMS.slice(0, rot)];
        for (const a of turnOrder) {
          const text =
            k <= W
              ? `暖機 ${k}：請查三個系統並整理重點。`
              : `第 ${k - W} 輪：請查三個系統並整理重點。`;
          const p = get(a);
          const tr = await barrier(p, links[a] ?? [], text);
          if (k === 1) firstCall[a] = firstCallMs(p, Number(tr.at0));
          turns[a]?.push({ k, warm: k <= W, pos: turnOrder.indexOf(a), ...tr });
        }
      }
      const pool = Object.fromEntries(ARMS.map((a) => [a, poolMetrics(get(a), get(a).startedAt)]));
      const scans = Object.fromEntries(ARMS.map((a) => [a, scanArm(get(a).pid, a, true)]));
      const memAfter = Object.fromEntries(ARMS.map((a) => [a, census(scans[a] as Scan)]));
      const composition = Object.fromEntries(
        ARMS.flatMap((a) => {
          const o = observeComposition(
            a,
            [...(scans[a] as Scan).procs.values()].map((x) => x.cmd),
          );
          return o === undefined ? [] : [[a, o]];
        }),
      );
      for (const a of ARMS) for (const d of links[a] ?? []) await closeDownlink(d);
      const stopped: Json = {};
      for (const a of ARMS) stopped[a] = await stopArm(get(a));
      const mismatch = Object.entries(composition).flatMap(([a, o]) => {
        const why = compositionMismatch(o);
        return why === undefined ? [] : [`${a}：${why}`];
      });
      const row = {
        label: `round ${String(r)}`,
        round: r,
        order,
        laBefore,
        laAfter: loadavg(),
        startup: Object.fromEntries(
          ARMS.map((a) => [a, { readyMs: get(a).readyMs, ...get(a).startup }]),
        ),
        open,
        firstCall,
        pool,
        memAfter,
        composition,
        stopped,
        turns,
      };
      results.push(row);
      if (mismatch.length > 0) throw new Error(mismatch.join('；'));
      const med = (xs: number[]): number | undefined =>
        [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
      log(row.label, {
        laBefore,
        firstCall,
        medCpuPerTurn: Object.fromEntries(
          ARMS.map((a) => [
            a,
            med((turns[a] ?? []).filter((t) => t.warm !== true).map((t) => Number(t.cpuMs) / N)),
          ]),
        ),
        bad: ARMS.map(
          (a) =>
            (turns[a] ?? []).flatMap((t) => t.outcomes as string[]).filter((o) => o !== 'completed')
              .length,
        ),
      });
      flush();
    }
} catch (error) {
  log('ERROR', String((error as Error).stack ?? error).slice(0, 2000));
  results.push({ label: 'ERROR', error: String(error).slice(0, 500) });
}
flush({ done: true, unexpectedExits });
log('done', { llmStats, unexpectedExits: unexpectedExits.length });
llm.close();
process.exit(0);
