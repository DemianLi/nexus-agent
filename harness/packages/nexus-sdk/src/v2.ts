/**
 * 新契約的插件型別（`@nexus/sdk/v2`，設計 `docs/design/plugin-contract-and-kernel.md` K1、K2、K3）：
 * 插件 = manifest ＋ `apply(handles, config, signal)`。
 *
 * @module
 */

import type { z } from 'zod';

import { defineManifest } from './manifest.js';
import type { Manifest, Provide } from './manifest.js';

declare const phantom: unique symbol;

/** 葉子永遠給的 handle：日誌。不用在 manifest 宣告。 */
export interface LogHandle {
  info(message: string): void;
}

/** 每一列都拿得到、不必宣告的 handle。 */
export interface BaseHandles {
  readonly log: LogHandle;
}

/** `consumes` 的一項：token 名、範圍、handle 的型別（只在型別層）。 */
export interface HandleDecl<N extends string = string, H = unknown, O extends boolean = boolean> {
  readonly token: N;
  readonly range: string;
  readonly optional?: O;
  /** `host`：由宿主提供的介面（見 {@link Consume.provider}）。 */
  readonly provider?: 'host';
  readonly [phantom]?: H;
}

/** `provides` 的一項：token 名、契約版本、提供出去的服務型別（只在型別層）。 */
export interface ProvideDecl<N extends string = string, S = unknown> extends Provide {
  readonly token: N;
  readonly [phantom]?: S;
}

/**
 * 宣告一個依賴。先給 handle 的型別、再給名字與範圍：
 *
 * ```ts
 * const tools = defineHandle<ToolsHandle>('tools', '^2.0.0');
 * const metrics = defineHandle<Metrics>()('metrics', '^1.0.0', { optional: true });
 * ```
 *
 * @returns 收名字與範圍的函式；它回的 plain object 就是 manifest `consumes` 的一項。
 */
export function defineHandle<H>(): <const N extends string, const O extends boolean = false>(
  token: N,
  range: string,
  options?: { readonly optional?: O; readonly provider?: 'host' },
) => HandleDecl<N, H, O> {
  return (token, range, options) => ({
    token,
    range,
    ...(options?.optional !== undefined && { optional: options.optional }),
    ...(options?.provider !== undefined && { provider: options.provider }),
  });
}

/** 宣告一個提供出去的服務。 */
export function defineProvide<S>(): <const N extends string>(
  token: N,
  version: string,
) => ProvideDecl<N, S> {
  return (token, version) => ({ token, version });
}

declare const eventTable: unique symbol;

/** manifest 的 `subscribes`：事件名清單，另帶事件表（只在型別層）。用 {@link defineSubscribes} 造。 */
export type Subscriptions<E = unknown, N extends string = string> = readonly N[] & {
  readonly [eventTable]: E;
};

/**
 * 宣告要訂閱的事件。先給事件表、再給名字，名字只收表裡有的：
 *
 * ```ts
 * const subscribes = defineSubscribes<Events>('tools/execute', 'agent/turn-stopping');
 * ```
 */
export function defineSubscribes<E>(): <const N extends keyof E & string>(
  ...names: N[]
) => Subscriptions<E, N> {
  return <const N extends keyof E & string>(...names: N[]) =>
    names as readonly N[] as Subscriptions<E, N>;
}

/** 宣告了 `subscribes` 的列拿到的 handle。 */
export interface EventsHandle<E, N extends keyof E> {
  /**
   * 掛一位監聽者；派發方式照那個事件的宣告。只收 manifest 的 `subscribes` 列的名字，其他回 `Denied`。
   *
   * 停用或拿掉那一列時撤。只換設定時，開著的對話沿用這一筆到收掉為止。
   *
   * @returns 退訂這一筆的函式，開著的對話也撤。例外：這一列已經卸載（換過設定，`signal` 已中止）之後才叫，不撤開著的對話。
   *   所以「聽一次就退訂」要自己記聽過了沒，不能只靠它。
   */
  on<K extends N>(name: K, listener: E[K]): () => void;
}

type EventHandlesOf<S> =
  S extends Subscriptions<infer E, infer N>
    ? [N] extends [never]
      ? unknown
      : { readonly events: EventsHandle<E, N & keyof E> }
    : unknown;

type HandleOf<D> = D extends HandleDecl<string, infer H, boolean> ? H : never;

/** 必要依賴的 handle 是必要屬性、`optional: true` 的是可選屬性；另加每列都有的 {@link BaseHandles}。 */
export type HandlesOf<C extends readonly HandleDecl[]> = BaseHandles & {
  readonly [
    D in C[number] as D extends { readonly optional?: infer O }
      ? true extends O
        ? never
        : D['token']
      : never
  ]: HandleOf<D>;
} & {
  readonly [
    D in C[number] as D extends { readonly optional?: infer O }
      ? true extends O
        ? D['token']
        : never
      : never
  ]?: HandleOf<D>;
};

type ServiceOf<D> = D extends ProvideDecl<string, infer S> ? S : never;

/** `provides` 宣告的服務，以 token 名為鍵；沒提供任何服務就是 `void`。 */
export type ProvidedOf<P extends readonly ProvideDecl[]> = [P[number]] extends [never]
  ? void
  : { readonly [D in P[number] as D['token']]: ServiceOf<D> };

/** v2 的 manifest：`consumes`、`provides` 帶型別，`contract` 固定是 `'v2'`。 */
export interface ManifestV2<
  C extends readonly HandleDecl[] = readonly HandleDecl[],
  P extends readonly ProvideDecl[] = readonly ProvideDecl[],
  Cfg extends z.ZodObject = z.ZodObject,
  S extends Subscriptions<unknown, string> = Subscriptions<unknown, string>,
> extends Omit<Manifest, 'consumes' | 'provides' | 'config' | 'contract' | 'subscribes'> {
  readonly contract: 'v2';
  readonly consumes: C;
  readonly provides: P;
  readonly config: Cfg;
  readonly subscribes?: S;
}

const definedAt = new WeakMap<object, string>();

/**
 * `manifest` 是在哪裡用 {@link defineManifestV2} 宣告的：呼叫那一格的 stack 原樣（含主機上的路徑），
 * 不是經它宣告的回 `undefined`。送出行程之前由呼叫者轉成套件內的相對路徑（設計第 6 節 A7）。
 */
export function definitionFrameOf(manifest: object): string | undefined {
  return definedAt.get(manifest);
}

/** 宣告一份 v2 manifest：只為了讓型別推得出來，執行期原樣回傳；另外記下呼叫它的位置（{@link definitionFrameOf}）。 */
export function defineManifestV2<
  const C extends readonly HandleDecl[],
  const P extends readonly ProvideDecl[],
  Cfg extends z.ZodObject,
  S extends Subscriptions<unknown, string> = Subscriptions<unknown, never>,
>(manifest: ManifestV2<C, P, Cfg, S>): ManifestV2<C, P, Cfg, S> {
  defineManifest(manifest);
  const frame = new Error().stack?.split('\n')[2];
  if (frame !== undefined) definedAt.set(manifest, frame.trim());
  return manifest;
}

/** `apply` 的回傳：沒提供服務就不回東西，有就回 `provides` 宣告的那幾個。 */
export type ApplyResult<P extends readonly ProvideDecl[]> = ProvidedOf<P> | Promise<ProvidedOf<P>>;

/** 一顆 v2 插件。 */
export interface PluginV2<M extends ManifestV2> {
  readonly manifest: M;
  apply(
    handles: HandlesOf<M['consumes']> & EventHandlesOf<NonNullable<M['subscribes']>>,
    config: z.output<M['config']>,
    signal: AbortSignal,
  ): ApplyResult<M['provides']>;
}

/** 宣告一顆 v2 插件；`apply` 的 `handles` 與 `config` 型別由 `manifest` 推出來。 */
export function definePluginV2<const M extends ManifestV2>(plugin: PluginV2<M>): PluginV2<M> {
  return plugin;
}

/** 葉子薄層收的形狀：驗設定、manifest 的 `provides` 與 `apply`。 */
export interface LeafShape {
  readonly config: { parse(raw: unknown): unknown };
  readonly provides: readonly Provide[];
  readonly subscribes: readonly string[];
  apply(handles: never, config: never, signal: AbortSignal): unknown;
}

/** 把 v2 插件轉成葉子薄層（`KernelLeaf`）收的形狀：設定 schema 與 `provides` 取自 manifest，不另寫第二份。 */
export function leafShapeOf<M extends ManifestV2>(plugin: PluginV2<M>): LeafShape {
  return {
    config: plugin.manifest.config,
    provides: plugin.manifest.provides.map(({ token, version }) => ({ token, version })),
    subscribes: plugin.manifest.subscribes ?? [],
    apply: (handles, config, signal) =>
      (plugin.apply as (...args: unknown[]) => unknown)(handles, config, signal),
  };
}

export { HOOKS, NO_VALUE, defineHooks } from './hooks.js';
export type { HookContract, HookName } from './hooks.js';
export { contractOf } from './manifest.js';
export type { Contract, Manifest } from './manifest.js';
export { declareSubmitChecks } from './submit-checks.js';
