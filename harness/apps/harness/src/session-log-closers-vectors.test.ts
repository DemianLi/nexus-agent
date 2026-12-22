import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  collectSessionEventTypes,
  EVENT_CATALOG_ROOTS,
  KNOWN_EVENT_TYPES_REGENERATE,
} from './known-event-types-catalog.js';
import { repositoryRoot } from './repository-root.js';
import { CLOSERS_TABLE_PATH, renderClosersTable } from './session-log-closers-table.js';
import {
  CLOSERS_VECTORS_PATH,
  bodyOf,
  closersOf,
  renderClosersVectors,
  type ClosersVectors,
} from './session-log-closers-vectors.js';

const text = readFileSync(join(repositoryRoot(), CLOSERS_VECTORS_PATH), 'utf8');
const vectors = JSON.parse(text) as ClosersVectors;

// 產生器之外的第二份清單：產生器少了一欄，重生後 JSON 對得上，靠這份紅。
const TABLE_SLOTS = [
  '呼叫 id',
  '呼叫 name',
  '呼叫一格',
  'tool_calls',
  'additional_kwargs',
  '舊格式 tool_calls',
  '舊格式一格',
  '舊格式 id',
  'function',
  'function.name',
  'function.arguments',
  'content',
  'contentBlocks',
  '區塊一格',
  '區塊 type',
  '區塊 id',
  '區塊 name',
  'response_metadata',
  'output_version',
  'message.type',
  'message.data',
  'message',
  'tool/call callId',
  'tool/call name',
  'tool/result callId',
  'modelCall',
  '不讀：tool/result isError',
  '不讀：model/end outcome',
  '不讀：開著時 turn/start kind',
  '不讀：收了之後 turn/start kind',
  '開著的輪 assistant/message data',
  '開著的輪 tool/call data',
  '開著的輪 tool/result data',
  '開著的輪 model/end data',
  '開著的輪 model/start data',
  '收了的輪 assistant/message data',
  '收了的輪 tool/call data',
  '收了的輪 tool/result data',
  '收了的輪 model/end data',
  '收了的輪 model/start data',
  'time',
];

describe('和 Rust 補結共用的向量', () => {
  it(`已提交的 JSON 沒過期（過期了跑：${KNOWN_EVENT_TYPES_REGENERATE}）`, () => {
    expect(text).toBe(renderClosersVectors(vectors));
  });

  it(`已提交的展開表沒過期（過期了跑：${KNOWN_EVENT_TYPES_REGENERATE}）`, () => {
    const root = repositoryRoot();
    const { events } = collectSessionEventTypes(root, EVENT_CATALOG_ROOTS);
    expect(readFileSync(join(root, CLOSERS_TABLE_PATH), 'utf8')).toBe(
      renderClosersTable(events.map((event) => event.name)),
    );
  });

  it('展開表裡沒有省略不掉的缺欄位記號', () => {
    const table = JSON.parse(readFileSync(join(repositoryRoot(), CLOSERS_TABLE_PATH), 'utf8')) as {
      cases: { body: string }[];
    };
    expect(table.cases.filter(({ body }) => body.includes('@OMIT'))).toEqual([]);
  });

  it('展開表每一種事件、每一個欄位都還在（縮表後重生也要紅）', () => {
    const root = repositoryRoot();
    const names = (
      JSON.parse(readFileSync(join(root, CLOSERS_TABLE_PATH), 'utf8')) as {
        cases: { name: string }[];
      }
    ).cases.map(({ name }) => name);
    for (const { name: type } of collectSessionEventTypes(root, EVENT_CATALOG_ROOTS).events) {
      expect(names).toContain(`待結時來了 ${type}`);
      expect(names).toContain(`不讀：ignorable ${type}`);
    }
    const slots = names.filter((name) => name.includes(' = ')).map((name) => name.split(' = ')[0]!);
    expect([...new Set(slots)].sort()).toEqual([...TABLE_SLOTS].sort());
  });

  it.each(vectors.cases)('$name：補完再算一次是空的', (vector) => {
    const body = bodyOf(vector);
    const accepted = body.subarray(0, body.lastIndexOf('\n') + 1);
    expect(closersOf(Buffer.concat([accepted, Buffer.from(vector.closers)]))).toBe('');
  });
});
