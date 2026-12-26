/**
 * 跳過連結（§8）：頁面的第一個 Tab 停點，按下去焦點跳過前面的側欄、落到 `targetId` 那一塊。平常是 sr-only，焦點在它上面才浮在
 * 左上角；樣子只用現有的 token（`bg-popover`、`text-ui`，焦點外框照 §5 的全域規則）。
 *
 * 目標只在落焦點的期間帶 `tabindex="-1"`，焦點一離開就拿掉：一直掛著的話，點到它裡面的空白處焦點會落在它上面而不是 body，
 * 「焦點掉了才搬」的判斷（`features/status/pending-swap.tsx`、`shared/lib/use-focus-handoff.ts`）就不搬了。
 * 目標本來就停得上焦點的不動。
 */

import type { MouseEvent, ReactNode } from 'react';

export function SkipLink({
  targetId,
  children,
}: {
  /** 焦點要落的那一塊的 `id`。 */
  readonly targetId: string;
  readonly children: ReactNode;
}) {
  const skip = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    const target = document.getElementById(targetId);
    if (target === null) return;
    if (!target.hasAttribute('tabindex')) {
      target.setAttribute('tabindex', '-1');
      target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true });
    }
    target.focus();
  };

  return (
    <a
      href={`#${targetId}`}
      onClick={skip}
      className="bg-popover text-popover-foreground fixed top-2 left-2 z-50 rounded-lg px-3 py-2 text-ui not-focus:sr-only"
    >
      {children}
    </a>
  );
}
