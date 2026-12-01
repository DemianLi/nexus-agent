/**
 * 葉子薄層（[#3444](https://github.com/DemianLi/nexus-agent/issues/3444)，設計 `docs/design/plugin-contract-and-kernel.md` 第 5、11 節）：
 * 組合行程裡的內核對葉子發 `begin`、`apply`、`dispose`，這裡照指令把插件的 `apply(handles, config, signal)` 跑起來或收掉，做完送 `report`。
 *
 * **只照指令執行**：掛什麼（`plugin`）、設定、要哪些 handle、順序、重試、逾時，全由內核決定；這裡不排序、不重試、不判逾時
 * （逾時由內核算，到了它請求斷橋）。葉子裡沒有第二份 TS 容器：這個模組沒有依賴解析、沒有登記表，只有「一列一個 scope」。
 *
 * ## 橋上的 method（payload 的全貌見 `host/src/composition/leaf_exec.rs` 檔頭）
 *
 * | method | payload | 回 |
 * | --- | --- | --- |
 * | `begin` | `{era, credential}` | 原樣帶回 |
 * | `apply` | `{row, era, seq, plugin, config, handles}` | `null`（收到了）；之後送 `report` |
 * | `dispose` | `{row, era, seq}` | `null`；之後送 `report` |
 *
 * `report` 是 `{row, era, seq, outcome, message?}`，`outcome` 是 `applied`、`disposed` 或 `failed`，`era`、`seq` 照搬指令的。
 *
 * ## 一列的生命
 *
 * - `apply`：建這一列的 scope（一個 `AbortController` 與一疊 disposer）、依 `handles` 的名字向 {@link KernelLeafOptions.handles} 要 handle、
 *   驗設定、呼叫插件的 `apply`。`apply` 拋就把這一列已登記的東西收回、報 `failed`（訊息是那個錯），**不重試**。
 * - `dispose`：先 abort `signal`、再逆序跑 disposer（串行，一個拋了不擋後面的）、報 `disposed`；有 disposer 拋了報 `failed`（訊息串起所有的錯）。
 * - 同一列的指令依到的順序串行（`dispose` 等在途的 `apply` 做完才開始）：這是「一列同時只有一件事」，不是排序決策，跨列不互等。
 * - handle 登記東西經 `scope.defer` 把 disposer 交給這一列保管；這一列收掉之後，handle 再登記就拋 `Expired`。
 *
 * @module
 */

import type { Json } from '@nexus/host-bridge';

/** 一個新契約插件：`apply` 的 handle 與設定型別由插件自己定（#3028 的 codegen 會產生）。 */
export interface LeafPlugin<Handles, Config> {
  /** 把內核給的 `config`（JSON）驗成插件要的型別；驗不過就拋，這一列報 `failed`。 */
  readonly config: { parse(raw: unknown): Config };
  apply(handles: Handles, config: Config, signal: AbortSignal): void | Promise<void>;
}

/** {@link KernelLeafOptions.plugins} 收的形狀：handle 與設定的型別各插件自己定，這裡只依賴「驗設定」與「apply」兩個動作。 */
export interface AnyLeafPlugin {
  readonly config: { parse(raw: unknown): unknown };
  apply(handles: never, config: never, signal: AbortSignal): void | Promise<void>;
}

/** 一列的 scope：handle 工廠用它保管登記出去的東西。 */
export interface RowScope {
  readonly plugin: string;
  readonly signal: AbortSignal;
  /** 把一個 disposer 交給這一列保管；這一列已經收掉就拋 `Expired`。 */
  defer(dispose: () => void | Promise<void>): void;
}

/** 替一列造一種 handle。 */
export type HandleFactory = (scope: RowScope) => unknown;

export interface LeafReportBody {
  readonly row: number;
  readonly era: number;
  readonly seq: number;
  readonly outcome: 'applied' | 'disposed' | 'failed';
  readonly message?: string;
}

export interface KernelLeafOptions {
  /** 這個葉子認得的插件，鍵是 manifest 的 `name`。內核指名一個這裡沒有的，那一列報 `failed`。 */
  readonly plugins: Readonly<Record<string, AnyLeafPlugin>>;
  /** 每種 handle 的工廠，鍵是 handle 名（內核依 manifest 的 `inject` 給名字）。 */
  readonly handles: Readonly<Record<string, HandleFactory>>;
  /** 把 `report` 送上橋；回的 promise 在組合行程收下之後完成。 */
  readonly report: (body: LeafReportBody) => Promise<void>;
  /** 一列 `applied` 之後、`disposed` 之後各叫一次（宿主在這裡翻那一列在樹上的狀態）。 */
  readonly onApplied?: (plugin: string) => void;
  readonly onDisposed?: (plugin: string) => void;
  readonly log: (line: string) => void;
}

interface Row {
  readonly plugin: string;
  readonly controller: AbortController;
  readonly disposers: (() => void | Promise<void>)[];
  closed: boolean;
  applied: boolean;
}

function fail(message: string): never {
  throw new Error(message);
}

function objectOf(payload: Json, what: string): { readonly [key: string]: Json } {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    fail(`${what} 的 payload 要是物件`);
  }
  return payload as { readonly [key: string]: Json };
}

function intOf(fields: { readonly [key: string]: Json }, key: string, what: string): number {
  const value = fields[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(`${what} 的 ${key} 要是非負整數`);
  }
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class KernelLeaf {
  readonly #options: KernelLeafOptions;
  readonly #rows = new Map<number, Row>();
  /** 每一列最後一件事：同一列的指令串在它後面。 */
  readonly #tails = new Map<number, Promise<void>>();
  #era = 0;

  constructor(options: KernelLeafOptions) {
    this.#options = options;
  }

  /** 橋上要註冊的三個 method。 */
  methods(): Readonly<Record<'begin' | 'apply' | 'dispose', (payload: Json) => Json>> {
    return {
      begin: (payload) => this.begin(payload),
      apply: (payload) => this.apply(payload),
      dispose: (payload) => this.dispose(payload),
    };
  }

  /** 握手：記下世代，把世代與憑證原樣帶回。 */
  begin(payload: Json): Json {
    const fields = objectOf(payload, 'begin');
    const era = intOf(fields, 'era', 'begin');
    const credential = fields.credential;
    if (typeof credential !== 'string') fail('begin 的 credential 要是字串');
    this.#era = era;
    this.#options.log(`[葉子薄層] begin，世代 ${String(era)}`);
    return { era, credential };
  }

  apply(payload: Json): Json {
    const fields = objectOf(payload, 'apply');
    const row = intOf(fields, 'row', 'apply');
    const era = intOf(fields, 'era', 'apply');
    const seq = intOf(fields, 'seq', 'apply');
    const plugin = fields.plugin;
    const handles = fields.handles;
    if (typeof plugin !== 'string' || plugin === '') fail('apply 的 plugin 要是非空字串');
    if (!Array.isArray(handles) || handles.some((name) => typeof name !== 'string')) {
      fail('apply 的 handles 要是字串陣列');
    }
    this.#enqueue(row, () =>
      this.#run(row, era, seq, 'applied', () =>
        this.#mount(row, plugin, fields.config ?? null, handles as string[]),
      ),
    );
    return null;
  }

  dispose(payload: Json): Json {
    const fields = objectOf(payload, 'dispose');
    const row = intOf(fields, 'row', 'dispose');
    const era = intOf(fields, 'era', 'dispose');
    const seq = intOf(fields, 'seq', 'dispose');
    this.#enqueue(row, () => this.#run(row, era, seq, 'disposed', () => this.#unmount(row)));
    return null;
  }

  #enqueue(row: number, work: () => Promise<void>): void {
    const next = (this.#tails.get(row) ?? Promise.resolve()).then(work);
    this.#tails.set(
      row,
      next.catch(() => undefined),
    );
  }

  async #run(
    row: number,
    era: number,
    seq: number,
    success: 'applied' | 'disposed',
    work: () => Promise<void>,
  ): Promise<void> {
    let body: LeafReportBody;
    try {
      await work();
      body = { row, era, seq, outcome: success };
    } catch (error) {
      body = { row, era, seq, outcome: 'failed', message: messageOf(error) };
    }
    try {
      await this.#options.report(body);
    } catch (error) {
      this.#options.log(
        `[葉子薄層] report 送不出去（${messageOf(error)}）：${JSON.stringify(body)}`,
      );
    }
  }

  async #mount(
    row: number,
    plugin: string,
    rawConfig: Json,
    handleNames: readonly string[],
  ): Promise<void> {
    if (this.#rows.has(row))
      fail(`第 ${String(row)} 列已經掛著 ${this.#rows.get(row)?.plugin ?? ''}`);
    const module = Object.hasOwn(this.#options.plugins, plugin)
      ? (this.#options.plugins[plugin] as LeafPlugin<Record<string, unknown>, unknown> | undefined)
      : undefined;
    if (module === undefined) fail(`這個葉子沒有 ${plugin} 這個插件`);
    const scope: Row = {
      plugin,
      controller: new AbortController(),
      disposers: [],
      closed: false,
      applied: false,
    };
    this.#rows.set(row, scope);
    try {
      const rowScope: RowScope = {
        plugin,
        signal: scope.controller.signal,
        defer: (dispose) => {
          if (scope.closed) fail(`${plugin} 這一列已經收掉，handle 回 Expired`);
          scope.disposers.push(dispose);
        },
      };
      const handles: Record<string, unknown> = {};
      for (const name of new Set([...handleNames, 'log'])) {
        const factory = Object.hasOwn(this.#options.handles, name)
          ? this.#options.handles[name]
          : undefined;
        if (factory === undefined) fail(`這個葉子不會造 ${name} 這個 handle`);
        handles[name] = factory(rowScope);
      }
      const config = module.config.parse(rawConfig === null ? {} : rawConfig);
      await module.apply(handles, config, scope.controller.signal);
      scope.applied = true;
      this.#options.onApplied?.(plugin);
    } catch (error) {
      await this.#release(scope);
      this.#rows.delete(row);
      throw error;
    }
  }

  async #unmount(row: number): Promise<void> {
    const scope = this.#rows.get(row);
    if (scope === undefined) return;
    this.#rows.delete(row);
    if (scope.applied) this.#options.onDisposed?.(scope.plugin);
    const errors = await this.#release(scope);
    if (errors.length > 0) throw new Error(errors.join('；'));
  }

  /** abort `signal`、逆序串行跑 disposer；一個拋了不擋後面的，回所有的錯。 */
  async #release(scope: Row): Promise<string[]> {
    scope.closed = true;
    scope.controller.abort();
    const errors: string[] = [];
    for (const dispose of scope.disposers.splice(0).reverse()) {
      try {
        await dispose();
      } catch (error) {
        errors.push(messageOf(error));
      }
    }
    return errors;
  }

  /** 目前掛著的列（診斷與測試用）。 */
  mounted(): readonly string[] {
    return [...this.#rows.values()].map((row) => row.plugin);
  }

  /** 最近一次 `begin` 的世代（診斷與測試用）。 */
  get era(): number {
    return this.#era;
  }
}
