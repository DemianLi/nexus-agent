/**
 * 觀測分頁上面插進東西（新的一輪、上一輪的標頭換一種畫法、最新一輪長列）時，讀者正在看的那一個元素留在原地。
 * 自己補位移：瀏覽器的 scroll anchoring 在 `scrollTop` 是 0 時不做、Safari 沒有，所以面板把它關掉，只由這裡補（不會疊加）。
 * 用 class：只有 `getSnapshotBeforeUpdate` 拿得到 DOM 改動前的位置。
 *
 * @module
 */

import { Component } from 'react';
import type { ReactNode, RefObject } from 'react';

import { focusLost } from '@/shared/lib/use-focus-handoff';

interface Anchor {
  readonly element: Element;
  readonly top: number;
  readonly turnKey: string | undefined;
  readonly focused: boolean;
}

const CANDIDATES =
  '[data-row-key], [data-testid="trace-turn-head"], [data-testid="trace-digests"], [data-testid="trace-digest"]';

/** 焦點在某一輪裡而且看得見就是它；否則捲下去了就是畫面上第一個東西；停在最上面沒有焦點是在等新的，不固定。 */
function anchorOf(pane: HTMLElement): Anchor | null {
  const box = pane.getBoundingClientRect();
  const active = document.activeElement;
  const turnKeyOf = (element: Element) =>
    element.closest<HTMLElement>('[data-turn-key]')?.dataset['turnKey'];
  const anchor = (element: Element, focused: boolean): Anchor => ({
    element,
    top: element.getBoundingClientRect().top,
    turnKey: turnKeyOf(element),
    focused,
  });
  if (active !== null && pane.contains(active) && turnKeyOf(active) !== undefined) {
    const rect = active.getBoundingClientRect();
    if (rect.bottom >= box.top && rect.top <= box.bottom) return anchor(active, true);
  }
  if (pane.scrollTop <= 0) return null;
  const first = [...pane.querySelectorAll(CANDIDATES)].find(
    (element) => element.getBoundingClientRect().bottom > box.top,
  );
  return first === undefined ? null : anchor(first, false);
}

export class ScrollKeeper extends Component<{
  pane: RefObject<HTMLElement | null>;
  children: ReactNode;
}> {
  override getSnapshotBeforeUpdate(): Anchor | null {
    const pane = this.props.pane.current;
    return pane === null ? null : anchorOf(pane);
  }

  override componentDidUpdate(_props: unknown, _state: unknown, anchor: Anchor | null): void {
    const pane = this.props.pane.current;
    if (pane === null || anchor === null) return;
    let element: Element | null | undefined = anchor.element;
    // 標題換了元素（最新一輪的 `h2` 變成收合列的鈕）：找同一輪的新標題，焦點跟著過去。
    if (!element.isConnected) {
      element = [...pane.querySelectorAll<HTMLElement>('[data-turn-key]')]
        .find((turn) => turn.dataset['turnKey'] === anchor.turnKey)
        ?.querySelector<HTMLElement>('[data-reveal-target]');
      if (anchor.focused && focusLost())
        (element as HTMLElement | null)?.focus({ preventScroll: true });
    }
    if (element === null || element === undefined) return;
    const moved = element.getBoundingClientRect().top - anchor.top;
    if (moved !== 0) pane.scrollTop += moved;
  }

  override render(): ReactNode {
    return this.props.children;
  }
}
