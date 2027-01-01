import type { ChildProcess, ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

export type Arm = 'single' | 'per-thread' | 'per-thread-composition';
export const ARMS: readonly Arm[] = ['single', 'per-thread', 'per-thread-composition'];

/** 那一臂起哪支入口（接旗標之前）。`single` 走行程內單一 server 的測試入口。 */
export function serveEntryArgv(arm: Arm): string[] {
  return arm === 'single' ? ['lib/serve-in-process.js'] : ['lib/serve.js'];
}

/** 那一臂接在後面的行程模型旗標。 */
export function processModelArgv(arm: Arm): string[] {
  return arm === 'single' ? [] : ['--process-model', 'per-thread'];
}

export function processModelPatch(arm: Arm): string {
  if (arm === 'single') return '';
  return `- id: process-model
  config:
    mode: per-thread
    composition: ${String(arm === 'per-thread-composition')}
`;
}

export function argvHas(cmd: string, flag: string, value?: string): boolean {
  const argv = cmd.split(' ');
  return argv.some((a, i) => a === flag && (value === undefined || argv[i + 1] === value));
}

export interface CompositionObserved {
  readonly requested: boolean;
  readonly supervisorFlag: boolean;
  readonly compositionProcs: number;
  readonly leaves: number;
  readonly leavesWithPairSocket: number;
}

export function observeComposition(
  arm: Arm,
  cmds: readonly string[],
): CompositionObserved | undefined {
  if (arm === 'single') return undefined;
  const leaves = cmds.filter((c) => roleOf(c) === 'conversation');
  return {
    requested: arm === 'per-thread-composition',
    supervisorFlag: cmds.some((c) => roleOf(c) === 'supervisor' && argvHas(c, '--composition')),
    compositionProcs: cmds.filter((c) => roleOf(c) === 'composition').length,
    leaves: leaves.length,
    leavesWithPairSocket: leaves.filter((c) => argvHas(c, '--pair-socket')).length,
  };
}

export function compositionMismatch(o: CompositionObserved): string | undefined {
  const on =
    o.supervisorFlag &&
    o.compositionProcs > 0 &&
    o.leaves > 0 &&
    o.leavesWithPairSocket === o.leaves;
  const off = !o.supervisorFlag && o.compositionProcs === 0 && o.leavesWithPairSocket === 0;
  if (o.requested ? on : off) return undefined;
  return `組合模式要求 ${String(o.requested)}，觀測到 ${JSON.stringify(o)}`;
}

export function assertCompositions(
  observed: Readonly<Partial<Record<Arm, CompositionObserved | undefined>>>,
): void {
  const why = Object.entries(observed).flatMap(([arm, o]) => {
    const m = o === undefined ? undefined : compositionMismatch(o);
    return m === undefined ? [] : [`${arm}：${m}`];
  });
  if (why.length > 0) throw new Error(why.join('；'));
}

/** 一個行程在某一刻的記憶體；`rssKiB` 是 `/proc/<pid>/status` 的 `VmRSS`，`pssKiB` 是 `smaps_rollup` 的 `Pss`。 */
export interface ProcMem {
  readonly pid: number;
  readonly cmd: string;
  readonly rssKiB: number;
  readonly pssKiB: number;
}

export interface RoleMem {
  readonly count: number;
  readonly rssMiB: number;
  readonly pssMiB: number;
  readonly rssMiBEach: number;
}

export interface Quantiles {
  readonly n: number;
  readonly p50: number;
  readonly p90: number;
  readonly max: number;
}

export interface LeafStandalone {
  readonly wallMs: number;
  readonly loadMs: number;
  readonly rssMiB: number;
  readonly heapUsedMiB: number;
  readonly rows: number;
}

/**
 * 開對話的條件由驅動先定好：`settled` 是等了 WARM_SETTLE_MS 才開（per-thread 預熱池那一個已經好了；single 沒有預熱池）；`pairFirst`／`pairSecond` 是等過之後
 * 隔 PAIR_GAP_MS 連開兩條，per-thread 的第二條拿的是第一條開的時候才補起的那一個，要等它起好。
 */
export type OpenGroup = 'settled' | 'pairFirst' | 'pairSecond';

export interface OpenSample {
  readonly acceptMs: number;
  readonly firstTokenMs: number | null;
  readonly group: OpenGroup;
  readonly pair?: number;
}

export interface LoadThread {
  readonly firstTokenMs: number | null;
  readonly outcome: 'completed' | 'failed' | 'refused';
  readonly refused?: string;
}

export interface LoadSample {
  readonly n: number;
  /** 這一台 serve 起之前（上一台已收掉）讀的值：跟它比的下降含 serve 本身、前台與預熱池。 */
  readonly memAvailableNoServeKiB: number;
  readonly memAvailableBeforeKiB: number;
  readonly memAvailableAfterKiB: number;
  readonly memAvailableMinKiB: number;
  readonly threads: readonly LoadThread[];
  readonly roles: Readonly<Record<string, RoleMem>>;
}

export interface ArmRound {
  readonly arm: Arm;
  readonly readyMs: readonly number[];
  readonly rolesAfterFirstTurn: Readonly<Record<string, RoleMem>>;
  readonly opens: readonly OpenSample[];
  readonly loads: readonly LoadSample[];
  readonly composition?: CompositionObserved;
}

/** 子行程已經自己結束時直接返回：`exit` 只發一次，結束之後才掛的 `once('exit')` 永遠等不到。 */
export async function stopChild(proc: ChildProcess, killAfterMs: number): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const done = new Promise((resolve) => proc.once('exit', resolve));
  proc.kill('SIGTERM');
  const timer = setTimeout(() => proc.kill('SIGKILL'), killAfterMs);
  await done;
  clearTimeout(timer);
}

/**
 * 在 `exit` 判定，不等 `close`：孫行程繼承了 stdio 時，`close` 要等它們也關掉才發，
 * 這段期間呼叫端若已把 `proc` 放進 `stopping`，死亡會被誤當成預期的停止。
 */
export function onUnexpectedExit(
  proc: ChildProcess,
  stopping: ReadonlySet<ChildProcess>,
  record: (code: number | null, signal: NodeJS.Signals | null) => void,
): void {
  proc.once('exit', (code, signal) => {
    if (!stopping.has(proc)) record(code, signal);
  });
}

const EXIT_DRAIN_MS = 200;
const OUTPUT_TAIL = 4000;

/**
 * 子行程 `exit` 就算失敗，不等 `close`：孫行程占著 stdio 時 `close` 要等它們關掉才發。
 * `close` 仍要掛：spawn 失敗時沒有 `exit`。
 */
export function waitServeUrl(
  proc: ChildProcessByStdio<Writable | null, Readable, Readable>,
  label: string,
  timeoutMs: number,
  onChunk: (chunk: Buffer) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '';
    let drain: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      reject(new Error(`${label} ${String(timeoutMs / 1000)} 秒內沒印出網址`));
    }, timeoutMs);
    const onData = (chunk: Buffer): void => {
      onChunk(chunk);
      const text = chunk.toString();
      output = (output + text).slice(-OUTPUT_TAIL);
      const url = /nexus-agent 在 (http:\/\/[^\s/]+)\//u.exec(text)?.[1];
      if (url !== undefined) {
        clearTimeout(timer);
        resolve(url);
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    const fail = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(timer);
      clearTimeout(drain);
      reject(new Error(`${label} 結束 code=${String(code)} signal=${String(signal)}\n${output}`));
    };
    proc.once('exit', (code, signal) => {
      drain = setTimeout(fail, EXIT_DRAIN_MS, code, signal);
    });
    proc.once('close', fail);
  });
}

export function kbField(text: string, key: string): number {
  const m = new RegExp(`^${key}:\\s+(\\d+)`, 'mu').exec(text);
  if (m?.[1] === undefined) throw new Error(`找不到 ${key}`);
  return Number(m[1]);
}

export function roleOf(cmd: string): string {
  if (cmd.includes('mcp-pool-stdio-server')) return 'mcp-stdio';
  if (cmd.includes('nexus-supervisor')) return 'supervisor';
  if (cmd.includes('nexus-host')) return 'host';
  if (cmd.includes('nexus-sandbox-spawner')) return 'spawner';
  if (cmd.includes('nexus-composition')) return 'composition';
  if (cmd.includes('front-process')) return 'front';
  if (cmd.includes('conversation-process')) return 'conversation';
  if (cmd.includes('lib/serve.js') || cmd.includes('lib/serve-in-process.js')) return 'serve';
  return 'other';
}

export function leafRole(arm: Arm): string {
  return arm === 'single' ? 'serve' : 'conversation';
}

const mib = (kib: number): number => Math.round((kib / 1024) * 10) / 10;

export const WARM_ROLE = 'conversation-warm';

export function census(
  procs: readonly ProcMem[],
  warm: ReadonlySet<number> = new Set(),
): Record<string, RoleMem> {
  const sums = new Map<string, { count: number; rss: number; pss: number }>();
  for (const p of procs) {
    const role = warm.has(p.pid) ? WARM_ROLE : roleOf(p.cmd);
    const s = sums.get(role) ?? { count: 0, rss: 0, pss: 0 };
    sums.set(role, { count: s.count + 1, rss: s.rss + p.rssKiB, pss: s.pss + p.pssKiB });
  }
  return Object.fromEntries(
    [...sums].map(([role, s]) => [
      role,
      { count: s.count, rssMiB: mib(s.rss), pssMiB: mib(s.pss), rssMiBEach: mib(s.rss / s.count) },
    ]),
  );
}

export function quantiles(xs: readonly number[]): Quantiles | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number): number => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] ?? NaN;
  return { n: s.length, p50: at(0.5), p90: at(0.9), max: s[s.length - 1] ?? NaN };
}

interface Frame {
  readonly method?: string;
  readonly params?: {
    readonly namespace?: readonly unknown[];
    readonly data?: {
      readonly event?: string;
      readonly graph_name?: string;
      readonly delta?: { readonly type?: string };
    } | null;
  };
}

export function rootEnd(value: unknown): 'completed' | 'failed' | undefined {
  const f = value as Frame;
  const d = f.params?.data;
  const atRoot = f.method === 'lifecycle' && f.params?.namespace?.length === 0;
  const ended = d?.event === 'completed' || d?.event === 'failed';
  return atRoot && d?.graph_name === 'root' && ended
    ? (d.event as 'completed' | 'failed')
    : undefined;
}

export function isRootDelta(value: unknown): boolean {
  const f = value as Frame;
  const d = f.params?.data;
  const atRoot = (f.params?.namespace?.length ?? Infinity) <= 1;
  return (
    f.method === 'messages' &&
    atRoot &&
    d?.event === 'content-block-delta' &&
    d.delta?.type === 'text-delta'
  );
}

export function refusalOf(response: unknown): string | undefined {
  const error = (response as { error?: { code?: unknown } | null } | null)?.error;
  if (error === undefined || error === null) return undefined;
  return typeof error.code === 'string' ? error.code : JSON.stringify(error).slice(0, 120);
}

export function thrownCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = /"error":"([a-z_]+)"/u.exec(message)?.[1];
  return `thrown:${code ?? message.slice(0, 120)}`;
}

export function parseNs(text: string): number[] {
  const ns = text.split(',').map((s) => Number(s.trim()));
  const bad = ns.filter((n) => !Number.isInteger(n) || n <= 0);
  if (bad.length > 0) throw new Error(`NS 只收逗號分隔的正整數：${text}`);
  return ns;
}

export function parseArms(text: string): Arm[] {
  const arms = text.split(',').map((s) => s.trim());
  const bad = arms.filter((a) => !(ARMS as readonly string[]).includes(a));
  if (bad.length > 0) throw new Error(`ARMS 只收 ${ARMS.join('、')}：${text}`);
  return arms as Arm[];
}

export function summarizeLeaf(runs: readonly LeafStandalone[]): {
  readonly wallMs: Quantiles | null;
  readonly loadMs: Quantiles | null;
  readonly rssMiB: Quantiles | null;
} {
  return {
    wallMs: quantiles(runs.map((r) => r.wallMs)),
    loadMs: quantiles(runs.map((r) => r.loadMs)),
    rssMiB: quantiles(runs.map((r) => r.rssMiB)),
  };
}

export interface ArmSummary {
  readonly arm: Arm;
  readonly rounds: number;
  readonly leaf: {
    readonly role: string;
    readonly inArmRssMiBEach: Quantiles | null;
    readonly inArmPssMiBEach: Quantiles | null;
    readonly warmRssMiBEach: Quantiles | null;
  };
  readonly supervisor: { readonly rssMiB: Quantiles; readonly pssMiB: Quantiles } | null;
  readonly serveReadyMs: Quantiles | null;
  readonly openAcceptMs: Readonly<Record<OpenGroup, Quantiles | null>>;
  readonly pairs: number;
  /** 成對的那幾對裡第二條比第一條慢的對數；per-thread 不等於 `pairs` 時，分群的前提（第一條拿到現成的）不成立；single 沒有預熱池，不看這一欄。 */
  readonly pairSecondSlower: number;
  /**
   * 第 3 項：每個 N 一列。`memAvailableDropMiB` 是那一輪前後的差，`memAvailablePeakDropMiB` 是對期間最低值的差；
   * `memAvailableDropFromNoServeMiB` 是從 serve 還沒起到那一輪收場的差（含 serve、前台與預熱池本身）。
   */
  readonly load: readonly {
    readonly n: number;
    readonly memAvailableDropMiB: Quantiles | null;
    readonly memAvailablePeakDropMiB: Quantiles | null;
    readonly memAvailableDropFromNoServeMiB: Quantiles | null;
    readonly firstTokenMs: Quantiles | null;
    readonly admitted: readonly number[];
    /** 每回合都是 N 條全跑起來；`false` 的列是少於 N 條的數字，不能跟另一臂的同一個 N 直接比。 */
    readonly full: boolean;
    readonly completed: number;
    readonly failed: number;
    readonly refused: number;
    readonly refusedCodes: readonly string[];
  }[];
}

export function summarizeArm(arm: Arm, rounds: readonly ArmRound[]): ArmSummary {
  const mine = rounds.filter((r) => r.arm === arm);
  const leaf = leafRole(arm);
  const sup = mine.map((r) => r.rolesAfterFirstTurn.supervisor).filter((x) => x !== undefined);
  const opens = mine.flatMap((r) => r.opens);
  const ns = [...new Set(mine.flatMap((r) => r.loads.map((l) => l.n)))].sort((a, b) => a - b);
  const leafIn = mine.map((r) => r.rolesAfterFirstTurn[leaf]).filter((x) => x !== undefined);
  const warm = mine.map((r) => r.rolesAfterFirstTurn[WARM_ROLE]).filter((x) => x !== undefined);
  const accept = (g: OpenGroup): Quantiles | null =>
    quantiles(opens.filter((o) => o.group === g).map((o) => o.acceptMs));
  const pairs = new Map<string, { first?: number; second?: number }>();
  mine.forEach((r, ri) => {
    for (const o of r.opens) {
      if (o.pair === undefined) continue;
      const key = `${String(ri)}:${String(o.pair)}`;
      const p = pairs.get(key) ?? {};
      pairs.set(
        key,
        o.group === 'pairFirst' ? { ...p, first: o.acceptMs } : { ...p, second: o.acceptMs },
      );
    }
  });
  const whole = [...pairs.values()].filter((p) => p.first !== undefined && p.second !== undefined);
  return {
    arm,
    rounds: mine.length,
    leaf: {
      role: leaf,
      inArmRssMiBEach: quantiles(leafIn.map((x) => x.rssMiBEach)),
      inArmPssMiBEach: quantiles(leafIn.map((x) => x.pssMiB / x.count)),
      warmRssMiBEach: quantiles(warm.map((x) => x.rssMiBEach)),
    },
    supervisor:
      sup.length === 0
        ? null
        : {
            rssMiB: quantiles(sup.map((x) => x.rssMiB)) as Quantiles,
            pssMiB: quantiles(sup.map((x) => x.pssMiB)) as Quantiles,
          },
    serveReadyMs: quantiles(mine.flatMap((r) => r.readyMs)),
    openAcceptMs: {
      settled: accept('settled'),
      pairFirst: accept('pairFirst'),
      pairSecond: accept('pairSecond'),
    },
    pairs: whole.length,
    pairSecondSlower: whole.filter((p) => (p.second ?? 0) > (p.first ?? 0)).length,
    load: ns.map((n) => {
      const ls = mine.flatMap((r) => r.loads.filter((l) => l.n === n));
      const threads = ls.flatMap((l) => l.threads);
      const admitted = ls.map((l) => l.threads.filter((t) => t.outcome !== 'refused').length);
      const count = (o: LoadThread['outcome']): number =>
        threads.filter((t) => t.outcome === o).length;
      return {
        n,
        memAvailableDropMiB: quantiles(
          ls.map((l) => mib(l.memAvailableBeforeKiB - l.memAvailableAfterKiB)),
        ),
        memAvailablePeakDropMiB: quantiles(
          ls.map((l) => mib(l.memAvailableBeforeKiB - l.memAvailableMinKiB)),
        ),
        memAvailableDropFromNoServeMiB: quantiles(
          ls.map((l) => mib(l.memAvailableNoServeKiB - l.memAvailableAfterKiB)),
        ),
        firstTokenMs: quantiles(
          threads.flatMap((t) => (t.firstTokenMs === null ? [] : [t.firstTokenMs])),
        ),
        admitted,
        full: admitted.every((a) => a === n),
        completed: count('completed'),
        failed: count('failed'),
        refused: count('refused'),
        refusedCodes: [
          ...new Set(threads.flatMap((t) => (t.refused === undefined ? [] : [t.refused]))),
        ],
      };
    }),
  };
}
