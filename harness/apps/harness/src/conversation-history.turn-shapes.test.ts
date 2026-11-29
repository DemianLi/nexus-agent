/**
 * 歷史的框與分頁對輪形狀夾具表的行為（#3366）：每個形狀裡每一輪起頭後放一顆工具呼叫 `c<n>` 與一則回覆 `r<n>`，
 * 看 `historyFrames` 的 frame 序列（沒掛中斷／掛著中斷各一次）、`historyPage` 每頁從哪裡起、`isLegacyLog` 與待辦清單的重設點。
 * 期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { AIMessage } from '@langchain/core/messages';
import { toLoggedMessage } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { ExtraEvent, TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import { describe, expect, it } from 'vitest';

import { historyFrames, historyPage, isLegacyLog, isTodosReset } from './conversation-history.js';

const call = (id: string): ExtraEvent => ({
  type: 'tool/call',
  data: { callId: id, name: 'echo', arguments: '{}' },
});

const reply = (id: string): ExtraEvent => ({
  type: 'assistant/message',
  data: { message: toLoggedMessage(new AIMessage({ content: '好', id })) },
});

/** 夾具表沒有、但歷史的框要分的形狀：停在等待點收尾（不續接）、收了之後又來一顆收尾。 */
const EXTRA_SHAPES: readonly TurnShape[] = [
  {
    name: 'parked-at-tail',
    note: '停在等待點收尾，之後沒有續接',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'interrupt/raised' },
      { type: 'turn/end' },
    ],
  },
  {
    name: 'parked-then-failed',
    note: '停在等待點收尾，之後又來一顆 turn/failed',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'interrupt/raised' },
      { type: 'turn/end' },
      { type: 'turn/failed' },
    ],
  },
  {
    name: 'end-then-end',
    note: '收了之後又來一顆 turn/end',
    events: [{ type: 'turn/start', kind: 'message' }, { type: 'turn/end' }, { type: 'turn/end' }],
  },
  {
    name: 'seed-twice-open',
    note: '開著的輪遇到兩顆 session/end-seed',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'session/end-seed' },
      { type: 'session/end-seed' },
      { type: 'turn/start', kind: 'resume' },
    ],
  },
];

const ALL_SHAPES: readonly TurnShape[] = [...TURN_SHAPES, ...EXTRA_SHAPES];

function eventsOf(name: string): SessionEvent[] {
  const shape = ALL_SHAPES.find((candidate) => candidate.name === name)!;
  return shapeEvents(shape, {
    afterTurnStart: (starts) => [call(`c${starts}`), reply(`r${starts}`)],
  }).map((event) =>
    event.type === 'todo/write'
      ? ({ ...event, data: { todos: [{ content: '做', status: 'pending' }] } } as SessionEvent)
      : event,
  );
}

function label(frame: { params: { data: unknown } }, method: string): string {
  const data = frame.params.data as { event?: unknown; name?: unknown };
  const detail = data.event ?? data.name;
  return typeof detail === 'string' ? `${method}:${detail}` : method;
}

function lifecycle(name: string, awaiting: boolean): string[] {
  return historyFrames(
    eventsOf(name),
    1_000_000,
    awaiting ? { gatedTools: new Set<string>() } : undefined,
  ).map((frame) => {
    const data = frame.params.data as Record<string, unknown>;
    const flags = ['aborted', 'maxTokens', 'blocked', 'code']
      .filter((key) => data[key] !== undefined)
      .join('+');
    return `${label(frame, frame.method)}${flags === '' ? '' : `[${flags}]`}`;
  });
}

function pages(name: string): { firstSeq: number; hasMore: boolean }[] {
  const events = eventsOf(name);
  const out: { firstSeq: number; hasMore: boolean }[] = [];
  let beforeSeq: number | undefined;
  for (let guard = 0; guard < 20; guard += 1) {
    const page = historyPage(events, {
      maxMessages: 1,
      ...(beforeSeq !== undefined && { beforeSeq }),
    });
    out.push({ firstSeq: page.firstSeq, hasMore: page.hasMore });
    if (!page.hasMore) break;
    beforeSeq = page.firstSeq;
  }
  return out;
}

interface Observed {
  readonly frames: readonly string[];
  readonly framesAwaiting: readonly string[];
  readonly pages: readonly { firstSeq: number; hasMore: boolean }[];
  readonly legacy: boolean;
  readonly todosReset: readonly number[];
}

function observe(name: string): Observed {
  const events = eventsOf(name);
  return {
    frames: lifecycle(name, false),
    framesAwaiting: lifecycle(name, true),
    pages: pages(name),
    legacy: isLegacyLog(events),
    todosReset: events.flatMap((event, at) => (isTodosReset(event) ? [at] : [])),
  };
}

const EXPECTED: Record<string, Observed> = {
  completed: {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
  aborted: {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:failed[aborted]',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:failed[aborted]',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
  failed: {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:failed',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:failed',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
  'parked-then-resume': {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
  'crash-repaired-before-seed': {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
  'legacy-open-seed-then-repair': {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
  'open-seed-new-turn': {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
    ],
    pages: [
      { firstSeq: 5, hasMore: true },
      { firstSeq: 0, hasMore: false },
    ],
    legacy: false,
    todosReset: [0, 5],
  },
  'unclosed-then-start': {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
    ],
    pages: [
      { firstSeq: 3, hasMore: true },
      { firstSeq: 0, hasMore: false },
    ],
    legacy: false,
    todosReset: [0, 3],
  },
  'no-turns': {
    frames: ['custom:todos'],
    framesAwaiting: ['custom:todos'],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: true,
    todosReset: [],
  },
  'fork-inherited-prefix': {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
      'lifecycle:running',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
      'lifecycle:running',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
  'parked-at-tail': {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-suspended',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
  'parked-then-failed': {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:failed',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:failed',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
  'end-then-end': {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
      'lifecycle:completed',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
      'lifecycle:completed',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
  'seed-twice-open': {
    frames: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
      'lifecycle:running',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
    ],
    framesAwaiting: [
      'lifecycle:running',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
      'lifecycle:completed',
      'lifecycle:running',
      'tools:tool-started',
      'messages:message-start',
      'messages:content-block-delta',
      'messages:message-finish',
    ],
    pages: [{ firstSeq: 0, hasMore: false }],
    legacy: false,
    todosReset: [0],
  },
};

describe('歷史：輪形狀夾具表', () => {
  for (const shape of ALL_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape.name)).toEqual(EXPECTED[shape.name]);
    });
  }
});
