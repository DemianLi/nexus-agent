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
