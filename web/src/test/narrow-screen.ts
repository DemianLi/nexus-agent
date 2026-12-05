import { vi } from 'vitest';

/** 讓每個 media query 都命中：jsdom 沒有 `matchMedia`，`useIsMobile` 因此走窄螢幕那一支。 */
export function stubNarrowScreen(): void {
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: true,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}
