import type { ReactNode } from 'react';

import { RightSidebarPanel, RightSidebarProvider } from '@/app/right-sidebar/right-sidebar';
import type { RightSidebarSources } from '@/shared/right-sidebar/api';
import { memoryStorage } from '@/test/memory-storage';

/**
 * 卡片連同右側欄一起畫（#640）：卡片的鈕打開的分頁畫在同一棵樹裡，測試照樣找得到。
 *
 * jsdom 沒有 `matchMedia`，`useIsMobile` 當成桌面，所以這裡畫的是**停靠**那一種；覆蓋那一種要自己 stub
 * `matchMedia`（見 `right-sidebar.test.tsx`）。
 */
export function WithRightSidebar({
  sources,
  threadId = 't',
  children,
}: {
  sources: RightSidebarSources;
  threadId?: string;
  children: ReactNode;
}) {
  return (
    <RightSidebarProvider threadId={threadId} sources={sources}>
      {children}
      <RightSidebarPanel />
    </RightSidebarProvider>
  );
}

export { memoryStorage };
