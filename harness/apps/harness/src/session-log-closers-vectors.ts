/**
 * 補結向量：TS 的 `interruptedTurnClosers` 是基準，Rust 的 `closers.rs` 讀同一份比位元組。
 * 輸入手寫在 JSON 裡；預期值與輪的形狀案例由 `gen-known-event-types` 重算。
 *
 * @module
 */

import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { ExtraEvent } from '@nexus/core/src/turn-shapes.fixture.js';
import { interruptedTurnClosers, SESSION_LOG_FORMAT_VERSION } from '@nexus/core';

import { encodeAppendBatch, parseJsonlSessionBody } from './jsonl-session-store.js';

export const CLOSERS_VECTORS_PATH =
  'harness/native/sandbox-spawner/session-log-closers-vectors.json';

export interface ClosersCase {
  readonly name: string;
  readonly body: string;
  readonly closers: string;
}

export interface ClosersVectors {
  readonly note: string;
  readonly cases: readonly ClosersCase[];
}

const SHAPE_PREFIX = '形狀：';

/** 每一輪開頭插一次模型呼叫、兩個呼叫、其中一個記到 `tool/call`：開著的輪才有得補。 */
function withPendingCalls(round: number): readonly ExtraEvent[] {
  const call = (id: string) => ({ id, name: 'write_file', args: {}, type: 'tool_call' });
  return [
    { type: 'model/start', data: {} },
    {
      type: 'assistant/message',
      data: {
        message: {
          type: 'ai',
          data: { content: '', tool_calls: [call(`c${round}a`), call(`c${round}b`)] },
        },
      },
    },
    { type: 'tool/call', data: { callId: `c${round}a`, name: 'write_file', args: {} } },
  ];
}

function shapeInputs(): readonly { readonly name: string; readonly body: string }[] {
  return TURN_SHAPES.flatMap((shape) => [
    { name: `${SHAPE_PREFIX}${shape.name}`, events: shapeEvents(shape) },
    {
      name: `${SHAPE_PREFIX}${shape.name}＋待結呼叫`,
      events: shapeEvents(shape, { afterTurnStart: withPendingCalls }),
    },
  ]).map(({ name, events }) => ({ name, body: encodeAppendBatch('v', events, 0) }));
}

export function closersOf(body: string): string {
  const { events } = parseJsonlSessionBody('v', Buffer.from(body, 'utf8'), {
    version: SESSION_LOG_FORMAT_VERSION,
    recovery: 'recoverable',
  });
  return encodeAppendBatch('v', interruptedTurnClosers(events), events.length);
}

export function renderClosersVectors(current: ClosersVectors): string {
  const handWritten = current.cases.filter((entry) => !entry.name.startsWith(SHAPE_PREFIX));
  const cases = [...handWritten, ...shapeInputs()].map(({ name, body }) => ({
    name,
    body,
    closers: closersOf(body),
  }));
  return `${JSON.stringify({ note: current.note, cases }, null, 2)}\n`;
}
