import {
  SESSION_EVENT_ENVELOPE_KEYS,
  TOOL_NOT_STARTED_TEXT,
  TOOL_OUTCOME_UNKNOWN_TEXT,
} from '@nexus/core';

import { closersOf } from './session-log-closers-vectors.js';

export const CLOSERS_TABLE_PATH = 'harness/native/sandbox-spawner/session-log-closers-table.json';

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
];

type Event = readonly [type: string, data: string];

interface Slot {
  readonly at: (value: string) => readonly Event[];
  readonly more?: readonly string[];
  readonly omittable?: false;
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
  呼叫一格: { at: (v) => reply(`{"tool_calls":[${v},${CALL}]}`), omittable: false },
  tool_calls: {
    at: (v) => reply(`{"tool_calls":${v},"additional_kwargs":{"tool_calls":[${RAW}]}}`),
    more: [CALL, `{"x":${CALL}}`],
  },
  additional_kwargs: { at: (v) => reply(`{"additional_kwargs":${v}}`) },
  '舊格式 tool_calls': {
    at: (v) => reply(`{"additional_kwargs":{"tool_calls":${v}}}`),
    more: [RAW, `{"x":${RAW}}`],
  },
  舊格式一格: { at: (v) => raw(`${RAW},${v}`), omittable: false },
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
  區塊一格: { at: (v) => reply(`{"contentBlocks":[${v},${CALL}]}`), omittable: false },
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
const ASKED: readonly Event[] = [START, PENDING];

// 補結不該讀、但真的日誌會帶的 `data` 欄位。只存在於型別、執行期取不到，所以手列。
const KINDS = ['"message"', '"resume"', '"goal"', '"subagent-settled"'];
SLOTS['不讀：tool/result isError'] = {
  at: (v) => [...ASKED, ['tool/result', `{"callId":"a","isError":${v}}`]],
};
SLOTS['不讀：model/end outcome'] = {
  at: (v) => [START, MODEL, ['model/end', `{"modelCall":1,"outcome":${v}}`]],
  more: ['"error"', '"aborted"'],
};
SLOTS['不讀：開著時 turn/start kind'] = {
  at: (v) => [...ASKED, ['turn/start', `{"kind":${v}}`]],
  more: KINDS,
};
SLOTS['不讀：收了之後 turn/start kind'] = {
  at: (v) => [...ASKED, ['turn/end', '{}'], ['turn/start', `{"kind":${v}}`]],
  more: KINDS,
};

/** 信封上補結不讀的鍵。 */
const UNREAD_ENVELOPE_KEYS = [...SESSION_EVENT_ENVELOPE_KEYS].filter(
  (key) => !['type', 'seq', 'time', 'data'].includes(key),
);
for (const kind of ['assistant/message', 'tool/call', 'tool/result', 'model/end', 'model/start']) {
  SLOTS[`開著的輪 ${kind} data`] = {
    at: (v) => [START, MODEL, PENDING, [kind, v]],
    omittable: false,
  };
  SLOTS[`收了的輪 ${kind} data`] = {
    at: (v) => [START, ['turn/end', '{}'], [kind, v]],
    omittable: false,
  };
}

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

const RUST_CLOSES: Readonly<Record<string, string>> = { '收了的輪 tool/result data = null': '' };

const TIMES = ['0', '-5', '1766400000456', '-9007199254740991', '9007199254740991'];

interface TableCase {
  readonly name: string;
  readonly body: string;
  readonly closers: string | null;
  readonly refuses?: string;
  readonly rustCloses: string | undefined;
}

function withoutOmitted(data: string): string {
  return data.replace(/"[^"]+":@OMIT,?/g, '').replace(/,}/g, '}');
}

function tableCase(
  name: string,
  events: readonly Event[],
  timeAt: (seq: number) => string = () => '7',
  lastKey?: string,
): TableCase {
  const body = events
    .map(([type, data], seq) => {
      const extra = lastKey !== undefined && seq === events.length - 1 ? `,"${lastKey}":true` : '';
      return `{"type":"${type}","seq":${seq},"time":${timeAt(seq)},"data":${withoutOmitted(data)}${extra}}\n`;
    })
    .join('');
  let closers: string | null;
  try {
    closers = closersOf(Buffer.from(body))
      .replaceAll(TOOL_OUTCOME_UNKNOWN_TEXT, '@U')
      .replaceAll(TOOL_NOT_STARTED_TEXT, '@N');
  } catch {
    closers = null;
  }
  return { name, body, closers, rustCloses: RUST_CLOSES[name] };
}

/** 每顆 `time` 不同：不讀的鍵被拿來跳過事件時，`seq` 或 `time` 會差。 */
function unreadKeys(knownEventTypes: readonly string[]) {
  return UNREAD_ENVELOPE_KEYS.flatMap((key) =>
    knownEventTypes.map((type) =>
      tableCase(
        `不讀：${key} ${type}`,
        [
          ...ASKED,
          [
            type,
            type === 'assistant/message'
              ? '{"message":{"type":"ai","data":{}}}'
              : '{"callId":"b","name":"n"}',
          ],
        ],
        (seq) => String(7 + seq),
        key,
      ),
    ),
  );
}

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
    ...Object.entries(SLOTS).flatMap(([slot, { at, more = [], omittable = true }]) =>
      [...VALUES, ...(omittable ? [OMIT] : []), ...more].map((value) => {
        const entry = tableCase(`${slot} = ${value}`, at(value));
        const refused = RUST_REFUSES[slot];
        return refused?.values.includes(value) ? { ...entry, refuses: refused.why } : entry;
      }),
    ),
    ...arrivals(knownEventTypes),
    ...unreadKeys(knownEventTypes),
    ...TIMES.map((time) => tableCase(`time = ${time}`, [START], () => time)),
  ];
  const note = '由 session-log-closers-table.ts 產生，不手改。';
  return `${JSON.stringify({ note, cases }, null, 2)}\n`;
}
