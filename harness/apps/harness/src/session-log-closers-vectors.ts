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
  /** 二擇一；`bodyHex` 給不是 UTF-8 的位元組。 */
  readonly body?: string;
  readonly bodyHex?: string;
  readonly closers: string;
}

export interface ClosersVectors {
  readonly note: string;
  readonly cases: readonly ClosersCase[];
}

const SHAPE_PREFIX = '形狀：';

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

export function bodyOf({ body, bodyHex }: Pick<ClosersCase, 'body' | 'bodyHex'>): Buffer {
  return bodyHex === undefined ? Buffer.from(body!, 'utf8') : Buffer.from(bodyHex, 'hex');
}

export function closersOf(body: Buffer): string {
  const { events } = parseJsonlSessionBody('v', body, {
    version: SESSION_LOG_FORMAT_VERSION,
    recovery: 'recoverable',
  });
  return encodeAppendBatch('v', interruptedTurnClosers(events), events.length);
}

export function renderClosersVectors(current: ClosersVectors): string {
  const handWritten = current.cases.filter((entry) => !entry.name.startsWith(SHAPE_PREFIX));
  const inputs: readonly Omit<ClosersCase, 'closers'>[] = [...handWritten, ...shapeInputs()];
  const cases = inputs.map(({ name, body, bodyHex }) => ({
    name,
    body,
    bodyHex,
    closers: closersOf(bodyOf({ body, bodyHex })),
  }));
  return `${JSON.stringify({ note: current.note, cases }, null, 2)}\n`;
}
