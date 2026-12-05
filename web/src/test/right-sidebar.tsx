import type { ConversationState } from '@nexus/wire';
import { cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, vi } from 'vitest';

import {
  RightSidebarPanel,
  RightSidebarProvider,
  RightSidebarToggle,
} from '@/app/right-sidebar/right-sidebar';
import { createConversationStore } from '@/shared/connection/conversation-store';
import type { RightSidebarSources } from '@/shared/right-sidebar/api';
import { LAYOUT_KEY_PREFIX } from '@/shared/right-sidebar/layout';
import type { SidebarLayout } from '@/shared/right-sidebar/layout';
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

/** 停靠著觀測分頁的版面。 */
export const TRACE_LAYOUT: SidebarLayout = {
  open: true,
  tabs: [{ kind: 'trace' }],
  active: 'trace',
};

/** 觀測分頁測試的開場，在測試檔的模組層呼叫：每條測試一份新的 `localStorage`，結束清掉畫面與 stub。 */
export function registerTraceHooks(): void {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });
}

/** 掛上右側欄並直接停在觀測分頁；`extra` 補上對話以外的資料來源。 */
export function mountTrace(
  state: ConversationState,
  extra: Omit<RightSidebarSources, 'conversation'> = {},
) {
  localStorage.setItem(LAYOUT_KEY_PREFIX + 't', JSON.stringify(TRACE_LAYOUT));
  return render(
    <WithRightSidebar sources={{ conversation: createConversationStore(state), ...extra }}>
      <RightSidebarToggle />
    </WithRightSidebar>,
  );
}
