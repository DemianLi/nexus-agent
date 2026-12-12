/**
 * 延後載入（#3935）的模組先抓好：`React.lazy` 只有第一次畫會停在讀取中，抓到之後同一個測試檔裡都同步畫出來。
 * 同步斷言的測試在檔頭叫一次。讀取中那一格本身由 `shared/blocks/deferred.test.tsx` 量。
 */

import { emptyConversation } from '@nexus/wire';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, vi } from 'vitest';

import { MarkdownText } from '@/shared/markdown/text';
import { memoryStorage, mountTrace } from '@/test/right-sidebar';

export function warmTracePanel(): void {
  beforeAll(async () => {
    vi.stubGlobal('localStorage', memoryStorage());
    mountTrace(emptyConversation());
    await screen.findByTestId('right-sidebar-panel-trace');
    cleanup();
    vi.unstubAllGlobals();
  });
}

export function warmKatex(): void {
  beforeAll(async () => {
    const view = render(<MarkdownText headingBase={1} text="$x$" />);
    await waitFor(() => {
      if (view.container.querySelector('.katex') === null) throw new Error('KaTeX 還沒到');
    });
    cleanup();
  });
}
