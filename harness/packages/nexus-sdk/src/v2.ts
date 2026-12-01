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
 * const tools = defineHandle<ToolsHandle>()('tools', '^2.0.0');
 * const metrics = defineHandle<Metrics>()('metrics', '^1.0.0', { optional: true });
 * ```
 *
 * @returns 收名字與範圍的函式；它回的 plain object 就是 manifest `consumes` 的一項。
 */
export function defineHandle<H>(): <const N extends string, const O extends boolean = false>(
  token: N,
  range: string,
  options?: { readonly optional?: O },
) => HandleDecl<N, H, O> {
  return (token, range, options) =>
    options?.optional === undefined
      ? { token, range }
      : { token, range, optional: options.optional };
}

/** 宣告一個提供出去的服務。 */
export function defineProvide<S>(): <const N extends string>(
  token: N,
  version: string,
) => ProvideDecl<N, S> {
  return (token, version) => ({ token, version });
}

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
> extends Omit<Manifest, 'consumes' | 'provides' | 'config' | 'contract'> {
  readonly contract: 'v2';
  readonly consumes: C;
  readonly provides: P;
  readonly config: Cfg;
}

/** 宣告一份 v2 manifest：只為了讓型別推得出來，執行期原樣回傳。 */
export function defineManifestV2<
  const C extends readonly HandleDecl[],
  const P extends readonly ProvideDecl[],
  Cfg extends z.ZodObject,
>(manifest: ManifestV2<C, P, Cfg>): ManifestV2<C, P, Cfg> {
  defineManifest(manifest);
  return manifest;
}

/** `apply` 的回傳：沒提供服務就不回東西，有就回 `provides` 宣告的那幾個。 */
export type ApplyResult<P extends readonly ProvideDecl[]> = ProvidedOf<P> | Promise<ProvidedOf<P>>;

/** 一顆 v2 插件。 */
export interface PluginV2<M extends ManifestV2> {
  readonly manifest: M;
  apply(
    handles: HandlesOf<M['consumes']>,
    config: z.output<M['config']>,
    signal: AbortSignal,
  ): ApplyResult<M['provides']>;
}

/** 宣告一顆 v2 插件；`apply` 的 `handles` 與 `config` 型別由 `manifest` 推出來。 */
export function definePluginV2<const M extends ManifestV2>(plugin: PluginV2<M>): PluginV2<M> {
  return plugin;
}

/** 葉子薄層收的形狀：驗設定與 `apply`。 */
export interface LeafShape {
  readonly config: { parse(raw: unknown): unknown };
  apply(handles: never, config: never, signal: AbortSignal): void | Promise<void>;
}

/** 把 v2 插件轉成葉子薄層（`KernelLeaf`）收的形狀：設定 schema 取自 manifest，不另寫第二份。 */
export function leafShapeOf<M extends ManifestV2>(plugin: PluginV2<M>): LeafShape {
  return {
    config: plugin.manifest.config,
    async apply(handles, config, signal) {
      const provided = await (plugin.apply as (...args: unknown[]) => unknown)(
        handles,
        config,
        signal,
      );
      if (plugin.manifest.provides.length > 0 || provided !== undefined) {
        throw new Error(
          `${plugin.manifest.id} 提供服務：葉子到內核的提供服務路線還沒有，回傳的服務不會被收下`,
        );
      }
    },
  };
}

export { contractOf } from './manifest.js';
export type { Contract, Manifest } from './manifest.js';
