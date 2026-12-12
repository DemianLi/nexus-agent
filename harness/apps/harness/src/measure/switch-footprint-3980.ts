export type Arm = 'single' | 'per-thread';
export const ARMS: readonly Arm[] = ['single', 'per-thread'];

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

export interface OpenSample {
  readonly acceptMs: number;
  readonly firstTokenMs: number | null;
  readonly bornConversations: number;
  readonly warmPool: boolean;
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
  readonly readyMs: number;
  readonly leafStandalone: LeafStandalone;
  readonly rolesAfterFirstTurn: Readonly<Record<string, RoleMem>>;
  readonly opens: readonly OpenSample[];
  readonly loads: readonly LoadSample[];
}

export function kbField(text: string, key: string): number {
  const m = new RegExp(`^${key}:\\s+(\\d+)`, 'mu').exec(text);
  if (m?.[1] === undefined) throw new Error(`找不到 ${key}`);
  return Number(m[1]);
}

export function roleOf(cmd: string): string {
  if (cmd.includes('nexus-supervisor')) return 'supervisor';
  if (cmd.includes('nexus-host')) return 'host';
  if (cmd.includes('nexus-sandbox-spawner')) return 'spawner';
  if (cmd.includes('nexus-composition')) return 'composition';
  if (cmd.includes('front-process')) return 'front';
  if (cmd.includes('conversation-process')) return 'conversation';
  if (cmd.includes('lib/serve.js')) return 'serve';
  return 'other';
}

export function leafRole(arm: Arm): string {
  return arm === 'single' ? 'serve' : 'conversation';
}

const mib = (kib: number): number => Math.round((kib / 1024) * 10) / 10;

export function census(procs: readonly ProcMem[]): Record<string, RoleMem> {
  const sums = new Map<string, { count: number; rss: number; pss: number }>();
  for (const p of procs) {
    const role = roleOf(p.cmd);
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

export interface ArmSummary {
  readonly arm: Arm;
  readonly rounds: number;
  readonly leaf: {
    readonly role: string;
    readonly standaloneWallMs: Quantiles | null;
    readonly standaloneLoadMs: Quantiles | null;
    readonly standaloneRssMiB: Quantiles | null;
    readonly inArmRssMiBEach: Quantiles | null;
    readonly inArmPssMiBEach: Quantiles | null;
  };
  readonly supervisor: { readonly rssMiB: Quantiles; readonly pssMiB: Quantiles } | null;
  readonly serveReadyMs: Quantiles | null;
  readonly openAcceptMs: Quantiles | null;
  readonly openAcceptMsWarmPool: Quantiles | null;
  readonly openBornConversations: number;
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
  return {
    arm,
    rounds: mine.length,
    leaf: {
      role: leaf,
      standaloneWallMs: quantiles(mine.map((r) => r.leafStandalone.wallMs)),
      standaloneLoadMs: quantiles(mine.map((r) => r.leafStandalone.loadMs)),
      standaloneRssMiB: quantiles(mine.map((r) => r.leafStandalone.rssMiB)),
      inArmRssMiBEach: quantiles(leafIn.map((x) => x.rssMiBEach)),
      inArmPssMiBEach: quantiles(leafIn.map((x) => x.pssMiB / x.count)),
    },
    supervisor:
      sup.length === 0
        ? null
        : {
            rssMiB: quantiles(sup.map((x) => x.rssMiB)) as Quantiles,
            pssMiB: quantiles(sup.map((x) => x.pssMiB)) as Quantiles,
          },
    serveReadyMs: quantiles(mine.map((r) => r.readyMs)),
    openAcceptMs: quantiles(opens.filter((o) => !o.warmPool).map((o) => o.acceptMs)),
    openAcceptMsWarmPool: quantiles(opens.filter((o) => o.warmPool).map((o) => o.acceptMs)),
    openBornConversations: opens.reduce((sum, o) => sum + o.bornConversations, 0),
    load: ns.map((n) => {
      const ls = mine.flatMap((r) => r.loads.filter((l) => l.n === n));
      const threads = ls.flatMap((l) => l.threads);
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
