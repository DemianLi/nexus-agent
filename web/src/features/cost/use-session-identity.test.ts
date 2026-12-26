import type { ThreadListOutcome, ThreadSummary, WireClient } from '@nexus/wire';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useSessionIdentity } from '@/features/cost/use-session-identity';
import { stubClient } from '@/test/stub-client';

const row = (over: Partial<ThreadSummary> = {}): ThreadSummary => ({
  threadId: 't1',
  updatedAt: 2_000,
  running: false,
  blank: false,
  ...over,
});
const ok = (items: ThreadSummary[]): ThreadListOutcome => ({
  kind: 'ok',
  result: { unreadable: 0, items },
});

describe('useSessionIdentity（#3926）', () => {
  it('清單上有這一列：直接用，打開時不再抓', () => {
    const listThreads = vi.fn<WireClient['listThreads']>();
    const { result } = renderHook(() =>
      useSessionIdentity(stubClient({ listThreads }), 't1', row({ createdAt: 1_000, cwd: '/srv' })),
    );
    expect(result.current.identity).toEqual({ threadId: 't1', createdAt: 1_000, cwd: '/srv' });
    result.current.fill();
    expect(listThreads).not.toHaveBeenCalled();
  });

  it('清單上的列只有其中一格：已經算有，不再抓', () => {
    const listThreads = vi.fn<WireClient['listThreads']>();
    for (const listed of [row({ createdAt: 1_000 }), row({ cwd: '/srv' })]) {
      const { result } = renderHook(() =>
        useSessionIdentity(stubClient({ listThreads }), 't1', listed),
      );
      result.current.fill();
    }
    expect(listThreads).not.toHaveBeenCalled();
  });

  it('這一頁新開的（清單上沒有）：打開時照 id 補抓，補到就畫', async () => {
    const listThreads = vi.fn(async () => ok([row({ createdAt: 1_000, cwd: '/srv' })]));
    const { result } = renderHook(() =>
      useSessionIdentity(stubClient({ listThreads }), 't1', undefined),
    );
    expect(result.current.identity).toEqual({
      threadId: 't1',
      createdAt: undefined,
      cwd: undefined,
    });
    await act(async () => result.current.fill());
    expect(listThreads).toHaveBeenCalledWith({ ids: ['t1'] });
    expect(result.current.identity).toEqual({ threadId: 't1', createdAt: 1_000, cwd: '/srv' });
  });

  it('舊 server：補到的列也沒有這兩格，照樣不畫；抓失敗不拋', async () => {
    const old = vi.fn(async () => ok([row()]));
    const first = renderHook(() =>
      useSessionIdentity(stubClient({ listThreads: old }), 't1', undefined),
    );
    await act(async () => first.result.current.fill());
    expect(first.result.current.identity).toEqual({
      threadId: 't1',
      createdAt: undefined,
      cwd: undefined,
    });

    const broken = vi.fn(async () => Promise.reject(new Error('斷線')));
    const second = renderHook(() =>
      useSessionIdentity(stubClient({ listThreads: broken }), 't1', undefined),
    );
    await act(async () => second.result.current.fill());
    expect(second.result.current.identity.createdAt).toBeUndefined();
  });

  it('補到的是別條（換了對話）：不拿來用', async () => {
    const listThreads = vi.fn(async () => ok([row({ createdAt: 1_000 })]));
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useSessionIdentity(stubClient({ listThreads }), id, undefined),
      { initialProps: { id: 't1' } },
    );
    await act(async () => result.current.fill());
    rerender({ id: 't2' });
    expect(result.current.identity).toEqual({
      threadId: 't2',
      createdAt: undefined,
      cwd: undefined,
    });
  });
});
