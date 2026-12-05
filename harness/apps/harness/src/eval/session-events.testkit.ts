import type { SessionEvent } from '@nexus/core';

export type Entry = readonly [type: string, data: Record<string, unknown>];

export function events(entries: readonly Entry[]): SessionEvent[] {
  return entries.map(
    ([type, data], seq) => ({ type, seq, time: seq, data }) as unknown as SessionEvent,
  );
}

let nextCall = 0;
export const nextCallId = (): string => `c${nextCall++}`;

export function call(name: string, args: Record<string, unknown>, callId = nextCallId()): Entry {
  return ['tool/call', { callId, name, arguments: JSON.stringify(args) }];
}

export function same(n: number, name = 'grep'): Entry[] {
  return Array.from({ length: n }, () => call(name, { pattern: 'x' }));
}
