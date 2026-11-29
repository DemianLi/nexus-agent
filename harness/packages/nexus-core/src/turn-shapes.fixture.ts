import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { SessionEvent } from './session-log.js';

interface RawShapeEvent {
  readonly type: string;
  readonly kind?: string;
  readonly reason?: unknown;
  readonly inherited?: boolean;
}

export interface TurnShape {
  readonly name: string;
  readonly note: string;
  readonly events: readonly RawShapeEvent[];
}

export interface ExtraEvent {
  readonly type: string;
  readonly data: unknown;
}

export interface ShapeDecoration {
  readonly afterTurnStart?: (starts: number) => readonly ExtraEvent[];
  readonly tail?: (starts: number) => readonly ExtraEvent[];
}

const table = JSON.parse(
  readFileSync(fileURLToPath(new URL('../fixtures/turn-shapes.json', import.meta.url)), 'utf8'),
) as { readonly shapes: readonly TurnShape[] };

export const TURN_SHAPES: readonly TurnShape[] = table.shapes;

function dataOf(raw: RawShapeEvent): unknown {
  switch (raw.type) {
    case 'turn/start':
      return raw.kind === 'resume'
        ? { kind: 'resume' }
        : { kind: raw.kind ?? 'message', text: '問' };
    case 'turn/end':
      return raw.reason === undefined
        ? {}
        : { reason: { kind: 'aborted', cause: { kind: 'user' }, ...(raw.reason as object) } };
    case 'turn/failed':
      return { message: '壞了' };
    case 'session/end-seed':
      return raw.inherited === true ? { inherited: true } : {};
    case 'interrupt/raised':
      return { interruptId: 'i-1' };
    default:
      return {};
  }
}

export function shapeEvents(shape: TurnShape, decoration: ShapeDecoration = {}): SessionEvent[] {
  const flat: ExtraEvent[] = [];
  let starts = 0;
  for (const raw of shape.events) {
    flat.push({ type: raw.type, data: dataOf(raw) });
    if (raw.type === 'turn/start') {
      starts += 1;
      flat.push(...(decoration.afterTurnStart?.(starts) ?? []));
    }
  }
  flat.push(...(decoration.tail?.(starts) ?? []));
  return flat.map(
    (event, seq) =>
      ({ type: event.type, seq, time: seq * 10, data: event.data }) as unknown as SessionEvent,
  );
}
