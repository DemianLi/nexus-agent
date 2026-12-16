/**
 * 觀測分頁「事件」區的純函式（[#3946](https://github.com/DemianLi/nexus-agent/issues/3946)）：把日誌按輪切段、一筆事件的色調與一行摘要、
 * 展開後依類型排的內容。畫在 `events.tsx`。
 *
 * 段的範圍取軌跡投影每輪的 `seq`（`turn/start` 在日誌上的位置）：一段從這一輪的 `seq` 讀到下一輪的 `seq` 之前，最後一段讀到日誌尾。
 * 第一輪之前還有事件（投影連摘要都沒留的輪、輪外的事件）時，前面多一段「更早」。沒有軌跡投影時整份日誌是一段（`whole`）。
 */

import type { ThreadRawEvent, TrajectoryTurnKind, TrajectoryView } from '@nexus/wire';

import { logicalNumbers } from '@/features/trace/slots';

export interface EventSegment {
  readonly key: string;
  /** 沒有軌跡投影、不分輪的那一段。 */
  readonly whole?: true;
  /** 第幾個邏輯輪；「更早」與不分輪的那一段沒有。 */
  readonly number?: number;
  readonly kind?: TrajectoryTurnKind;
  readonly time?: number;
  readonly from: number;
  /** 不含；沒有就是讀到日誌尾。 */
  readonly to?: number;
}

export function eventSegments(view: TrajectoryView | undefined): readonly EventSegment[] {
  if (view === undefined) return [{ key: 'whole', whole: true, from: 0 }];
  const numbers = logicalNumbers(view);
  const starts = [...view.digests, ...view.turns]
    .map((turn) => ({ seq: turn.seq, kind: turn.kind, time: turn.time }))
    .sort((a, b) => a.seq - b.seq);
  const segments: EventSegment[] = [];
  const first = starts[0];
  if (first === undefined || first.seq > 0) {
    segments.push({
      key: 'earlier',
      from: 0,
      ...(first === undefined ? {} : { to: first.seq }),
    });
  }
  starts.forEach((start, at) => {
    const next = starts[at + 1];
    segments.push({
      key: `turn-${start.seq}`,
      number: numbers.get(start.seq) ?? 1,
      kind: start.kind,
      time: start.time,
      from: start.seq,
      ...(next === undefined ? {} : { to: next.seq }),
    });
  });
  return segments;
}

/** 對話內容（模型讀到、寫出的）：這幾種畫一種色調，其餘是 harness 的事件。 */
const CONVERSATION_TYPES = new Set([
  'user/message',
  'assistant/message',
  'assistant/attempt',
  'tool/call',
  'tool/result',
]);

export type EventTone = 'conversation' | 'harness';

export function eventTone(type: string): EventTone {
  return CONVERSATION_TYPES.has(type) ? 'conversation' : 'harness';
}

const SUMMARY_CHARS = 80;

function oneLine(text: string): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length > SUMMARY_CHARS ? `${line.slice(0, SUMMARY_CHARS)}…` : line;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 日誌裡一則訊息（`{ type, data: { content } }`）的文字：字串直接用，分段的只取 `text` 段。 */
export function messageText(message: unknown): string | undefined {
  const content = record(record(message)?.['data'])?.['content'];
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const texts = content.flatMap((part) => {
    const text = record(part)?.['text'];
    return typeof text === 'string' ? [text] : [];
  });
  return texts.length === 0 ? undefined : texts.join('\n');
}

function numberText(value: unknown): string | undefined {
  return typeof value === 'number' ? value.toLocaleString('zh-TW') : undefined;
}

/** 收著時的一行摘要；沒有好說的就是空字串（類型 tag 已經講了）。 */
export function eventSummary(event: ThreadRawEvent): string {
  const data = record(event.data);
  if (data === undefined) return '';
  switch (event.type) {
    case 'user/message':
    case 'assistant/message':
    case 'assistant/attempt':
      return oneLine(messageText(data['message']) ?? '');
    case 'turn/start':
      return oneLine(typeof data['text'] === 'string' ? data['text'] : String(data['kind'] ?? ''));
    case 'turn/end':
      return String(record(data['reason'])?.['kind'] ?? '');
    case 'tool/call':
      return typeof data['name'] === 'string' ? data['name'] : '';
    case 'tool/result':
      return [data['callId'], data['isError'] === true ? '錯誤' : undefined]
        .filter((part) => typeof part === 'string')
        .join('　');
    case 'model/usage': {
      const input = numberText(data['inputTokens']);
      const output = numberText(data['outputTokens']);
      return input === undefined || output === undefined ? '' : `輸入 ${input}・輸出 ${output}`;
    }
    case 'request/system':
      return typeof data['system'] === 'string' ? `${data['system'].length} 字元` : '';
    default:
      return '';
  }
}

/** 展開後的一塊：依類型排，不倒整段 JSON。 */
export type EventPart =
  | { readonly kind: 'markdown'; readonly text: string }
  | {
      readonly kind: 'code';
      readonly label: string;
      readonly text: string;
      readonly tone?: 'error';
    }
  | { readonly kind: 'table'; readonly rows: readonly (readonly [string, string])[] }
  | { readonly kind: 'fields'; readonly rows: readonly (readonly [string, string])[] };

const FIELD_VALUE_CHARS = 300;

/** 欄位表的一格：純量照寫，巢狀的值壓成一行、過長截斷。 */
export function fieldText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  if (value === undefined) return '';
  const text = JSON.stringify(value) ?? '';
  return text.length > FIELD_VALUE_CHARS ? `${text.slice(0, FIELD_VALUE_CHARS)}…` : text;
}

/** 欄位表：已經畫成一塊的欄位（`shown`）不再列，其餘照列。 */
function fieldsOf(
  data: Readonly<Record<string, unknown>>,
  shown: readonly string[] = [],
): EventPart[] {
  const rows = Object.entries(data)
    .filter(([key]) => !shown.includes(key))
    .map(([key, value]) => [key, fieldText(value)] as const);
  return rows.length === 0 ? [] : [{ kind: 'fields', rows }];
}

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const USAGE_LABELS: readonly (readonly [string, string])[] = [
  ['inputTokens', '輸入 token'],
  ['outputTokens', '輸出 token'],
  ['totalTokens', '合計 token'],
  ['cacheReadTokens', '快取讀 token'],
  ['cacheWriteTokens', '快取寫 token'],
];

function messageParts(data: Readonly<Record<string, unknown>>): EventPart[] {
  const text = messageText(data['message']);
  if (text === undefined || text === '') return fieldsOf(data);
  return [{ kind: 'markdown', text }, ...fieldsOf(data, ['message'])];
}

export function eventParts(event: ThreadRawEvent): readonly EventPart[] {
  const data = record(event.data);
  if (data === undefined) {
    return event.data === undefined
      ? []
      : [{ kind: 'fields', rows: [['data', fieldText(event.data)]] }];
  }
  switch (event.type) {
    case 'request/system': {
      const system = data['system'];
      if (typeof system !== 'string') return fieldsOf(data);
      return [{ kind: 'markdown', text: system }, ...fieldsOf(data, ['system'])];
    }
    case 'user/message':
    case 'assistant/message':
    case 'assistant/attempt':
      return messageParts(data);
    case 'tool/call': {
      const args = data['arguments'];
      if (typeof args !== 'string') return fieldsOf(data);
      return [
        { kind: 'code', label: '參數', text: prettyJson(args) },
        ...fieldsOf(data, ['arguments']),
      ];
    }
    case 'tool/result': {
      const text = messageText(data['message']);
      const error = record(data['error']);
      const parts: EventPart[] = [];
      const shown: string[] = [];
      if (text !== undefined) {
        parts.push({ kind: 'code', label: '結果', text });
        shown.push('message');
      }
      if (error !== undefined) {
        parts.push({
          kind: 'code',
          label: '錯誤',
          text: fieldText(error['message'] ?? error),
          tone: 'error',
        });
        shown.push('error');
      }
      return [...parts, ...fieldsOf(data, shown)];
    }
    case 'model/usage': {
      const rows = USAGE_LABELS.flatMap(([key, label]) => {
        const value = numberText(data[key]);
        return value === undefined ? [] : [[label, value] as const];
      });
      const shown = USAGE_LABELS.map(([key]) => key).filter(
        (key) => numberText(data[key]) !== undefined,
      );
      return [
        ...(rows.length === 0 ? [] : [{ kind: 'table', rows } as const]),
        ...fieldsOf(data, shown),
      ];
    }
    default:
      return fieldsOf(data);
  }
}
