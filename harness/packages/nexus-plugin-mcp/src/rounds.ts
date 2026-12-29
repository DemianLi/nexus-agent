/**
 * 一條對話裡每一台 MCP server 的狀態，每輪開頭定一次（per-thread 才有）。
 *
 * **一輪一份**：{@link McpRounds.begin} 在主對話每一輪開頭把每一台凍成 {@link Frozen}。補上的工具、三支資源工具、使用說明、提示詞、
 * 藏工具的那一格與訊息都讀凍住的那一份，下一輪開頭才換。第一輪之前讀的是此刻的。
 *
 * **還沒連上的每一台每輪再 `open` 一次**，一起等，最多 {@link ROUND_WAIT_MS}。到了是不再等，不是取消：每台同時只有一個進行中的
 * `open`，跨輪沿用，晚到的留到下一輪開頭才生效。上一輪留下的那一次失敗了、這一輪還有時間，就再開一次：它可能是服務恢復之前開的。
 *
 * 掛載之後 {@link ROUND_WAIT_MS} 內開始的第一輪不再試：掛載時才剛試過，再等也只是多等。
 *
 * **整台或一個都沒有**：補上之前先驗每一個工具，撞名或轉不成工具就整台不補、收掉連線、不再試。
 *
 * @module
 */

import { AnnouncedStates, serverStateMessage } from '@nexus/tools';
import type {
  McpServerState,
  NexusTool,
  ToolGateRuleSet,
  ToolRound,
  ToolRoundStart,
} from '@nexus/tools';
import { mcpLateApprovalRules } from './approval.js';
import type { McpApproval, McpApprovalClaim } from './approval.js';
import type { McpSource } from './hub.js';

/** 每輪開頭最多等還沒連上的那幾台多久（毫秒），幾台一起算。 */
export const ROUND_WAIT_MS = 2_000;

/** 連上的一台：工具、資源與使用說明，和收掉它的方法。 */
export interface McpConnection {
  readonly tools: readonly NexusTool[];
  /** 公開名 → server 自己公告的名字，核准規則用。 */
  readonly rawNameOf: ReadonlyMap<string, string>;
  readonly source: Pick<McpSource, 'instructions' | 'request'>;
  /** 宿主說這一台的工具現在要藏起來。 */
  hidden(): boolean;
  dispose(): Promise<void>;
}

/** 一次 `open` 的結果。 */
export type McpOpening =
  | { readonly kind: 'up'; readonly connection: McpConnection }
  /** 沒連上，下一輪再試。 */
  | { readonly kind: 'waiting'; readonly state: Exclude<McpServerState, 'available'> }
  /** 再試也不會好：server 連上了，但這一側收不了它的工具清單或使用說明。 */
  | { readonly kind: 'broken' };

/** 掛載時沒連上的一台怎麼再試。 */
export interface McpRetry {
  readonly state: Exclude<McpServerState, 'available'>;
  /** 再開一次。`signal` 舉起就放棄、收乾淨；失敗不拋，原因由它自己記日誌。 */
  open(signal: AbortSignal): Promise<McpOpening>;
}

/** 這一輪凍住的一台。 */
interface Frozen {
  readonly state: McpServerState;
  readonly source: McpConnection['source'] | undefined;
}

type Status =
  | { readonly at: 'up'; readonly connection: McpConnection; readonly late: boolean }
  | {
      readonly at: 'waiting';
      readonly retry: McpRetry;
      state: McpRetry['state'];
      flight: Promise<void> | undefined;
      /** 開到了、還沒在一輪開頭生效的。 */
      landed: McpConnection | undefined;
    }
  | { readonly at: 'broken' };

/** 一台。 */
export class McpServerRow {
  #status: Status;
  #frozen: Frozen | undefined;
  /** 掛載時就知道再試也不會好。 */
  readonly #hopeless: boolean;
  readonly #closing = new AbortController();

  /** @param approval - 這一列的核准設定；掛載時就 `'broken'` 的用不到。 */
  constructor(
    readonly serverName: string,
    readonly warn: (message: string) => void,
    start: McpConnection | McpRetry | 'broken',
    readonly approval: McpApproval,
  ) {
    this.#hopeless = start === 'broken';
    this.#status =
      start === 'broken'
        ? { at: 'broken' }
        : 'open' in start
          ? {
              at: 'waiting',
              retry: start,
              state: start.state,
              flight: undefined,
              landed: undefined,
            }
          : { at: 'up', connection: start, late: false };
  }

  #now(): Frozen {
    const status = this.#status;
    switch (status.at) {
      case 'up':
        return {
          state: status.connection.hidden() ? 'unavailable' : 'available',
          source: status.connection.source,
        };
      case 'waiting':
        return { state: status.state, source: undefined };
      case 'broken':
        return { state: 'unavailable', source: undefined };
    }
  }

  /** 這一輪的狀態。 */
  get state(): McpServerState {
    return (this.#frozen ?? this.#now()).state;
  }

  /** 這一輪的使用說明與資源；還沒連上是 `undefined`。 */
  get source(): McpConnection['source'] | undefined {
    return (this.#frozen ?? this.#now()).source;
  }

  /** 開對話之後才補上的。 */
  get late(): boolean {
    return this.#status.at === 'up' && this.#status.late;
  }

  /** 連上的那一份工具；沒連上是空的。 */
  get #tools(): readonly NexusTool[] {
    return this.#status.at === 'up' ? this.#status.connection.tools : [];
  }

  /** 這一輪補在清單上的：藏起來時沒有。只對中途補上的那幾台讀，掛載時就有的登記在註冊表上。 */
  get lateTools(): readonly NexusTool[] {
    return this.state === 'available' ? this.#tools : [];
  }

  /** 核准看的這一台；掛載時就知道不會有工具的沒有。 */
  get claim(): McpApprovalClaim | undefined {
    if (this.#hopeless) return undefined;
    const { serverName, approval } = this;
    const status = this.#status;
    return status.at === 'up'
      ? { serverName, approval, rawNameOf: status.connection.rawNameOf, gated: !status.late }
      : { serverName, approval, rawNameOf: undefined, gated: false };
  }

  /** 這一台佔著的名字，藏起來時也算：之後要放回來。 */
  get names(): readonly string[] {
    return this.#tools.map(({ name }) => name);
  }

  /**
   * 還沒連上就再開一次，回時已經落定。已經有一個在跑的先等它；它失敗了而 `over` 還沒舉起，再開一次。
   *
   * @param over - 這一輪不等了。
   */
  async seek(over: AbortSignal): Promise<void> {
    const status = this.#status;
    if (status.at !== 'waiting' || status.landed !== undefined) return;
    if (status.flight !== undefined) {
      await status.flight;
      if (over.aborted || this.#status !== status || status.landed !== undefined) return;
    }
    if (this.#closing.signal.aborted) return;
    status.flight ??= this.#open(status);
    await status.flight;
  }

  async #open(status: Extract<Status, { at: 'waiting' }>): Promise<void> {
    const opening = await status.retry.open(this.#closing.signal);
    status.flight = undefined;
    if (opening.kind === 'up') status.landed = opening.connection;
    else if (opening.kind === 'waiting') status.state = opening.state;
    else this.#status = { at: 'broken' };
  }

  /**
   * 開到的在這一輪生效；有一個工具補不了就整台不補。
   *
   * @param problemWith - 這個工具補不了的原因。
   * @returns 這一次補上了。
   */
  adopt(problemWith: (tool: NexusTool) => string | undefined): boolean {
    const status = this.#status;
    if (status.at !== 'waiting' || status.landed === undefined) return false;
    const connection = status.landed;
    const seen = new Set<string>();
    let problem: string | undefined;
    for (const tool of connection.tools) {
      problem ??= seen.has(tool.name) ? `工具 "${tool.name}" 列了兩次` : problemWith(tool);
      seen.add(tool.name);
    }
    if (problem !== undefined) {
      this.warn(`MCP 伺服器 "${this.serverName}" 連上了，但整台不補：${problem}`);
      this.#status = { at: 'broken' };
      void connection.dispose();
      return false;
    }
    this.warn(
      `MCP 伺服器 "${this.serverName}" 連上了，這一輪起補上 ${String(connection.tools.length)} 個工具`,
    );
    this.#status = { at: 'up', connection, late: true };
    return true;
  }

  /** 定下這一輪的。 */
  freeze(): void {
    this.#frozen = this.#now();
  }

  /** 對話關了：進行中的 `open` 放棄，開到的與補上的收掉，之後不再開。掛載時就連上的由掛載那一側收。 */
  async dispose(): Promise<void> {
    this.#closing.abort();
    const status = this.#status;
    if (status.at === 'up' && status.late) await status.connection.dispose();
    if (status.at !== 'waiting') return;
    await status.flight;
    await status.landed?.dispose();
  }
}

/** 一條對話的每一台。 */
export class McpRounds {
  readonly #rows = new Map<string, McpServerRow>();
  /** 中途補上的，照補上的先後：清單尾端的順序不因後來又補一台而變。 */
  readonly #late: McpServerRow[] = [];
  readonly #announced = new AnnouncedStates();
  /** 最後一台什麼時候掛上的；第一輪開頭看過就清掉。 */
  #mountedAt: number | undefined;

  /** 日誌的下一顆事件，照順序。 */
  observe(event: { readonly type: string; readonly data: unknown }): void {
    this.#announced.advance(event);
  }

  /** @returns 拿掉這一台。 */
  add(row: McpServerRow): () => void {
    this.#rows.set(row.serverName, row);
    this.#mountedAt = performance.now();
    return () => {
      this.#rows.delete(row.serverName);
    };
  }

  /** 此刻的核准規則：補上的工具只在一輪開頭換，規則跟著它。 */
  gateRules(): ToolGateRuleSet {
    return mcpLateApprovalRules(
      [...this.#rows.values()].flatMap(({ claim }) => (claim === undefined ? [] : [claim])),
    );
  }

  /** 主對話一輪的開頭。等的期間按了停止就回 `undefined`：這一輪不會叫模型，沒有東西生效。 */
  async begin({ signal, problemWith }: ToolRoundStart): Promise<ToolRound | undefined> {
    const rows = [...this.#rows.values()];
    const mountedAt = this.#mountedAt;
    this.#mountedAt = undefined;
    // 開對話的那一句：掛載時才剛試過，這一輪不再試、不多等。
    const justTried = mountedAt !== undefined && performance.now() - mountedAt < ROUND_WAIT_MS;
    if (!justTried) await settledWithin(signal, (over) => rows.map((row) => row.seek(over)));
    if (signal.aborted) return undefined;
    for (const row of rows) {
      const problem = (tool: NexusTool): string | undefined =>
        this.#late.some((other) => other.names.includes(tool.name))
          ? `工具 "${tool.name}" 跟另一台補上的撞名`
          : problemWith(tool);
      if (row.adopt(problem)) this.#late.push(row);
    }
    for (const row of rows) row.freeze();
    const states = new Map(rows.map((row) => [row.serverName, row.state]));
    return {
      tools: this.#late.flatMap((row) => row.lateTools),
      messages: this.#announced.outdated(states).map(serverStateMessage),
    };
  }
}

/** 等全部落定、滿 {@link ROUND_WAIT_MS}，或按了停止，先到的算。 */
async function settledWithin(
  signal: AbortSignal,
  start: (over: AbortSignal) => readonly Promise<void>[],
): Promise<void> {
  if (signal.aborted) return;
  const over = new AbortController();
  let finish = (): void => undefined;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const timer = setTimeout(finish, ROUND_WAIT_MS);
  signal.addEventListener('abort', finish, { once: true });
  try {
    await Promise.race([done, Promise.all(start(over.signal))]);
  } finally {
    over.abort();
    clearTimeout(timer);
    signal.removeEventListener('abort', finish);
  }
}
