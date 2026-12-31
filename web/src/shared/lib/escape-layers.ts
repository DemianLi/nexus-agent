import { createContext, useContext, useEffect, useRef } from 'react';

type Close = () => void;

/** 一頁裡一層一層疊上去的東西，後掛的在後面。按 Escape 只收最上面那一層，都沒有了才輪到整頁。 */
export const EscapeLayers = createContext<Close[] | undefined>(undefined);

/** 收掉最上面那一層；一層都沒有就回 `false`。 */
export function closeTopLayer(layers: readonly Close[]): boolean {
  const close = layers.at(-1);
  close?.();
  return close !== undefined;
}

/** 掛著的期間是一層，按 Escape 就叫 `close`。外面沒有 {@link EscapeLayers} 就沒有作用。 */
export function useEscapeLayer(close: Close): void {
  const layers = useContext(EscapeLayers);
  const latest = useRef(close);
  useEffect(() => {
    latest.current = close;
  });
  useEffect(() => {
    if (layers === undefined) return;
    const layer = () => latest.current();
    layers.push(layer);
    return () => void layers.splice(layers.indexOf(layer), 1);
  }, [layers]);
}
