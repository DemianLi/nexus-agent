/**
 * 延後載入（`React.lazy`）的那一塊外面包的殼（[#3935](https://github.com/DemianLi/nexus-agent/issues/3935)）：
 * 載入中畫 `fallback`，載不到畫 `failed`。
 *
 * **錯誤那一半是承重的**：server 升級後，開著的舊頁面要的 chunk 已經不在，沒有 error boundary 的話整個畫面會被卸掉。
 * `React.lazy` 會記住失敗的那一次，要重新整理才會再抓。
 */

import { Component, Suspense } from 'react';
import type { ReactNode } from 'react';

class Failed extends Component<
  { readonly fallback: ReactNode; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function Deferred({
  fallback,
  failed,
  children,
}: {
  readonly fallback: ReactNode;
  readonly failed: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <Failed fallback={failed}>
      <Suspense fallback={fallback}>{children}</Suspense>
    </Failed>
  );
}

export const PANEL_LOADING_TEXT = '正在讀取…';
export const PANEL_LOAD_FAILED_TEXT = '讀不到這一頁，重新整理後再試。';

/** 右側欄分頁的延後載入：外觀同分頁自己的讀取中那一格。讀取中不開 live region（§8）。 */
export function DeferredPanel({ children }: { readonly children: ReactNode }) {
  return (
    <Deferred
      fallback={<p className="text-muted-foreground px-4 py-4 text-body">{PANEL_LOADING_TEXT}</p>}
      failed={
        <p role="alert" className="text-muted-foreground px-4 py-4 text-body">
          {PANEL_LOAD_FAILED_TEXT}
        </p>
      }
    >
      {children}
    </Deferred>
  );
}
