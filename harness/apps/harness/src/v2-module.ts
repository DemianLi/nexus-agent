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
