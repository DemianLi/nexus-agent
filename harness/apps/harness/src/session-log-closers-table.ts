/**
 * 補結的展開表：（欄位 × 一組固定的 JSON 值）與（待結時 × 每一種已知事件）。預期值由 TS 算，
 * Rust 讀同一份 JSON 比。表只涵蓋列在這裡的欄位與值。
 *
 * @module
 */

import { TOOL_NOT_STARTED_TEXT, TOOL_OUTCOME_UNKNOWN_TEXT } from '@nexus/core';

import { closersOf } from './session-log-closers-vectors.js';

export const CLOSERS_TABLE_PATH = 'harness/native/sandbox-spawner/session-log-closers-table.json';

/** 整個成員不寫進去。 */
const OMIT = '@OMIT';

const VALUES = [
  'null',
  'true',
  'false',
  '0',
  '-0',
  '-1',
  '1.5',
  '1e999',
  '""',
  '"x"',
  '"\\udbff\\udfff"',
  '[]',
  '{}',
  '[null]',
  '{"b":1,"+1":-1}',
  '5e-324',
  '1e-320',
  OMIT,
];

type Event = readonly [type: string, data: string];

interface Slot {
  readonly at: (value: string) => readonly Event[];
  /** 只有這一格才試的值。 */
  readonly more?: readonly string[];
}

const CALL = '{"type":"tool_call","id":"a","name":"n"}';
const RAW = '{"id":"a","function":{"name":"n","arguments":"{}"}}';
const START: Event = ['turn/start', '{}'];
const MODEL: Event = ['model/start', '{}'];
const V1 = '"response_metadata":{"output_version":"v1"}';

const message = (body: string): Event => ['assistant/message', `{"message":${body}}`];
const ai = (data: string): Event => message(`{"type":"ai","data":${data}}`);
const reply = (data: string): readonly Event[] => [START, ai(data)];
const raw = (entry: string) => reply(`{"additional_kwargs":{"tool_calls":[${entry}]}}`);
const rawCall = (id: string, fn: string) => raw(`{"id":${id},"function":${fn}}`);

const SLOTS: Record<string, Slot> = {
  '呼叫 id': { at: (v) => reply(`{"tool_calls":[{"id":${v},"name":"n"}]}`) },
  '呼叫 name': { at: (v) => reply(`{"tool_calls":[{"id":"a","name":${v}}]}`) },
  呼叫一格: { at: (v) => reply(`{"tool_calls":[${v},${CALL}]}`) },
  tool_calls: {
    at: (v) => reply(`{"tool_calls":${v},"additional_kwargs":{"tool_calls":[${RAW}]}}`),
    more: [CALL, `{"x":${CALL}}`],
  },
  additional_kwargs: { at: (v) => reply(`{"additional_kwargs":${v}}`) },
  '舊格式 tool_calls': {
    at: (v) => reply(`{"additional_kwargs":{"tool_calls":${v}}}`),
    more: [RAW, `{"x":${RAW}}`],
  },
  舊格式一格: { at: (v) => raw(`${RAW},${v}`) },
  '舊格式 id': { at: (v) => rawCall(v, '{"name":"n","arguments":"{}"}') },
  function: { at: (v) => rawCall('"a"', v) },
  'function.name': { at: (v) => rawCall('"a"', `{"name":${v},"arguments":"{}"}`) },
  'function.arguments': { at: (v) => rawCall('"a"', `{"name":"n","arguments":${v}}`) },
  content: {
    at: (v) => reply(`{${V1},"content":${v},"contentBlocks":[${CALL}]}`),
    more: [CALL, `[${CALL}]`, `{"x":${CALL}}`],
  },
  contentBlocks: {
    at: (v) => reply(`{"contentBlocks":${v}}`),
    more: [CALL, `{"x":${CALL}}`],
  },
  區塊一格: { at: (v) => reply(`{"contentBlocks":[${v},${CALL}]}`) },
  '區塊 type': { at: (v) => reply(`{"contentBlocks":[{"type":${v},"id":"a","name":"n"}]}`) },
  '區塊 id': {
    at: (v) =>
      reply(
        `{"tool_calls":[{"id":"z","name":"z"},{"id":${v},"name":"n"},{"id":${v},"name":"m"}],"contentBlocks":[{"type":"tool_call","id":${v},"name":"n"}]}`,
      ),
  },
  '區塊 name': {
    at: (v) =>
      reply(
        `{"tool_calls":[{"id":"a","name":${v}},{"id":"a","name":"m"}],"contentBlocks":[{"type":"tool_call","id":"a","name":${v}}]}`,
      ),
  },
  response_metadata: { at: (v) => reply(`{"response_metadata":${v},"content":[${CALL}]}`) },
  output_version: {
    at: (v) => reply(`{"response_metadata":{"output_version":${v}},"content":[${CALL}]}`),
  },
  'message.type': {
    at: (v) => [START, message(`{"type":${v},"data":{"tool_calls":[${CALL}]}}`)],
  },
  'message.data': { at: (v) => [START, message(`{"type":"ai","data":${v}}`)] },
  message: { at: (v) => [START, message(v)] },
  'tool/call callId': { at: (v) => [START, ['tool/call', `{"callId":${v},"name":"n"}`]] },
  'tool/call name': { at: (v) => [START, ['tool/call', `{"callId":"a","name":${v}}`]] },
  'tool/result callId': {
    at: (v) => [
      START,
      ai(`{"tool_calls":[{"id":${v},"name":"n"},${CALL}]}`),
      ['tool/result', `{"callId":${v}}`],
    ],
  },
  modelCall: {
    at: (v) => [START, MODEL, MODEL, ['model/end', `{"modelCall":${v}}`]],
    more: ['1', '2'],
  },
};

const PENDING = ai(`{"tool_calls":[${CALL}]}`);
for (const kind of ['assistant/message', 'tool/call', 'tool/result', 'model/end', 'model/start']) {
  SLOTS[`開著的輪 ${kind} data`] = { at: (v) => [START, MODEL, PENDING, [kind, v]] };
  SLOTS[`收了的輪 ${kind} data`] = { at: (v) => [START, ['turn/end', '{}'], [kind, v]] };
}

/** TS 收而 Rust 拒收的格子，照原因分。寫入者寫不出這些形狀。 */
const SCALARS = [
  'true',
  'false',
  '0',
  '-0',
  '-1',
  '1.5',
  '1e999',
  '""',
  '"x"',
  '"\\udbff\\udfff"',
  '5e-324',
  '1e-320',
];
const RUST_REFUSES: Readonly<
  Record<string, { readonly why: string; readonly values: readonly string[] }>
> = {
  'function.arguments': {
    why: 'function.arguments 不是字串',
    values: ['[]', '{}', '[null]', '{"b":1,"+1":-1}'],
  },
  'message.data': { why: 'message 沒有 data', values: SCALARS },
  message: { why: '沒有 message', values: SCALARS },
  '開著的輪 tool/result data': { why: 'data 不是物件', values: SCALARS },
  '開著的輪 model/end data': { why: 'data 不是物件', values: SCALARS },
};

/** TS 拋而 Rust 回空的唯一一格：收了的輪之後 Rust 不讀 `tool/result`。寫入者寫不出 `data: null`。 */
const RUST_IGNORES = '收了的輪 tool/result data = null';

const TIMES = ['0', '-5', '1766400000456', '-9007199254740991', '9007199254740991'];

export interface TableCase {
  readonly name: string;
  readonly body: string;
  /** 兩句固定的句子寫成 `@U`、`@N`；TS 拋的是 `null`。 */
  readonly closers: string | null;
  /** 有值時 Rust 要以這個原因拒收。 */
  readonly refuses?: string;
  /** 只有 Rust 回空那一格寫：TS 是否仍然拋。 */
  readonly tsThrows?: boolean;
}

function withoutOmitted(data: string): string | undefined {
  if (data === OMIT || data.includes(`[${OMIT}`) || data.includes(`,${OMIT}`)) return undefined;
  return data.replace(/"[^"]+":@OMIT,?/g, '').replace(/,}/g, '}');
}

function tableCase(name: string, events: readonly Event[], time = '7'): TableCase | undefined {
  const lines = events.map(([type, data], seq) => {
    const kept = withoutOmitted(data);
    return kept === undefined
      ? undefined
      : `{"type":"${type}","seq":${seq},"time":${time},"data":${kept}}\n`;
  });
  if (lines.includes(undefined)) return undefined;
  const body = lines.join('');
  let closers: string | null;
  try {
    closers = closersOf(Buffer.from(body))
      .replaceAll(TOOL_OUTCOME_UNKNOWN_TEXT, '@U')
      .replaceAll(TOOL_NOT_STARTED_TEXT, '@N');
  } catch {
    closers = null;
  }
  if (name === RUST_IGNORES) return { name, body, closers: '', tsThrows: closers === null };
  return { name, body, closers };
}

/** 待結兩個（一個開始了）、結掉一個、開著三顆 `model/start`，再來一顆指定種類的事件。 */
function arrivals(knownEventTypes: readonly string[]) {
  return knownEventTypes.map((type) =>
    tableCase(`待結時來了 ${type}`, [
      START,
      MODEL,
      MODEL,
      MODEL,
      ai(`{"tool_calls":[${CALL},{"id":"b","name":"n"},{"id":"c","name":"n"}]}`),
      ['tool/call', '{"callId":"a","name":"n"}'],
      ['tool/call', '{"callId":"b","name":"n"}'],
      ['tool/result', '{"callId":"a"}'],
      [type, type === 'assistant/message' ? '{"message":{"type":"ai","data":{}}}' : '{}'],
    ]),
  );
}

export function renderClosersTable(knownEventTypes: readonly string[]): string {
  const cases = [
    ...Object.entries(SLOTS).flatMap(([slot, { at, more = [] }]) =>
      [...VALUES, ...more].map((value) => {
        const entry = tableCase(`${slot} = ${value}`, at(value));
        const refused = RUST_REFUSES[slot];
        return entry && refused?.values.includes(value)
          ? { ...entry, refuses: refused.why }
          : entry;
      }),
    ),
    ...arrivals(knownEventTypes),
    ...TIMES.map((time) => tableCase(`time = ${time}`, [START], time)),
  ].filter((entry) => entry !== undefined);
  const note = '由 session-log-closers-table.ts 產生，不手改。';
  return `${JSON.stringify({ note, cases }, null, 2)}\n`;
}
