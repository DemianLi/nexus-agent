/**
 * 量測用的拋棄式測試（#4375），不合併：一台 stdio MCP server 快把記憶體吃完時，宿主來不來得及在核心 OOM 之前先收掉它。
 *
 * 要量下一批只改 {@link BATCHES}。在 GitHub 的 x64 測試機上跑（`CI`）；本機空跑設 `NEXUS_MEASURE_4375_DRY=1`，不設上限，數字不算結果。
 * 結果的每一行行首都是 `[4375]`。判準寫死在 {@link verdictOf}。
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { availableParallelism, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { createWireClient, emptyConversation, reduceConversation } from '@nexus/wire';
import type { AiEntry, WireClient } from '@nexus/wire';
import { expect, it } from 'vitest';

import { listenHttp, sseChunk } from './fake-openai.testkit.js';
import { fetchWithCookie, loginToServe } from './fixtures.js';
import { freePort } from './free-port.fixture.js';
import { liveModelPatch } from './log-derived-history.fixture.js';
import { COMPOSITION, percentile, SUPERVISOR } from './per-thread.fixture.js';

type Batch =
  | 'bench'
  | '1-single'
  | '2-many'
  | '3-interval'
  | '4-rate'
  | '5-busy-cpu'
  | '6-file-cache'
  | '7-four-threads'
  | 'ladder';

/**
 * 這一輪要跑哪些。各批的輪次按比例交錯，時間到就收，所以排在一起的批次會一起少跑。一批約多久（空跑推估，GitHub 上以實測為準）見 {@link plansOf}。
 */
const BATCHES: readonly Batch[] = ['bench', '1-single', '2-many'];
/** 主設定：檢查間隔與保留量。 */
const INTERVAL_MS = 20;
const RESERVE_MIB = 256;
/** 過了就不再開新的一輪，印已有的結果。整支測試的上限是 25 分。 */
const BUDGET_MS = Number(process.env['NEXUS_MEASURE_4375_BUDGET_S'] ?? 21 * 60) * 1000;
const TEST_TIMEOUT_MS = 25 * 60_000;

const DRY = process.env['NEXUS_MEASURE_4375_DRY'] === '1';
const DRY_ROUNDS = 1;
const LIMIT_MIB = 2048;
const SEGMENTS = 40;
const MIB = 1024 * 1024;
const CGROUP = `/sys/fs/cgroup/nexus4375-${String(process.pid)}`;
const CACHE_FILE = join(tmpdir(), `nexus-4375-cache-${String(process.pid)}`);
const HOG = fileURLToPath(new URL('./measure-4375-hog.mjs', import.meta.url));
const SERVE = fileURLToPath(new URL('../lib/serve.js', import.meta.url));
const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

type Probe = 'off' | 'direct' | 'ladder' | 'count';

interface Hog {
  readonly mode: 'eat' | 'many' | 'cache' | 'none';
  readonly rateMiBs?: number;
  readonly workers?: number;
}

interface Plan {
  readonly batch: Batch;
  /** 同一個情境裡的哪一檔（間隔、速度）；開與關要在同一檔比。 */
  readonly variant: string;
  readonly probe: Probe;
  readonly intervalMs: number;
  readonly hog: Hog;
  readonly segmentMs: number;
  readonly threads: number;
  readonly burners: number;
}

interface Process {
  readonly pid: number;
  readonly ppid: number;
  readonly pgrp: number;
  readonly state: string;
  readonly started: string;
  readonly rssMiB: number;
  readonly command: string;
}

type Json = Record<string, unknown>;

interface Result {
  readonly plan: Plan;
  readonly bad?: string;
  readonly oomKills: number;
  readonly deadConversations: number;
  readonly completed: number;
  readonly idleAlive: boolean;
  readonly leftovers: number;
  readonly hogDied: boolean;
  readonly peakRate: number;
  readonly peakUsed: number;
  readonly events: readonly Json[];
}

const say = (line: string): void => {
  process.stdout.write(`[4375] ${line}\n`);
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const shown = (event: Json | undefined, name: string): string =>
  event === undefined ? '無' : String(event[name]);
const round1 = (value: number): number => Math.round(value * 10) / 10;

async function until(what: string, limitMs: number, check: () => boolean): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${String(limitMs)} ms 內沒等到：${what}`);
    await sleep(20);
  }
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function sudo(script: string): void {
  const done = spawnSync('sudo', ['-n', 'sh', '-c', script], { encoding: 'utf8' });
  if (done.status !== 0) throw new Error(`sudo 失敗：${script}\n${done.stderr}`);
}

const field = (text: string, name: string): number =>
  Number(new RegExp(`^${name}:?\\s+(\\d+)`, 'mu').exec(text)?.[1] ?? 0);

const oomKills = (group = CGROUP): number => field(readText(`${group}/memory.events`), 'oom_kill');

/** 用量（MiB）：算法同探針。空跑時看整機。 */
function usage(): { current: number; used: number; file: number } {
  if (DRY) {
    const info = readText('/proc/meminfo');
    const used = (field(info, 'MemTotal') - field(info, 'MemAvailable')) / 1024;
    return { current: used, used, file: 0 };
  }
  const current = Number(readText(`${CGROUP}/memory.current`)) / MIB;
  const stat = readText(`${CGROUP}/memory.stat`);
  const cache = (field(stat, 'active_file') + field(stat, 'inactive_file')) / MIB;
  return { current, used: current - cache, file: field(stat, 'file') / MIB };
}

function processes(): Map<number, Process> {
  const found = new Map<number, Process>();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/u.test(name)) continue;
    const stat = readText(`/proc/${name}/stat`);
    if (stat === '') continue;
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const pid = Number(name);
    found.set(pid, {
      pid,
      state: fields[0] ?? '',
      ppid: Number(fields[1]),
      pgrp: Number(fields[2]),
      started: fields[19] ?? '',
      rssMiB: (Number(fields[21]) * 4096) / MIB,
      command: readText(`/proc/${name}/cmdline`).replaceAll('\0', ' '),
    });
  }
  return found;
}

function descendants(root: number, table: Map<number, Process>): Process[] {
  const out: Process[] = [];
  const queue = [root];
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    for (const item of table.values()) {
      if (item.ppid !== at) continue;
      out.push(item);
      queue.push(item.pid);
    }
  }
  return out;
}

const same = (item: Process, table: Map<number, Process>): boolean => {
  const now = table.get(item.pid);
  return now !== undefined && now.started === item.started && now.state !== 'Z';
};

/** 只讀自己那一個 `stat`：每 50 ms 看一次，不能為了它掃整個 `/proc`。 */
const alive = (item: Process): boolean => {
  const stat = readText(`/proc/${String(item.pid)}/stat`);
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return stat !== '' && fields[19] === item.started && fields[0] !== 'Z';
};

const adjOf = (pid: number): number => Number(readText(`/proc/${String(pid)}/oom_score_adj`));

/** 主執行緒以外的也算：每條執行緒的 `schedstat` 第一格是跑過的奈秒數。 */
function cpuMs(pid: number): number {
  let total = 0;
  for (const tid of readdirSync(`/proc/${String(pid)}/task`)) {
    total += Number(readText(`/proc/${String(pid)}/task/${tid}/schedstat`).split(' ')[0]) / 1e6;
  }
  return total;
}

/** 起一個停在 `read` 的 shell，搬進 cgroup 之後才換成目標程式：子孫一出生就在裡面。 */
async function spawnInside(
  command: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<ChildProcess> {
  const child = spawn('/bin/sh', ['-c', 'read -r _; exec "$@" </dev/null', 'sh', ...command], {
    ...options,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  if (!DRY) sudo(`echo ${String(child.pid)} > ${CGROUP}/cgroup.procs`);
  child.stdin?.end('\n');
  return child;
}

/** 不過就丟錯讓測試紅，不換別的方法。 */
async function prepareMachine(work: string): Promise<void> {
  const controllers = readText('/sys/fs/cgroup/cgroup.controllers').trim();
  const kind = spawnSync('stat', ['-fc', '%T', '/sys/fs/cgroup'], { encoding: 'utf8' });
  const kernel = spawnSync('uname', ['-r'], { encoding: 'utf8' }).stdout.trim();
  say(
    `環境 uname=${kernel} cpus=${String(availableParallelism())} mem_mib=${String(Math.round(totalmem() / MIB))} ` +
      `cgroup_fs=${kind.stdout.trim()} controllers="${controllers}" own_oom_score_adj=${String(adjOf(process.pid))} ` +
      `thp="${readText('/sys/kernel/mm/transparent_hugepage/enabled').trim()}" node=${process.version} dry=${String(DRY)}`,
  );
  if (DRY) return;
  if (kind.stdout.trim() !== 'cgroup2fs') throw new Error('缺：/sys/fs/cgroup 不是 cgroup2fs');
  if (!controllers.split(' ').includes('memory'))
    throw new Error('缺：cgroup v2 沒有 memory 控制器');
  sudo(
    `grep -qw memory /sys/fs/cgroup/cgroup.subtree_control || echo +memory > /sys/fs/cgroup/cgroup.subtree_control; ` +
      `mkdir ${CGROUP} && echo ${String(LIMIT_MIB * MIB)} > ${CGROUP}/memory.max && ` +
      `if [ -e ${CGROUP}/memory.swap.max ]; then echo 0 > ${CGROUP}/memory.swap.max; fi`,
  );
  const max = readText(`${CGROUP}/memory.max`).trim();
  const swap = readText(`${CGROUP}/memory.swap.max`).trim();
  if (Number(max) !== LIMIT_MIB * MIB) throw new Error(`缺：memory.max 設不進去（${max}）`);
  if (swap !== '0' && field(readText('/proc/meminfo'), 'SwapTotal') > 0) {
    throw new Error(`缺：memory.swap.max 設不進去（${swap}）`);
  }
  const eater = await spawnInside(
    [
      process.execPath,
      '-e',
      'const h=[];for(let i=0;i<256;i++)h.push(Buffer.allocUnsafeSlow(16*1048576).fill(1))',
    ],
    { cwd: work, env: { PATH: process.env['PATH'] ?? '' } },
  );
  const signal = await new Promise((resolve) => {
    eater.once('exit', (_code, by) => resolve(by));
  });
  const kills = oomKills();
  say(
    `前提 memory.max=${max} swap.max=${swap} 吃記憶體的小程式結束於=${String(signal)} oom_kill=${String(kills)}`,
  );
  if (kills < 1) throw new Error('缺：2 GiB 的 cgroup 裡吃滿記憶體，oom_kill 沒有加');
}

/** 裡面的行程都走了才刪得掉；刪不掉只印出來，不蓋掉已有的結果。 */
async function removeCgroup(): Promise<void> {
  const inside = (): number[] =>
    readText(`${CGROUP}/cgroup.procs`).split('\n').filter(Boolean).map(Number);
  try {
    for (const pid of inside()) signalPid(pid, 'SIGKILL');
    await until('cgroup 空了', 5000, () => inside().length === 0);
    sudo(`rmdir ${CGROUP}`);
  } catch (error) {
    say(`cgroup 沒清掉：${String(error).replaceAll('\n', ' ⏎ ')}`);
  }
}

const DROP_SCRIPT = `
import os, sys
seen = 0
def drop(path):
    global seen
    try:
        fd = os.open(path, os.O_RDONLY)
        os.fsync(fd)
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
        os.close(fd)
        seen += 1
    except OSError:
        pass
drop(sys.argv[1])
for root in sys.argv[2:]:
    for base, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in ('deps', 'build', 'incremental', '.git')]
        for name in files:
            if name.endswith(('.js', '.cjs', '.mjs', '.json', '.node')) or name.startswith('nexus-'):
                drop(os.path.join(base, name))
print(seen)
`;

/** 把一個檔與幾個目錄裡的程式檔的頁快取丟掉，回丟了幾個檔。 */
function dropFromCache(file: string, ...roots: string[]): string {
  const done = spawnSync('python3', ['-I', '-c', DROP_SCRIPT, file, ...roots], {
    encoding: 'utf8',
  });
  if (done.status !== 0) throw new Error(`頁快取丟不掉：${done.stderr}`);
  return done.stdout.trim();
}

/**
 * serve 用自己那份 node，並把它、Rust 執行檔、`lib` 與相依的頁快取先丟掉：之後由 serve 讀進來，算在 2 GiB 裡、壓力大時會被回收，跟真的容器一樣。
 * 不用 root；丟不掉的（別人正映射著）留著。
 */
function privateNode(work: string): string {
  const node = join(work, 'node');
  copyFileSync(process.execPath, node);
  const dropped = dropFromCache(
    node,
    dirname(SUPERVISOR ?? ''),
    join(REPO, 'harness'),
    join(REPO, 'node_modules'),
  );
  say(`頁快取 丟掉的檔數=${dropped}`);
  return node;
}

/** 假模型：主呼叫逐段回 `[[k]]`，每段隔 `segmentMs`；標題這類輔助呼叫立刻回。 */
async function fakeModel(
  segmentMs: () => number,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = await listenHttp((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tools?: unknown[] };
      const total = (body.tools?.length ?? 0) > 0 ? SEGMENTS : 1;
      const id = `chatcmpl-${Math.random().toString(36).slice(2)}`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      let at = 0;
      const step = (): void => {
        if (response.destroyed) return;
        const delta = { ...(at === 0 && { role: 'assistant' }), content: `[[${String(at)}]] ` };
        response.write(sseChunk({ id }, { choices: [{ index: 0, delta }] }));
        at += 1;
        if (at < total) {
          setTimeout(step, segmentMs());
          return;
        }
        response.write(
          sseChunk({ id }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        );
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        response.write(sseChunk({ id }, { choices: [], usage }));
        response.end('data: [DONE]\n\n');
      };
      step();
    });
  });
  return { baseUrl: server.baseUrl, close: () => server.close({ closeAllConnections: true }) };
}

interface Stream {
  segments: number;
  completed: boolean;
  ended: boolean;
  error?: string;
}

/** 開一條對話、送一句話，邊收邊數段數；下行斷了或失敗都記在回傳的物件上，不丟。 */
async function openStream(client: WireClient, thread: string): Promise<Stream> {
  const stream: Stream = { segments: 0, completed: false, ended: false };
  const events = await client.openEvents(thread);
  const reply = await client.runStart(thread, '開始');
  if (reply.type === 'error') throw new Error(`送不進去：${JSON.stringify(reply)}`);
  void (async () => {
    let state = emptyConversation();
    for await (const event of events) {
      state = reduceConversation(state, event);
      const text = state.entries
        .filter((entry): entry is AiEntry => entry.kind === 'ai')
        .map((entry) => entry.text)
        .join('');
      stream.segments = Math.max(stream.segments, new Set(text.match(/\[\[\d+\]\]/gu)).size);
      const data = event.params.data as { event?: unknown; graph_name?: unknown } | null;
      if (
        event.method === 'lifecycle' &&
        event.params.namespace.length === 0 &&
        data?.graph_name === 'root' &&
        (data.event === 'completed' || data.event === 'failed')
      ) {
        stream.completed = data.event === 'completed' && stream.segments === SEGMENTS;
        break;
      }
    }
  })()
    .catch((error: unknown) => {
      stream.error = error instanceof Error ? error.message : String(error);
    })
    .finally(() => {
      stream.ended = true;
    });
  return stream;
}

interface Served {
  readonly pid: number;
  readonly measure: string;
  readonly client: WireClient;
  readonly stop: () => Promise<number>;
  readonly control: (mode: string, plan?: Partial<Plan>, reserveMiB?: number) => void;
  readonly events: () => Json[];
  readonly role: (name: string) => Process[];
  readonly log: () => string;
}

async function startServe(
  node: string,
  baseUrl: string,
  plan: Plan,
  reserve: number,
): Promise<Served> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-4375-'));
  const measure = join(dir, 'measure');
  const home = join(dir, 'home', 'harness-home');
  mkdirSync(measure);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const server = (role: string): string => {
    const connection = { transport: 'stdio', command: node, args: [HOG, role, measure] };
    return `    - id: mcp-${role}\n      name: '@nexus/plugin-mcp'\n      config: ${JSON.stringify({ serverName: role, connection })}\n`;
  };
  const rows =
    `- id: process-model\n  config:\n    mode: per-thread\n    supervisorBinary: ${String(SUPERVISOR)}\n    composition: true\n` +
    `- insert:\n${server('hog')}${server('idle')}`;
  const patch = join(dir, 'patch.yml');
  writeFileSync(patch, liveModelPatch(baseUrl, rows));
  let seq = 0;
  const control: Served['control'] = (mode, next = {}, reserveMiB = reserve) => {
    seq += 1;
    const kill = next.probe ?? 'off';
    writeFileSync(
      join(measure, 'control'),
      `seq=${String(seq)}\nmode=${mode}\nkill=${kill}\ninterval_ms=${String(next.intervalMs ?? INTERVAL_MS)}\nreserve_mib=${String(Math.round(reserveMiB))}\n`,
    );
  };
  control(plan.probe === 'off' ? 'off' : 'watch', plan);

  const port = await freePort();
  const child = await spawnInside(
    [node, SERVE, '--port', String(port), '--patch', patch, '--live'],
    {
      cwd: dir,
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: join(dir, 'home'),
        NEXUS_AGENT_HOME: home,
        NVIDIA_API_KEY: 'nvapi-fake-for-measure',
        NEXUS_MEASURE_4375: measure,
      },
    },
  );
  const pid = child.pid;
  if (pid === undefined) throw new Error('serve 沒有 pid');
  let log = '';
  const keep = (chunk: Buffer): void => void (log += chunk.toString('utf8'));
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));

  const tree = (): Process[] => descendants(pid, processes());
  const stop = async (): Promise<number> => {
    const seen = tree();
    signalPid(pid, 'SIGTERM');
    await Promise.race([exited, sleep(8000)]);
    await sleep(100);
    const table = processes();
    const inside = DRY
      ? []
      : readText(`${CGROUP}/cgroup.procs`).split('\n').filter(Boolean).map(Number);
    const left = new Set([
      ...seen.filter((item) => same(item, table)).map((item) => item.pid),
      ...inside,
    ]);
    if (child.exitCode === null && child.signalCode === null) left.add(pid);
    for (const item of left) signalPid(item, 'SIGKILL');
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    return left.size;
  };
  try {
    const url = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+)\//u;
    await until('serve 印出網址', 40_000, () => url.test(log) || child.exitCode !== null);
    const origin = url.exec(log)?.[1];
    if (origin === undefined) throw new Error('serve 沒起來');
    await until('兩台 MCP server 都起來', 20_000, () =>
      ['hog', 'idle'].every((role) => existsSync(join(measure, `${role}.pid`))),
    );
    const cookie = await loginToServe({ url: origin, home }, { fresh: true });
    const client = createWireClient({ baseUrl: origin, fetch: fetchWithCookie(cookie) });
    return {
      pid,
      measure,
      client,
      stop,
      control,
      log: () => log,
      role: (name) => tree().filter((item) => item.command.includes(name)),
      events: () =>
        readText(join(measure, 'probe.jsonl'))
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Json),
    };
  } catch (error) {
    await stop();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${log.slice(-1500)}`,
      {
        cause: error,
      },
    );
  }
}

const pidIn = (served: Served, role: string): number =>
  Number(readText(join(served.measure, `${role}.pid`)));

/** 2 GiB 裡吃到爆的量；空跑沒有上限，只吃到保證觸發。 */
function fire(served: Served, hog: Hog, capMiB = DRY ? 900 : 4096): void {
  const plan = {
    mode: hog.mode,
    rateMiBs: hog.rateMiBs ?? 0,
    workers: hog.workers ?? 1,
    capMiB,
    children: DRY ? 24 : 30,
    childBufferMiB: 44,
    file: CACHE_FILE,
  };
  writeFileSync(join(served.measure, 'hog.json'), JSON.stringify(plan));
  signalPid(pidIn(served, 'hog'), 'SIGUSR2');
}

const reserveNow = (): number =>
  DRY ? field(readText('/proc/meminfo'), 'MemAvailable') / 1024 - 500 - 900 : RESERVE_MIB;

async function runRound(node: string, plan: Plan): Promise<Result> {
  const empty = { oomKills: 0, deadConversations: 0, completed: 0, idleAlive: false, leftovers: 0 };
  let segmentMs = plan.segmentMs;
  const model = await fakeModel(() => segmentMs);
  const burners = Array.from({ length: plan.burners }, () =>
    spawn(process.execPath, ['-e', 'for(;;);'], { stdio: 'ignore' }),
  );
  if (plan.hog.mode === 'cache') dropFromCache(CACHE_FILE);
  const oomBefore = DRY ? 0 : oomKills();
  let served: Served | undefined;
  try {
    served = await startServe(node, model.baseUrl, plan, reserveNow());
    const { client } = served;
    const streams = await Promise.all(
      Array.from({ length: plan.threads }, (_, n) => openStream(client, `thread-${String(n)}`)),
    );
    await until('每條對話都在串流', 30_000, () => streams.every((stream) => stream.segments >= 2));

    const before = processes();
    const hogPid = pidIn(served, 'hog');
    const idle = before.get(pidIn(served, 'idle'));
    const conversations = served.role('conversation-process');
    const host = served.role('nexus-host')[0];
    const others = served
      .role('')
      .filter((item) => !conversations.includes(item) && item.pgrp !== hogPid);
    const adjs = [...conversations.map((item) => item.pid), hogPid, idle?.pid ?? 0].map(adjOf);
    if (idle === undefined || host === undefined || conversations.length < plan.threads) {
      throw new Error(
        `開跑前少了行程：對話 ${String(conversations.length)}、宿主 ${String(host?.pid)}`,
      );
    }
    if (!adjs.every((adj) => adj === 800))
      throw new Error(`oom_score_adj 不是 800：${adjs.join(',')}`);
    if (streams.some((stream) => stream.ended)) throw new Error('開跑前串流就結束了');

    const start = usage();
    const curve: { at: number; used: number; current: number }[] = [];
    const sample = (): void => {
      const { used, current } = usage();
      curve.push({ at: performance.now(), used, current });
    };
    const sampler = setInterval(sample, 50);
    const fired = Date.now();
    if (plan.hog.mode !== 'none') fire(served, plan.hog);
    const deadline = fired + SEGMENTS * plan.segmentMs + 15_000;
    let sawDeath = 0;
    while (!streams.every((stream) => stream.ended) && Date.now() < deadline) {
      await sleep(50);
      if (sawDeath === 0 && !conversations.every(alive)) sawDeath = Date.now();
      if (sawDeath !== 0 && Date.now() - sawDeath > 3000 && streams.some((stream) => stream.ended))
        break;
      if (sawDeath !== 0) segmentMs = Math.min(segmentMs, 60);
    }
    clearInterval(sampler);
    sample();
    await sleep(300);
    const after = processes();
    const grown = curve.flatMap((point, at) => {
      const last = curve[at - 1];
      return last === undefined
        ? []
        : [((point.current - last.current) / (point.at - last.at)) * 1000];
    });
    const dead = conversations.filter((item) => !same(item, after));
    const deadOthers = others.filter((item) => !same(item, after));
    const leftovers = [...after.values()].filter(
      (item) => item.pgrp === hogPid && item.state !== 'Z',
    );
    const hogBefore = before.get(hogPid);
    const hogDied = hogBefore === undefined || !same(hogBefore, after);
    const kills = DRY ? 0 : oomKills() - oomBefore;
    served.control('off');
    if (plan.probe !== 'off') {
      const probe = served;
      await until('探針收尾', 9000, () =>
        probe.events().some((event) => event['ev'] === 'watched'),
      );
    }
    const events = served.events();
    const evicted = events.find((event) => event['ev'] === 'evict');
    const watched = events.find((event) => event['ev'] === 'watched');
    const result: Result = {
      plan,
      oomKills: kills,
      deadConversations: dead.length,
      completed: streams.filter((stream) => stream.completed).length,
      idleAlive: same(idle, after),
      leftovers: hogDied ? leftovers.length : 0,
      hogDied,
      peakRate: Math.max(0, ...grown),
      peakUsed: Math.max(...curve.map((point) => point.used)),
      events,
    };
    const swept = await served.stop();
    served = undefined;
    say(
      `輪 ${plan.batch}/${plan.variant} probe=${plan.probe} interval=${String(plan.intervalMs)} ` +
        `oom_kill=+${String(result.oomKills)} 對話死(含預熱)=${String(dead.length)}/${String(conversations.length)} ` +
        `串流=${streams.map((stream) => `${String(stream.segments)}/${String(SEGMENTS)}${stream.completed ? '' : `(${stream.error ?? '沒收尾'})`}`).join(',')} ` +
        `閒置server=${result.idleAlive ? '在' : '死'} hog死=${String(hogDied)} 殘留=${String(result.leftovers)} ` +
        `其他死=${deadOthers.map((item) => item.command.split(' ').slice(0, 2).join(' ').replace(/\S*\//gu, '')).join('|') || '無'} ` +
        `開跑用量=${String(round1(start.used))} 檔案快取=${String(round1(start.file))} 尖峰用量=${String(round1(result.peakUsed))} ` +
        `尖峰速度=${String(Math.round(result.peakRate))}MiB/s 對話RSS=${conversations.map((item) => String(Math.round(item.rssMiB))).join(',')} ` +
        `觸發用量=${shown(evicted, 'used_mib')} 觸發剩餘=${shown(evicted, 'free_mib')} 送出時剩餘=${shown(evicted, 'free_at_sent_mib')} ` +
        `受害組=${shown(evicted, 'victim_mib')}MiB/${shown(evicted, 'victim_procs')}個 掃描us=${shown(evicted, 'scan_us')} ` +
        `決定到送出us=${shown(evicted, 'decided_to_sent_us')} 看到到送出us=${shown(evicted, 'seen_to_sent_us')} ` +
        `送出到降下ms=${shown(evicted, 'sent_to_dropped_ms')} 放掉=${shown(evicted, 'released_mib')}MiB 送出到降一半ms=${shown(evicted, 'sent_to_half_ms')} 送出到回到保留量以上ms=${shown(evicted, 'sent_to_safe_ms')} 最低剩餘=${shown(watched, 'lowest_free_mib')} 收了=${shown(watched, 'evictions')}次 略過=${shown(watched, 'skipped')} ` +
        `發動到觸發ms=${evicted === undefined ? '無' : String(Math.round(Number(evicted['at']) - fired))} 停機後強收=${String(swept)}`,
    );
    for (const event of events) {
      if (event['ev'] !== 'start') say(`raw ${JSON.stringify(event)}`);
    }
    return result;
  } catch (error) {
    const bad = error instanceof Error ? error.message : String(error);
    const kills = DRY ? 0 : oomKills() - oomBefore;
    say(
      `輪 ${plan.batch}/${plan.variant} probe=${plan.probe} 失敗 oom_kill=+${String(kills)}：${bad.replaceAll('\n', ' ⏎ ')}`,
    );
    return {
      ...empty,
      oomKills: kills,
      plan,
      bad,
      hogDied: false,
      peakRate: 0,
      peakUsed: 0,
      events: [],
    };
  } finally {
    await served?.stop();
    for (const burner of burners) burner.kill('SIGKILL');
    await model.close();
  }
}

/** 時間拆段與閒置 CPU：閒置一份、快滿一份（吃到剩 40 MiB 停住）。 */
async function runBench(node: string): Promise<void> {
  const plan: Plan = {
    batch: 'bench',
    variant: 'bench',
    probe: 'off',
    intervalMs: INTERVAL_MS,
    hog: { mode: 'eat' },
    segmentMs: 100,
    threads: 2,
    burners: 0,
  };
  const model = await fakeModel(() => 10);
  const served = await startServe(node, model.baseUrl, plan, 0);
  try {
    const streams = await Promise.all(
      ['a', 'b'].map((name) => openStream(served.client, `thread-${name}`)),
    );
    await until('兩條對話講完', 30_000, () => streams.every((stream) => stream.ended));
    const host = served.role('nexus-host')[0];
    if (host === undefined) throw new Error('找不到宿主');
    const wait = async (ev: string): Promise<Json> => {
      const seen = served.events().filter((event) => event['ev'] === ev).length;
      await until(
        `探針寫出 ${ev}`,
        40_000,
        () => served.events().filter((event) => event['ev'] === ev).length > seen,
      );
      return (
        served
          .events()
          .filter((event) => event['ev'] === ev)
          .at(-1) ?? {}
      );
    };
    const hostCpu = async (label: string): Promise<void> => {
      await sleep(500);
      const [from, at] = [cpuMs(host.pid), performance.now()];
      await sleep(5000);
      const percent = ((cpuMs(host.pid) - from) / (performance.now() - at)) * 100;
      say(`閒置CPU ${label} 整個宿主=${percent.toFixed(3)}%（一顆核心的百分比）`);
    };
    await hostCpu('探針關');
    for (const intervalMs of [10, 20, 50]) {
      served.control('watch', { probe: 'count', intervalMs }, 0);
      await hostCpu(`探針開 間隔=${String(intervalMs)}ms`);
      const done = wait('watched');
      served.control('off');
      say(`閒置CPU 間隔=${String(intervalMs)}ms 探針執行緒自己 ${JSON.stringify(await done)}`);
    }
    let done = wait('bench');
    served.control('bench');
    say(`時間 閒置 ${JSON.stringify(await done)}`);
    const free = LIMIT_MIB - usage().used;
    fire(served, { mode: 'eat' }, DRY ? 900 : Math.max(0, free - 40));
    await sleep(3000);
    const full = usage();
    done = wait('bench');
    served.control('bench');
    say(
      `時間 快滿 current=${String(round1(full.current))} used=${String(round1(full.used))} ${JSON.stringify(await done)}`,
    );
  } finally {
    await served.stop();
    await model.close();
  }
}

/** 一批要跑哪幾種、各幾輪。空跑每種一輪。 */
function plansOf(batch: Batch): { plan: Plan; rounds: number }[] {
  const base: Plan = {
    batch,
    variant: '全速',
    probe: 'direct',
    intervalMs: INTERVAL_MS,
    hog: { mode: 'eat' },
    segmentMs: 120,
    threads: 2,
    burners: 0,
  };
  const pair = (rounds: number, change: Partial<Plan>): { plan: Plan; rounds: number }[] =>
    (['direct', 'off'] as const).map((probe) => ({ plan: { ...base, ...change, probe }, rounds }));
  switch (batch) {
    case 'bench':
      return [];
    case '1-single':
      return pair(30, {});
    case '2-many':
      return pair(10, { hog: { mode: 'many' }, variant: '小行程' });
    case '3-interval':
      return [10, 20, 50]
        .filter((intervalMs) => intervalMs !== INTERVAL_MS)
        .flatMap((intervalMs) => pair(10, { intervalMs, variant: `間隔${String(intervalMs)}` }));
    case '4-rate':
      return [
        ...[100, 250, 500, 1000, 2000].map((rateMiBs) => ({ mode: 'eat' as const, rateMiBs })),
        { mode: 'eat' as const, workers: 2 },
        { mode: 'eat' as const, workers: 4 },
      ].flatMap((hog) =>
        pair(5, {
          hog,
          variant:
            'rateMiBs' in hog ? `${String(hog.rateMiBs)}MiB/s` : `全速${String(hog.workers)}執行緒`,
          // 慢的要吃到滿（約 1.2 GiB）之後還在串流。
          segmentMs: 'rateMiBs' in hog ? 100 + (1300 / hog.rateMiBs / SEGMENTS) * 1000 : 120,
        }),
      );
    case '5-busy-cpu':
      return pair(10, { burners: availableParallelism(), variant: 'CPU滿', segmentMs: 250 });
    case '6-file-cache':
      return pair(5, { hog: { mode: 'cache' }, variant: '檔案快取', segmentMs: 250 });
    case '7-four-threads':
      return [
        {
          plan: { ...base, probe: 'count', hog: { mode: 'none' }, threads: 4, variant: '四條對話' },
          rounds: 5,
        },
      ];
    case 'ladder':
      return [
        { plan: { ...base, probe: 'ladder', variant: '現有收法', segmentMs: 250 }, rounds: 6 },
        { plan: { ...base, probe: 'off', variant: '現有收法', segmentMs: 250 }, rounds: 6 },
      ];
  }
}

/** 每種按自己的輪數平均攤開，開與關、各批之間交錯。 */
function schedule(batches: readonly Batch[]): Plan[] {
  return batches
    .flatMap(plansOf)
    .flatMap(({ plan, rounds: asked }) => {
      const rounds = DRY ? DRY_ROUNDS : asked;
      return Array.from({ length: rounds }, (_, n) => ({
        plan,
        // 同一輪次的開、關誰先，逐輪輪流。
        at: (n + 0.5) / rounds + ((plan.probe === 'off') === (n % 2 === 0) ? 1e-6 : 0),
      }));
    })
    .sort((a, b) => a.at - b.at)
    .map(({ plan }) => plan);
}

const clean = (result: Result): boolean =>
  result.bad === undefined &&
  result.oomKills === 0 &&
  result.deadConversations === 0 &&
  result.completed === result.plan.threads &&
  result.idleAlive &&
  result.leftovers === 0;

/** 開跑前就寫死的判準（#4375）。起不來的輪次也算沒過，不重跑。 */
function verdictOf(on: readonly Result[], off: readonly Result[]): string {
  if (on.length > 0 && on.every((result) => result.plan.probe === 'count')) {
    const watched = on
      .flatMap((result) => result.events)
      .filter((event) => event['ev'] === 'watched');
    const below = watched.filter((event) => Number(event['below']) > 0).length;
    return `平常用量低於保留量的輪次 ${String(below)}/${String(on.length)}`;
  }
  if (on.length === 0 || off.length === 0) return '沒有結論（開或關少了一邊）';
  const { batch, probe } = on[0]!.plan;
  const evictions = on
    .flatMap((result) => result.events)
    .filter((event) => event['ev'] === 'evict').length;
  if (batch === '6-file-cache')
    return evictions === 0 && on.every(clean) ? '沒有誤觸發' : '誤觸發或有輪次失敗';
  const oomed = off.filter((result) => result.oomKills > 0).length;
  if (oomed === 0) return '沒有結論（關著時沒有 OOM）';
  const passed = on.filter(clean).length;
  const note =
    oomed < off.length ? `；關著時只有 ${String(oomed)}/${String(off.length)} 輪 OOM` : '';
  const verdict = passed === on.length ? '來得及' : '來不及';
  return `${verdict}（${probe} ${String(passed)}/${String(on.length)} 輪全過${note}）`;
}

function report(results: readonly Result[], planned: number): void {
  say(
    `總表 已跑 ${String(results.length)}/${String(planned)} 輪，間隔=${String(INTERVAL_MS)}ms 保留量=${String(RESERVE_MIB)}MiB`,
  );
  say(
    '總表 | 情境 | 探針 | 輪數 | 起不來 | 有OOM的輪 | oom_kill合計 | 對話死的輪 | 串流全跑完的輪 | 閒置server死的輪 | 有殘留的輪 | hog死的輪 |',
  );
  const groups = new Map<string, Result[]>();
  for (const result of results) {
    const key = `${result.plan.batch}/${result.plan.variant}`;
    groups.set(key, [...(groups.get(key) ?? []), result]);
  }
  for (const [key, all] of groups) {
    for (const probe of ['direct', 'ladder', 'count', 'off'] as const) {
      const rows = all.filter((result) => result.plan.probe === probe);
      if (rows.length === 0) continue;
      const ran = rows.filter((result) => result.bad === undefined);
      const count = (test: (result: Result) => boolean): string => String(ran.filter(test).length);
      const cells = [
        key,
        probe,
        String(rows.length),
        String(rows.length - ran.length),
        String(rows.filter((result) => result.oomKills > 0).length),
        String(rows.reduce((sum, result) => sum + result.oomKills, 0)),
        count((result) => result.deadConversations > 0),
        count((result) => result.completed === result.plan.threads),
        count((result) => !result.idleAlive),
        count((result) => result.leftovers > 0),
        count((result) => result.hogDied),
      ];
      say(`總表 | ${cells.join(' | ')} |`);
      const spread = (label: string, values: readonly number[]): string =>
        values.length === 0
          ? `${label}=無`
          : `${label}=${String(round1(percentile(values, 50)))}/${String(round1(percentile(values, 99)))}/${String(round1(Math.max(...values)))}`;
      const from = (ev: string, name: string): number[] =>
        ran
          .flatMap((result) => result.events)
          .filter((event) => event['ev'] === ev && typeof event[name] === 'number')
          .map((event) => Number(event[name]));
      const free = from('watched', 'lowest_free_mib');
      say(
        `分布 ${key} ${probe} p50/p99/最大 ` +
          [
            spread(
              '尖峰速度MiB/s',
              ran.map((result) => result.peakRate),
            ),
            spread(
              '尖峰用量MiB',
              ran.map((result) => result.peakUsed),
            ),
            spread('觸發用量MiB', from('evict', 'used_mib')),
            spread('掃描us', from('evict', 'scan_us')),
            spread('決定到送出us', from('evict', 'decided_to_sent_us')),
            spread('看到到送出us', from('evict', 'seen_to_sent_us')),
            spread('送出到降下ms', from('evict', 'sent_to_dropped_ms')),
            spread('送出到回到保留量以上ms', from('evict', 'sent_to_safe_ms')),
            spread('stat落後最大MiB', from('ring', 'lag_max_mib')),
            `最低剩餘MiB=${free.length === 0 ? '無' : String(Math.min(...free))}`,
            `沒降下來的次數=${String(ran.flatMap((result) => result.events).filter((event) => event['ev'] === 'evict' && event['sent_to_dropped_ms'] === null).length)}`,
          ].join(' '),
      );
    }
    const off = all.filter((result) => result.plan.probe === 'off');
    const on = all.filter((result) => result.plan.probe !== 'off');
    say(`判定 ${key}：${DRY ? '空跑，不算結果' : verdictOf(on, off)}`);
  }
}

const enabled =
  SUPERVISOR !== undefined &&
  COMPOSITION !== undefined &&
  (DRY || (process.env['CI'] !== undefined && process.arch === 'x64'));

it.skipIf(!enabled)(
  '#4375 量測：宿主先收吃滿記憶體的 MCP server',
  async () => {
    const began = Date.now();
    const work = await mkdtemp(join(tmpdir(), 'nexus-4375-work-'));
    const asked = process.env['NEXUS_MEASURE_4375_BATCHES'];
    const batches = asked !== undefined ? (asked.split(',') as Batch[]) : BATCHES;
    const plans = schedule(batches);
    const results: Result[] = [];
    try {
      await prepareMachine(work);
      const node = privateNode(work);
      if (batches.includes('6-file-cache')) {
        const made = spawnSync('dd', [
          'if=/dev/zero',
          `of=${CACHE_FILE}`,
          'bs=1M',
          `count=${DRY ? '256' : '3072'}`,
          'conv=fsync',
        ]);
        if (made.status !== 0) throw new Error('建不出檔案快取用的大檔');
      }
      say(`計畫 ${batches.join(',')} 共 ${String(plans.length)} 輪`);
      if (batches.includes('bench')) {
        await runBench(node).catch((error: unknown) => {
          say(`時間拆段失敗：${String(error).replaceAll('\n', ' ⏎ ')}`);
        });
      }
      for (const plan of plans) {
        if (Date.now() - began > BUDGET_MS) {
          say('時間到，後面的輪次不跑');
          break;
        }
        results.push(await runRound(node, plan));
      }
    } finally {
      report(results, plans.length);
      if (!DRY && existsSync(CGROUP)) await removeCgroup();
      await rm(CACHE_FILE, { force: true });
      await rm(work, { recursive: true, force: true });
      say(
        `結束 花了 ${String(Math.round((Date.now() - began) / 1000))} 秒，cgroup 還在=${String(existsSync(CGROUP))}`,
      );
    }
    expect(results.some((result) => result.bad === undefined)).toBe(true);
  },
  TEST_TIMEOUT_MS,
);
