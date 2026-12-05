import type { ThreadSummary } from '@nexus/wire';

import type { ThreadManagement } from '@/features/threads/management';
import type { ThreadDirectory } from '@/features/threads/use-directory';

export function fakeDirectory(
  items: readonly ThreadSummary[],
  overrides: Partial<ThreadDirectory> = {},
): ThreadDirectory {
  return {
    listing: { kind: 'ok', result: { items, unreadable: 0 } },
    statusOf: () => undefined,
    blankOf: (item) => item.blank,
    refresh: () => undefined,
    placeholders: [],
    addPlaceholder: () => undefined,
    pushedSets: {},
    loadMore: () => undefined,
    loadingMore: false,
    ensureRows: () => undefined,
    findTitles: () => Promise.resolve(undefined),
    removals: 0,
    ...overrides,
  };
}

export function fakeManagement(overrides: Partial<ThreadManagement> = {}): ThreadManagement {
  return {
    pinnedIds: [],
    archivedIds: new Set(),
    titles: new Map(),
    onPin: async () => undefined,
    onUnpin: async () => undefined,
    onArchive: async () => undefined,
    onUnarchive: async () => undefined,
    onRename: async () => undefined,
    ...overrides,
  };
}
