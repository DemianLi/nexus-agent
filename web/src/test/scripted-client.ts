import type { Event } from '@nexus/wire';
import { act } from '@testing-library/react';
import { vi } from 'vitest';
import { stubClient, type StubMethods } from './stub-client';

interface Line {
  push(...events: Event[]): void;
  end(): void;
  fail(failure: string | Error): void;
}

export function scriptedClient(extra: StubMethods = {}) {
  const lines: Line[] = [];
  let failOpen: string | Error | undefined;
  const openEvents = vi.fn(async () => {
    if (failOpen !== undefined) throw typeof failOpen === 'string' ? new Error(failOpen) : failOpen;
    const queue: Event[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    let error: Error | undefined;
    lines.push({
      push: (...events) => {
        queue.push(...events);
        wake?.();
      },
      end: () => {
        ended = true;
        wake?.();
      },
      fail: (failure) => {
        error = typeof failure === 'string' ? new Error(failure) : failure;
        wake?.();
      },
    });
    return (async function* stream() {
      for (;;) {
        while (queue.length > 0) yield queue.shift()!;
        if (error !== undefined) throw error;
        if (ended) return;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    })();
  });
  const client = stubClient({
    openEvents,
    threadHistory: async () => ({
      kind: 'ok',
      result: { events: [], firstSeq: 0, throughSeq: 0, hasMore: false, legacy: false },
    }),
    slashList: async () => ({ kind: 'ok', commands: [] }),
    ...extra,
  });
  return {
    client,
    openEvents,
    line: (index: number) => lines[index]!,
    latest: () => lines[lines.length - 1]!,
    setFailOpen: (failure: string | Error | undefined) => (failOpen = failure),
  };
}

export async function tick(ms = 0) {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}
