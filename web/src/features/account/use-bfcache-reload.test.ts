import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useBfcacheReload } from '@/features/account/use-bfcache-reload';

afterEach(cleanup);

describe('useBfcacheReload', () => {
  it('從 bfcache 還原（persisted）就重新載入；一般的 pageshow 不動；卸載後不再聽', () => {
    const reload = vi.fn();
    const { unmount } = renderHook(() => useBfcacheReload(reload));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    expect(reload).not.toHaveBeenCalled();
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(reload).toHaveBeenCalledTimes(1);
    unmount();
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
