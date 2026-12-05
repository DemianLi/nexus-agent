import { ContractService, defineToken } from '@nexus/sdk';
import type { Manifest } from '@nexus/sdk';
import type { Context } from '@nexus/cordis';

import { asTreeModule } from './cordis-system-prompt.js';

export interface V2Module {
  readonly name?: unknown;
  readonly manifest: Manifest;
  readonly apply: (handles: never, config: never, signal: AbortSignal) => unknown;
}

export function isV2Module(namespace: unknown): namespace is V2Module {
  if (typeof namespace !== 'object' || namespace === null) return false;
  const manifest = (namespace as { manifest?: unknown }).manifest;
  if (typeof manifest !== 'object' || manifest === null) return false;
  return (manifest as { contract?: unknown }).contract === 'v2';
}

export interface AdaptedPlugin {
  readonly name: string;
  readonly inject: Record<string, { range: string }>;
  readonly Config: Manifest['config'];
  readonly manifest: Manifest;
  readonly [key: string]: unknown;
}

/** 包一個 handle：方法回傳函式的，就是 disposer，交給 `keep` 保管。 */
export function handleCollectingDisposers(
  service: object,
  keep: (dispose: () => void) => void,
): object {
  return new Proxy(service, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (typeof result === 'function') keep(result as () => void);
        return result;
      };
    },
  });
}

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
      if (key in instance) continue;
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

/** 宿主那一側接轉接層的訂閱。授權由實作這一側判：轉接層只知道 manifest，認不得那一列是哪個模組。 */
export interface V2EventHost {
  /** @returns 撤掉這一筆的函式。 */
  listen(ctx: Context, name: string, listener: unknown): () => void;
}

/**
 * 轉接後 `apply` 掛上時才取 handle（選配的每次讀才取）；卸載時先 abort `signal`，再逆序呼叫 handle 方法回傳的函式。
 *
 * manifest 有 `subscribes` 就給 `events` handle：沒宣告的名字拋 Denied，沒給 `events` 時拋 Unavailable。
 */
export function adaptV2Module(module: V2Module, events?: V2EventHost): AdaptedPlugin {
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
      const wrap = (found: unknown): unknown =>
        found === undefined
          ? undefined
          : handleCollectingDisposers(found as object, (dispose) => disposers.push(dispose));
      for (const consume of manifest.consumes) {
        if (consume.optional === true) {
          Object.defineProperty(handles, consume.token, {
            enumerable: ctx.get(consume.token) !== undefined,
            get: () => wrap(ctx.get(consume.token)),
          });
          continue;
        }
        handles[consume.token] = wrap((ctx as unknown as Record<string, unknown>)[consume.token]);
      }
      const subscribes = manifest.subscribes ?? [];
      if (subscribes.length > 0) {
        handles['events'] = {
          on: (name: string, listener: unknown): (() => void) => {
            if (!subscribes.includes(name)) {
              throw new Error(
                `${manifest.id} 沒在 manifest 的 subscribes 宣告 ${name}，events.on 回 Denied`,
              );
            }
            if (events === undefined) {
              throw new Error(`${manifest.id} 的訂閱沒有宿主接，events.on 回 Unavailable`);
            }
            const undo = events.listen(ctx, name, listener);
            disposers.push(undo);
            return undo;
          },
        };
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

/** 改寫這個 Loader 實例的 `unwrapExports`：v2 模組換成 Cordis 插件，其餘原樣。只用在 single 模式的樹。 */
export function installV2Adapter(
  loader: { unwrapExports(exports: unknown): unknown },
  events?: V2EventHost,
): void {
  const original = loader.unwrapExports.bind(loader);
  loader.unwrapExports = (exports) => {
    const unwrapped = asTreeModule(original(exports));
    return isV2Module(unwrapped) ? adaptV2Module(unwrapped, events) : unwrapped;
  };
}
