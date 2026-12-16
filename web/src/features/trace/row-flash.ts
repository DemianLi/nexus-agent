/**
 * 觀測分頁裡「捲到那一列、短暫高亮」：時間線點一段時用（`groups.tsx`）。高亮沿用「看這一輪」那一圈（`data-revealed`，
 * `solid-glass.overrides.css`），亮的時間也同一個數字；同時只亮一列，換一列就收掉上一列（同對話區的定位，`features/transcript/locate.ts`）。
 *
 * @module
 */

/** 「看這一輪」與時間線點一段之後，那一圈亮多久。 */
export const REVEAL_HIGHLIGHT_MS = 3000;

let marked: { item: HTMLElement; timer: ReturnType<typeof setTimeout> } | undefined;

/** 捲到這一列（瞬間到位，§9）並亮一下。 */
export function flashRow(item: HTMLElement): void {
  if (marked !== undefined) {
    clearTimeout(marked.timer);
    marked.item.removeAttribute('data-revealed');
  }
  item.scrollIntoView({ block: 'center' });
  item.setAttribute('data-revealed', '');
  marked = {
    item,
    timer: setTimeout(() => {
      item.removeAttribute('data-revealed');
      marked = undefined;
    }, REVEAL_HIGHLIGHT_MS),
  };
}
