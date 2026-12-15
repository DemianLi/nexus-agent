/**
 * 葉子薄層（設計 `docs/design/plugin-contract-and-kernel.md` 第 5、11 節）：
 * 組合行程裡的內核對葉子發 `begin`、`apply`、`dispose`，這裡照指令把插件的 `apply(handles, config, signal)` 跑起來或收掉，做完送 `report`。
 *
 * **只照指令執行**：掛什麼（`plugin`）、設定、要哪些 handle、順序、重試、逾時，全由內核決定；這裡不排序、不重試、不判逾時
 * （逾時由內核算，到了它請求斷橋）。橋上 method 的 payload 見 `host/src/composition/leaf_exec.rs` 檔頭。
 *
 * @module
 */

import type { Json } from '@nexus/host-bridge';

import { callerSite, markLeafInternal } from './call-site.js';
import { errorMessage } from './error-message.js';

markLeafInternal(import.meta.url);

/** 一個新契約插件：`apply` 的 handle 與設定型別由插件自己定。 */
export interface LeafPlugin<Handles, Config> {
  /** 把內核給的 `config`（JSON）驗成插件要的型別；驗不過就拋，這一列報 `failed`。 */
  readonly config: { parse(raw: unknown): Config };
  readonly provides?: AnyLeafPlugin['provides'];
  readonly subscribes?: AnyLeafPlugin['subscribes'];
  apply(handles: Handles, config: Config, signal: AbortSignal): unknown;
}

/** {@link KernelLeafOptions.plugins} 收的形狀：handle 與設定的型別各插件自己定，這裡只依賴「驗設定」、`provides` 與「apply」。 */
export interface AnyLeafPlugin {
  readonly config: { parse(raw: unknown): unknown };
  /** manifest 的 `provides`。有給就逐項核 `apply` 的回傳；省略就不看回傳值。 */
  readonly provides?: readonly { readonly token: string; readonly version: string }[];
  /** manifest 的 `subscribes`。非空的列多拿一個 `events` handle。 */
  readonly subscribes?: readonly string[];
  apply(handles: never, config: never, signal: AbortSignal): unknown;
}

/** 一列提供出去的一個服務：`value` 是 `apply` 回傳的那個物件。 */
export interface ProvidedService {
  readonly name: string;
  readonly version: string;
  readonly value: object;
}

/** 依插件名查出葉子認得的插件；不認得回 `undefined`，載入有問題就拋。 */
export type LeafPluginLookup = (plugin: string) => AnyLeafPlugin | undefined;

/** 一列的 scope：handle 工廠用它保管登記出去的東西。 */
export interface RowScope {
  readonly plugin: string;
  /** 內核給這一列的 key：一個 fiber 一個，同一個插件在先掛後卸的期間會有兩個。 */
  readonly row: number;
  readonly signal: AbortSignal;
  readonly subscribes: readonly string[];
  /** 把一個 disposer 交給這一列保管；這一列已經收掉就拋 `Error`（訊息含 `Expired`）。 */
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
  /** 這一列登記 effect 的 TS 呼叫位置（套件內相對路徑加行號，設計第 6 節 A7）；沒登記過就不帶。 */
  readonly sites?: readonly string[];
}

export interface KernelLeafOptions {
  /**
   * 這個葉子認得的插件，鍵是 manifest 的 `name`。內核指名一個這裡沒有的，那一列報 `failed`。
   * 給函式時，每次掛載才查（清單在葉子建好之後才讀）；函式拋或回 `undefined` 也是那一列報 `failed`。
   */
  readonly plugins: Readonly<Record<string, AnyLeafPlugin>> | LeafPluginLookup;
  /** 每種 handle 的工廠，鍵是 handle 名（內核依 manifest 的 `inject` 給名字）。 */
  readonly handles: Readonly<Record<string, HandleFactory>>;
  /** 把 `report` 送上橋；回的 promise 在組合行程收下之後完成。 */
  readonly report: (body: LeafReportBody) => Promise<void>;
  /** 一列 `apply` 回傳的服務核過了、還沒報 `applied`。這一列沒宣告 `provides` 就不叫。 */
  readonly onProvide?: (scope: RowScope, services: readonly ProvidedService[]) => void;
  /** 一列掛好、報 `applied` 之前叫（宿主在這裡翻那一列在樹上的狀態）。 */
  readonly onApplied?: (plugin: string, row: number) => void;
  /** 掛好過的列收掉時、跑 disposer 之前叫。 */
  readonly onDisposed?: (plugin: string, row: number) => void;
  /** 掛好過的列收掉、disposer 都跑完之後叫。 */
  readonly onReleased?: (plugin: string, row: number) => void;
  /** `apply` 拋了、已收回登記的東西之後叫，帶那個錯的訊息。 */
  readonly onFailed?: (plugin: string, message: string) => void;
  readonly log: (line: string) => void;
}

interface Row {
  readonly plugin: string;
  readonly controller: AbortController;
  readonly disposers: (() => void | Promise<void>)[];
  readonly provided: Map<string, object>;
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

function bindingsOf(raw: Json | undefined): ReadonlyMap<string, number> {
  if (raw === undefined) return new Map();
  const fields = objectOf(raw, 'apply 的 bindings');
  return new Map(
    Object.keys(fields).map((name) => [name, intOf(fields, name, 'apply 的 bindings')]),
  );
}

function providedServices(
  plugin: string,
  declared: NonNullable<AnyLeafPlugin['provides']>,
  returned: unknown,
): ProvidedService[] {
  if (returned === undefined && declared.length === 0) return [];
  const names = declared.map((provide) => provide.token);
  if (typeof returned !== 'object' || returned === null) {
    fail(
      `${plugin} 的 manifest 宣告提供 [${names.join('、')}]，apply 的回傳卻是 ${String(returned)}`,
    );
  }
  const extra = Object.keys(returned).filter((name) => !names.includes(name));
  if (extra.length > 0) fail(`${plugin} 的 apply 回傳了沒宣告提供的 ${extra.join('、')}`);
  return declared.map(({ token, version }) => {
    const value: unknown = Object.hasOwn(returned, token)
      ? (returned as Record<string, unknown>)[token]
      : undefined;
    if (typeof value !== 'object' || value === null) {
      fail(`${plugin} 的 manifest 宣告提供 ${token}，apply 卻沒有回傳它`);
    }
    return { name: token, version, value };
  });
}

/** 代理的目標是空物件，不是提供者的物件：提供者凍結過的物件也能包。 */
function revocable(
  service: object,
  check: () => void,
  keep: (dispose: () => void) => void,
): object {
  return new Proxy(Object.create(null) as object, {
    get(_, property) {
      check();
      const value: unknown = Reflect.get(service, property);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        check();
        const result: unknown = Reflect.apply(value, service, args);
        if (typeof result === 'function') keep(result as () => void);
        return result;
      };
    },
    has(_, property) {
      check();
      return Reflect.has(service, property);
    },
    set(_, property, value) {
      check();
      return Reflect.set(service, property, value);
    },
  });
}

export class KernelLeaf {
  readonly #options: KernelLeafOptions;
  readonly #rows = new Map<number, Row>();
  readonly #tails = new Map<number, Promise<void>>();
  /** 每一列登記 effect 的位置：掛上時開始記，報完 `disposed` 或 `failed` 才丟（掛不上時那一列已經不在 `#rows`）。 */
  readonly #sites = new Map<number, string[]>();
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

  /** 收到就回 `null`，做完經 `report` 回報。同一列的指令依到的順序串行，跨列不互等。 */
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
    const bindings = bindingsOf(fields.bindings);
    this.#enqueue(row, () =>
      this.#run(row, era, seq, 'applied', () =>
        this.#mount(row, plugin, fields.config ?? null, handles as string[], bindings),
      ),
    );
    return null;
  }

  /** 收到就回 `null`，做完經 `report` 回報；沒掛過的列也報 `disposed`，內核等的是這則回報。 */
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
      body = { row, era, seq, outcome: 'failed', message: errorMessage(error) };
    }
    const sites = this.#sites.get(row) ?? [];
    if (sites.length > 0) body = { ...body, sites: [...sites] };
    if (body.outcome !== 'applied') this.#sites.delete(row);
    try {
      await this.#options.report(body);
    } catch (error) {
      this.#options.log(
        `[葉子薄層] report 送不出去（${errorMessage(error)}）：${JSON.stringify(body)}`,
      );
    }
  }

  async #mount(
    row: number,
    plugin: string,
    rawConfig: Json,
    handleNames: readonly string[],
    bindings: ReadonlyMap<string, number>,
  ): Promise<void> {
    if (this.#rows.has(row))
      fail(`第 ${String(row)} 列已經掛著 ${this.#rows.get(row)?.plugin ?? ''}`);
    const scope: Row = {
      plugin,
      controller: new AbortController(),
      disposers: [],
      provided: new Map(),
      closed: false,
      applied: false,
    };
    this.#rows.set(row, scope);
    const sites: string[] = [];
    this.#sites.set(row, sites);
    try {
      const module = this.#pluginOf(plugin) as
        LeafPlugin<Record<string, unknown>, unknown> | undefined;
      if (module === undefined) fail(`這個葉子沒有 ${plugin} 這個插件`);
      const rowScope: RowScope = {
        plugin,
        row,
        signal: scope.controller.signal,
        subscribes: module.subscribes ?? [],
        defer: (dispose) => {
          if (scope.closed) fail(`${plugin} 這一列已經收掉，handle 回 Expired`);
          scope.disposers.push(dispose);
          const site = callerSite(new Error().stack);
          if (site !== undefined && !sites.includes(site)) sites.push(site);
        },
      };
      const handles: Record<string, unknown> = {};
      const events = rowScope.subscribes.length > 0 ? ['events'] : [];
      for (const name of new Set([...handleNames, 'log', ...events])) {
        const provider = bindings.get(name);
        if (provider !== undefined) {
          handles[name] = this.#boundHandle(name, provider, rowScope);
          continue;
        }
        const factory = Object.hasOwn(this.#options.handles, name)
          ? this.#options.handles[name]
          : undefined;
        if (factory === undefined) fail(`這個葉子不會造 ${name} 這個 handle`);
        handles[name] = factory(rowScope);
      }
      const config = module.config.parse(rawConfig === null ? {} : rawConfig);
      const returned: unknown = await module.apply(handles, config, scope.controller.signal);
      if (module.provides !== undefined) {
        const services = providedServices(plugin, module.provides, returned);
        for (const { name, value } of services) scope.provided.set(name, value);
        this.#options.onProvide?.(rowScope, services);
      }
      scope.applied = true;
      this.#options.onApplied?.(plugin, row);
    } catch (error) {
      await this.#release(scope);
      this.#rows.delete(row);
      this.#options.onFailed?.(plugin, errorMessage(error));
      throw error;
    }
  }

  #boundHandle(name: string, providerRow: number, scope: RowScope): object {
    const provider = this.#rows.get(providerRow);
    const service = provider?.provided.get(name);
    if (provider === undefined || service === undefined) {
      fail(`第 ${String(providerRow)} 列沒有服務 ${name}，handle 回 Expired`);
    }
    return revocable(
      service,
      () => {
        if (provider.closed) fail(`${provider.plugin} 這一列已經收掉，服務 ${name} 回 Expired`);
      },
      (dispose) => scope.defer(dispose),
    );
  }

  #pluginOf(plugin: string): AnyLeafPlugin | undefined {
    const { plugins } = this.#options;
    if (typeof plugins === 'function') return plugins(plugin);
    return Object.hasOwn(plugins, plugin) ? plugins[plugin] : undefined;
  }

  async #unmount(row: number): Promise<void> {
    const scope = this.#rows.get(row);
    if (scope === undefined) return;
    this.#rows.delete(row);
    if (scope.applied) this.#options.onDisposed?.(scope.plugin, row);
    const registered = scope.disposers.length;
    const errors = await this.#release(scope);
    this.#options.log(
      `[葉子薄層] 收掉 ${scope.plugin}（第 ${String(row)} 列）：signal ${scope.controller.signal.aborted ? '已 abort' : '沒有 abort'}，收回 ${String(registered)} 筆登記`,
    );
    if (scope.applied) this.#options.onReleased?.(scope.plugin, row);
    if (errors.length > 0) throw new Error(errors.join('；'));
  }

  async #release(scope: Row): Promise<string[]> {
    scope.closed = true;
    scope.controller.abort();
    const errors: string[] = [];
    for (const dispose of scope.disposers.splice(0).reverse()) {
      try {
        await dispose();
      } catch (error) {
        errors.push(errorMessage(error));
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
