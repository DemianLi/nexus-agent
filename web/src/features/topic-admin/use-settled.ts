import { useEffect, useState } from 'react';

/** 畫面換了之後多久才收下一次按：人看到換了、來得及收手之前按下去的，按的是原本在那裡的鈕。 */
export const SETTLE_MS = 500;

/**
 * 畫面是不是停下來了。`layout` 一變就是 `false`，過 {@link SETTLE_MS} 沒再變才是 `true`；剛掛上時是 `true`。
 *
 * 做完一個動作會讓別的鈕移到游標底下的地方用它：還沒停下來時那些鈕不收，連按兩下才不會按到兩個。
 */
export function useSettled(layout: string | boolean): boolean {
  const [seen, setSeen] = useState(layout);
  const [settled, setSettled] = useState(true);
  // 在畫出來之前就改：換過的畫面從第一格起就不收。
  if (seen !== layout) {
    setSeen(layout);
    setSettled(false);
  }
  useEffect(() => {
    if (settled) return;
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [layout, settled]);
  return settled;
}
