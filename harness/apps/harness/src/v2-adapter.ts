import { defineToken } from '@nexus/sdk';
import { ContractService } from '@nexus/sdk/contract';
import { hostInterfaceOf } from '@nexus/tool-adapter';
import type { Manifest } from '@nexus/sdk';
import type { Context } from '@nexus/cordis';

import type { EndSubscription } from './row-subscriptions.js';
import { asTreeModule, isTreeModule } from './cordis-system-prompt.js';
import { handleCollectingDisposers, isV2Module } from './v2-module.js';
import type { V2Module } from './v2-module.js';

export interface AdaptedPlugin {
  readonly name: string;
  readonly inject: Record<string, { range: string }>;
  readonly Config: Manifest['config'];
  readonly manifest: Manifest;
  readonly [key: string]: unknown;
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
  /** @returns 撤掉這一筆的函式，撤的時候說明是列卸載還是插件自己退訂。 */
  listen(ctx: Context, name: string, listener: unknown): EndSubscription;
}

/**
 * 轉接後 `apply` 掛上時才取 handle（選配的每次讀才取）；卸載時先 abort `signal`，再逆序呼叫 handle 方法回傳的函式。
 *
 * manifest 有 `subscribes` 就給 `events` handle：沒宣告的名字拋 Denied，沒給 `events` 時拋 Unavailable。
 */
/** 一列在 Cordis 樹上最近一次 `apply` 跟組合模式的葉子可能不同的地方，以那一列的 fiber 為鍵。 */
export interface ApplyObservation {
  /** 有一筆葉子會延後的登記（`v2-module.ts` 的 `DEFERRED_IN_KERNEL`）當場拋過，插件接住了也算。 */
  deferredRegistrationFailed: boolean;
  /** 宣告了、這裡卻拿不到的服務（只可能是選配的：必要的缺了不會跑 `apply`）。 */
  readonly absent: Set<string>;
}

const observations = new WeakMap<object, ApplyObservation>();

/** `apply` 沒跑過的列回 `undefined`。 */
export function applyObservationOf(fiber: object): ApplyObservation | undefined {
  return observations.get(fiber);
}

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
      const observed: ApplyObservation = {
        deferredRegistrationFailed: false,
        absent: new Set(),
      };
      observations.set(ctx.fiber, observed);
      const handles: Record<string, unknown> = {
        log: { info: (message: string) => ctx.logger.info(message) },
      };
      const wrap = (found: unknown): unknown =>
        found === undefined
          ? undefined
          : handleCollectingDisposers(
              found as object,
              (dispose) => disposers.push(dispose),
              () => {
                observed.deferredRegistrationFailed = true;
              },
            );
      for (const consume of manifest.consumes) {
        if (consume.provider === 'host') {
          handles[consume.token] = {
            forThread: (thread: object) => Promise.resolve(hostInterfaceOf(thread, consume.token)),
          };
          continue;
        }
        if (consume.optional === true) {
          if (ctx.get(consume.token) === undefined) observed.absent.add(consume.token);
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
            const end = events.listen(ctx, name, listener);
            disposers.push(() => end('row'));
            // 插件在 `signal` 中止時順手退訂的，也是列卸載。
            return () => end(controller.signal.aborted ? 'row' : 'plugin');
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
    if (isTreeModule(unwrapped)) return unwrapped;
    return isV2Module(unwrapped) ? adaptV2Module(unwrapped, events) : unwrapped;
  };
}
