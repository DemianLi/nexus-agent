import type { Manifest } from '@nexus/sdk';

import { markLeafInternal } from './call-site.js';

markLeafInternal(import.meta.url);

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

/**
 * 組合模式的葉子把這幾個方法的登記先記著，內核提交成功後才真的登記（`kernel-leaf-host.ts`），失敗只少那一筆、不報回內核。
 * Cordis 樹在 `apply` 裡當場登記，同一個失敗會讓整列掉。`gate` 那幾支葉子當場就查授權，不在內。
 */
const DEFERRED_IN_KERNEL: ReadonlySet<PropertyKey> = new Set([
  'register',
  'onResult',
  'addSource',
  'join',
  'preStep',
]);

const deferredFailures = new WeakSet<object>();

/** 這個錯是不是某一筆「葉子會延後做」的登記拋的。 */
export function isDeferredRegistrationFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && deferredFailures.has(error);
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
        let result: unknown;
        try {
          result = Reflect.apply(value, target, args);
        } catch (error) {
          if (DEFERRED_IN_KERNEL.has(property) && error instanceof Error) {
            deferredFailures.add(error);
          }
          throw error;
        }
        if (typeof result === 'function') keep(result as () => void);
        return result;
      };
    },
  });
}
