import { useEffect, useRef } from 'react';

import { reloadPage } from '@/features/account/navigation';

/**
 * 頁面從 bfcache 還原（`pageshow` 的 `persisted`）就重新載入：登出之後按上一頁，瀏覽器會把整頁原樣端回來，對話還在畫面上。
 * 重新載入會再問一次 serve，沒登入就被轉去登入頁。一般的載入（`persisted` 是 false）不動。
 */
export function useBfcacheReload(reload: () => void = reloadPage): void {
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) reloadRef.current();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);
}
