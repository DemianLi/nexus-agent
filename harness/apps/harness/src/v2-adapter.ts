/**
 * `contract: 'v2'` 的插件在 single 模式經這一層掛上 Cordis 樹（#3449，依 #3028）。
 *
 * v2 插件的模組長這樣：具名匯出 `manifest`（`contract: 'v2'`）與 `apply(handles, config, signal)`。Loader 取回模組時
 * （`unwrapExports`），{@link installV2Adapter} 把它換成一顆 Cordis 插件：
 *
 * | v2 | 轉接成 |
 * |---|---|
 * | `consumes` 的必要項 | `inject`，範圍照 manifest；handle 取自樹上同名的服務 |
 * | `consumes` 的選配項 | 不進 `inject`，樹上有才給 handle（`ctx.get`） |
 * | handle 的方法 | 轉成對服務的呼叫；回傳的函式當 disposer 收下 |
 * | `signal` | 這一列卸載時 abort，在收回轉接層收下的 disposer **之前**（服務自己用 `ctx.effect` 登記的，照 Cordis 的順序先收） |
 * | `apply` 回傳的服務 | `provides` 宣告的，各自以 {@link ContractService} 提供到樹上 |
 *
 * 只服務 single 模式與測試。組合模式下 v2 的列走內核（#3027），不經這裡。**過渡用的程式碼**：切換後由 #3030 移除。
 *
 * @module
 */

import { ContractService, defineToken } from '@nexus/sdk';
import type { Manifest } from '@nexus/sdk';
import type { Context } from '@nexus/cordis';

/** 一顆 v2 模組：manifest 與 `apply(handles, config, signal)`。 */
export interface V2Module {
  readonly name?: unknown;
  readonly manifest: Manifest;
  readonly apply: (handles: never, config: never, signal: AbortSignal) => unknown;
}

/** 這個模組命名空間是不是 v2 插件：有 `manifest` 而且它的 `contract` 是 `'v2'`。 */
export function isV2Module(namespace: unknown): namespace is V2Module {
  if (typeof namespace !== 'object' || namespace === null) return false;
  const manifest = (namespace as { manifest?: unknown }).manifest;
  if (typeof manifest !== 'object' || manifest === null) return false;
  return (manifest as { contract?: unknown }).contract === 'v2';
}

/** Loader 掛上去的 Cordis 插件那一面。 */
export interface AdaptedPlugin {
  readonly name: string;
  readonly inject: Record<string, { range: string }>;
  readonly Config: Manifest['config'];
  readonly manifest: Manifest;
  readonly [key: string]: unknown;
}

/**
 * 把服務包成 handle：方法呼叫轉給服務，回傳函式的記下來當 disposer。
 *
 * 服務是從這一列的 ctx 取的，所以服務自己用 `ctx.effect` 登記的東西照 Cordis 的規則收；這裡多收的是
 * 「回一個 disposer 要呼叫端自己記得呼叫」那一種。
 */
function handleOf(service: object, disposers: Array<() => void>): object {
  return new Proxy(service, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (typeof result === 'function') disposers.push(result as () => void);
        return result;
      };
    },
  });
}

/** 把 `apply` 回傳的值包成帶契約版本的服務：屬性與方法都轉給原值。 */
function provideService(ctx: Context, token: string, version: string, value: object): void {
  const contract = defineToken<object>(token, version);
  const Provided = class extends ContractService<object> {
    constructor(owner: Context) {
      super(owner, contract);
    }
  };
  const instance = new Provided(ctx);
  for (let source: object | null = value; source !== null && source !== Object.prototype;) {
    for (const key of Reflect.ownKeys(source)) {
      if (key === 'constructor' || key in instance) continue;
      Object.defineProperty(instance, key, {
        enumerable: true,
        get: () => {
          const found: unknown = Reflect.get(value, key);
          return typeof found === 'function' ? (found as () => unknown).bind(value) : found;
        },
      });
    }
    source = Object.getPrototypeOf(source) as object | null;
  }
}

/** 轉接一顆 v2 模組。 */
export function adaptV2Module(module: V2Module): AdaptedPlugin {
  const { manifest } = module;
  const inject: Record<string, { range: string }> = {};
  for (const consume of manifest.consumes) {
    if (consume.optional !== true) inject[consume.token] = { range: consume.range };
  }
  return {
    name: typeof module.name === 'string' && module.name !== '' ? module.name : manifest.id,
    inject,
    Config: manifest.config,
    manifest,
    async apply(ctx: Context, config: unknown): Promise<void> {
      const controller = new AbortController();
      const disposers: Array<() => void> = [];
      ctx.effect(
        () => () => {
          controller.abort();
          for (const dispose of disposers.splice(0).reverse()) dispose();
        },
        'v2.teardown',
      );
      const handles: Record<string, unknown> = {
        log: { info: (message: string) => ctx.logger.info(message) },
      };
      for (const consume of manifest.consumes) {
        const found: unknown =
          consume.optional === true
            ? ctx.get(consume.token)
            : (ctx as unknown as Record<string, unknown>)[consume.token];
        if (typeof found === 'object' && found !== null) {
          handles[consume.token] = handleOf(found, disposers);
        }
      }
      const provided: unknown = await (module.apply as (...args: unknown[]) => unknown)(
        handles,
        config,
        controller.signal,
      );
      for (const provide of manifest.provides) {
        const value = (provided as Record<string, unknown> | undefined)?.[provide.token];
        if (typeof value !== 'object' || value === null) {
          throw new Error(
            `${manifest.id} 的 manifest 宣告提供 ${provide.token}，apply 卻沒有回傳它`,
          );
        }
        provideService(ctx, provide.token, provide.version, value);
      }
    },
  };
}

/** 讓這個 Loader 把 v2 模組轉接成 Cordis 插件；其餘模組照舊。 */
export function installV2Adapter(loader: { unwrapExports(exports: unknown): unknown }): void {
  const original = loader.unwrapExports.bind(loader);
  loader.unwrapExports = (exports) => {
    const unwrapped = original(exports);
    return isV2Module(unwrapped) ? adaptV2Module(unwrapped) : unwrapped;
  };
}
