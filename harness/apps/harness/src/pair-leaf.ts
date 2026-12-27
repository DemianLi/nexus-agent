/**
 * 一對裡的葉子這一側：`--pair-socket` 給了，對話行程就連組合行程的橋、
 * 登記空的 `tools` 與 `hooks`，並替它做 `attach`，綁 thread 走 {@link ConversationControl.bind}，與 stdio 的 `bind` 同一條路。
 * 沒給 `--pair-socket` 就不呼叫這裡的任何東西。
 *
 * - `attach` 的 result 在 `handler.open` 結束之後才回；拒絕（已綁別條 thread、payload 不對）回錯。
 * - 橋斷了：還沒 `attach` 成功就立刻結束；已綁就 `stopAdmission`，閒了結束，{@link BRIDGE_LOST_GRACE_MS} 到了強制結束。
 *   結束碼 {@link BRIDGE_LOST_EXIT_CODE}。連不上橋（{@link PAIR_STARTUP_DEADLINE_MS} 內）結束碼 {@link BRIDGE_UNREACHABLE_EXIT_CODE}。
 *
 * 理由見 docs/internals/process-model.md〈對話行程連組合行程的橋〉，結束碼表見 docs/reference/process-model.md〈對話行程的死因〉。
 *
 * @module
 */

import {
  PAIR_ATTACH_METHOD,
  PairClient,
  PairConnectError,
  type Json,
  type PairCallOptions,
  type PairConnectOptions,
  type PairDisconnect,
} from '@nexus/host-bridge';

import type { McpBridgeClient } from './composition-mcp-bridge.js';
import type { SessionLogClient } from './composition-session-store.js';
import type { BindOutcome } from './conversation-control.js';
import type { KernelLeaf, LeafReportBody } from './kernel-leaf.js';
import type { KernelHostService, KernelRow } from './kernel-tree.js';

/** 葉子向組合行程回報指令結果的 method（`host/src/composition/leaf_exec.rs` 的 `METHOD_REPORT`）。 */
export const REPORT_METHOD = 'report';

/** 把清單上 `v2` 的列整份交給組合行程的內核（`host/src/composition/leaf_exec.rs` 的 `tree`）。 */
export const TREE_METHOD = 'tree';

/** 葉子取宿主介面之前問內核的 method（`host/src/composition/leaf_exec.rs` 的 `METHOD_TAKE`）。被拒時訊息以 `denied:` 開頭。 */
export const TAKE_METHOD = 'take_service';

/** 橋斷了、葉子自己結束的結束碼。 */
export const BRIDGE_LOST_EXIT_CODE = 70;
/** 一開始就連不上橋的結束碼。 */
export const BRIDGE_UNREACHABLE_EXIT_CODE = 71;
/** 橋斷了、已綁的葉子最多等一輪收完多久。暫定值，沒有量測支撐。 */
export const BRIDGE_LOST_GRACE_MS = 120_000;
/** 橋斷後多久看一次閒不閒。 */
export const BRIDGE_LOST_POLL_MS = 500;
/** 從開始連起算，最晚到這時還沒連上橋就放棄。暫定值。 */
export const PAIR_STARTUP_DEADLINE_MS = 20_000;

/** 葉子這一側要控制面提供的幾樣，見 {@link ConversationControl}。 */
export interface PairLeafControl {
  bind(threadId: string): Promise<BindOutcome>;
  /** 綁定走完了（`handler.open` 也結束）。 */
  readonly attached: boolean;
  isIdle(): boolean;
  stopAdmission(): void;
}

export interface PairLeafOptions {
  /** `--pair-socket` 給的路徑；沒給就什麼都不做（{@link startPairLeaf} 不呼叫 `connect`、不碰控制面）。 */
  readonly socketPath: string | undefined;
  readonly control: PairLeafControl;
  /** 結束這個行程；呼叫之後不再回來。測試換成記錄。 */
  readonly exit: (code: number) => void | Promise<void>;
  readonly log: (line: string) => void;
  /**
   * 有給就是核心掛列的葉子：橋上多收 `begin`、`apply`、`dispose` 三個 method（{@link KernelLeaf.methods}），
   * 回報經 `report` 送上橋。
   */
  readonly kernel?: (
    report: (body: LeafReportBody) => Promise<void>,
    tree: (rows: readonly KernelRow[], host: readonly KernelHostService[]) => Promise<Json>,
    take: (row: string, service: string) => Promise<void>,
  ) => KernelLeaf;
  /** 有給就在連上橋之後把連線交給它：會話日誌的寫入走這條橋（`composition-session-store.ts`）。 */
  readonly sessionLog?: { connect(client: SessionLogClient): void };
  readonly approval?: { connect(client: SessionLogClient): void };
  /** 有給就在連上橋之後把連線交給它：組合模式的 MCP 經這條橋叫組合行程代發（`composition-mcp-bridge.ts`）。 */
  readonly mcp?: { connect(client: McpBridgeClient): void };
  /** 預設 {@link PairClient.connect}；測試換成假的。 */
  readonly connect?: (options: PairConnectOptions) => Promise<PairLeafClient>;
  readonly startupDeadlineMs?: number;
  readonly graceMs?: number;
  readonly pollMs?: number;
  readonly timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
}

/** 連上之後這一側用到的：連線什麼時候斷。 */
export interface PairLeafClient extends Partial<Pick<SessionLogClient, 'paused' | 'writable'>> {
  readonly closed: Promise<PairDisconnect>;
  /** 叫組合行程的 method（`report`）；沒有核心的葉子用不到。 */
  call?(method: string, payload: Json, options?: PairCallOptions): Promise<Json>;
}

function threadIdOf(payload: Json): string | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const { threadId } = payload as { readonly [key: string]: Json };
  return typeof threadId === 'string' && threadId !== '' ? threadId : undefined;
}

function isSessionLogClient(client: PairLeafClient): client is PairLeafClient & SessionLogClient {
  return client.call !== undefined && client.writable !== undefined && client.paused !== undefined;
}

/**
 * 連橋、登記、等 `attach`。連上了才回；連不上就以 {@link BRIDGE_UNREACHABLE_EXIT_CODE} 結束。
 * 橋之後斷了的處理見檔頭，在背景跑。
 */
export async function startPairLeaf(options: PairLeafOptions): Promise<void> {
  const { socketPath } = options;
  if (socketPath === undefined) return;
  const {
    control,
    exit,
    log,
    connect = (connectOptions) => PairClient.connect(connectOptions),
    startupDeadlineMs = PAIR_STARTUP_DEADLINE_MS,
    graceMs = BRIDGE_LOST_GRACE_MS,
    pollMs = BRIDGE_LOST_POLL_MS,
    timers = {
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
    },
  } = options;

  let client: PairLeafClient;
  let clientReady: (client: PairLeafClient) => void = () => undefined;
  const connected = new Promise<PairLeafClient>((resolve) => {
    clientReady = resolve;
  });
  const kernelLeaf = options.kernel?.(
    async (body) => {
      const bridge = await connected;
      if (bridge.call === undefined) throw new Error('這條橋不能回報');
      await bridge.call(REPORT_METHOD, { ...body });
    },
    async (rows, host) => {
      const bridge = await connected;
      if (bridge.call === undefined) throw new Error('這條橋不能送 tree');
      return bridge.call(TREE_METHOD, {
        rows: rows as unknown as Json,
        host: host as unknown as Json,
      });
    },
    async (row, service) => {
      const bridge = await connected;
      if (bridge.call === undefined) throw new Error('這條橋不能送 take_service');
      await bridge.call(TAKE_METHOD, { row, service });
    },
  );
  try {
    client = await connect({
      socketPath,
      startupDeadlineMs,
      register: { tools: [], hooks: [] },
      methods: {
        ...kernelLeaf?.methods(),
        [PAIR_ATTACH_METHOD]: async (payload) => {
          const threadId = threadIdOf(payload);
          if (threadId === undefined) throw new Error('attach 的 payload 要有字串 threadId');
          const outcome = await control.bind(threadId);
          if (!outcome.ok) throw new Error(outcome.reason);
          return { bound: threadId };
        },
      },
    });
  } catch (error: unknown) {
    const detail =
      error instanceof PairConnectError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    log(`[橋] 連不上組合行程的橋（${socketPath}），這個葉子結束：${detail}`);
    await exit(BRIDGE_UNREACHABLE_EXIT_CODE);
    return;
  }
  clientReady(client);
  if (options.sessionLog !== undefined) {
    if (!isSessionLogClient(client)) throw new Error('這條橋不能寫會話日誌');
    options.sessionLog.connect(client);
  }
  if (options.approval !== undefined) {
    if (!isSessionLogClient(client)) throw new Error('這條橋不能問核准');
    options.approval.connect(client);
  }
  if (options.mcp !== undefined) {
    const { call } = client;
    if (call === undefined) throw new Error('這條橋不能叫 MCP');
    options.mcp.connect({
      call: (method, payload, callOptions) => call.call(client, method, payload, callOptions),
    });
  }

  void client.closed.then(async (disconnect) => {
    // 自己關的（`local`）不是橋斷。
    if (disconnect.kind === 'local') return;
    const why = `${disconnect.kind}：${disconnect.detail}`;
    if (!control.attached) {
      log(`[橋] 橋斷了（${why}），還沒 attach 成功，立刻結束`);
      await exit(BRIDGE_LOST_EXIT_CODE);
      return;
    }
    control.stopAdmission();
    if (control.isIdle()) {
      log(`[橋] 橋斷了（${why}），已綁但閒著，結束`);
      await exit(BRIDGE_LOST_EXIT_CODE);
      return;
    }
    log(`[橋] 橋斷了（${why}），停收新的一輪，等這一輪收完（最多 ${String(graceMs)} 毫秒）再結束`);
    let waited = 0;
    const tick = (): void => {
      if (control.isIdle()) {
        log('[橋] 這一輪收完了，結束');
        void exit(BRIDGE_LOST_EXIT_CODE);
        return;
      }
      waited += pollMs;
      if (waited >= graceMs) {
        log(`[橋] 等了 ${String(graceMs)} 毫秒這一輪還沒收完，強制結束`);
        void exit(BRIDGE_LOST_EXIT_CODE);
        return;
      }
      timers.setTimeout(tick, pollMs);
    };
    timers.setTimeout(tick, pollMs);
  });
}
