import { describe, expect, it } from 'vitest';

import type { ThreadRawEvent } from '@nexus/wire';

import {
  eventParts,
  eventSegments,
  eventSummary,
  fieldText,
  messageText,
} from '@/features/trace/events-view';

/** 觀測分頁事件區的純函式（#3946）：每一種類型的摘要與展開內容，缺欄位、形狀不對時不倒。 */

const event = (type: string, data: unknown): ThreadRawEvent => ({ type, seq: 0, time: 0, data });
const message = (content: unknown) => ({ type: 'ai', data: { content } });

describe('eventSegments', () => {
  it('投影裡一輪都沒有：整份是一段「更早」，讀到日誌尾', () => {
    expect(eventSegments({ digests: [], turns: [], omitted: 0 })).toEqual([
      { key: 'earlier', from: 0 },
    ]);
  });
});

describe('messageText', () => {
  it('字串照用；分段只取 text 段；沒有文字或形狀不對是 undefined', () => {
    expect(messageText(message('直接的字'))).toBe('直接的字');
    expect(
      messageText(message([{ type: 'text', text: '甲' }, { type: 'image' }, { text: '乙' }])),
    ).toBe('甲\n乙');
    expect(messageText(message([{ type: 'image' }]))).toBeUndefined();
    expect(messageText(message({ text: '不是陣列' }))).toBeUndefined();
    expect(messageText({ data: null })).toBeUndefined();
    expect(messageText([message('陣列不是訊息')])).toBeUndefined();
  });
});

describe('eventSummary', () => {
  it('每種類型的一行摘要', () => {
    const cases: [ThreadRawEvent, string][] = [
      [event('user/message', { message: message('  你好\n\n世界  ') }), '你好 世界'],
      [event('assistant/attempt', { message: message([{ type: 'image' }]) }), ''],
      [event('turn/start', { text: '問一句', kind: 'message' }), '問一句'],
      [event('turn/start', { kind: 'resume' }), 'resume'],
      [event('turn/start', {}), ''],
      [event('turn/end', { reason: { kind: 'completed' } }), 'completed'],
      [event('turn/end', { reason: 'completed' }), ''],
      [event('turn/end', {}), ''],
      [event('tool/call', { name: 'ls' }), 'ls'],
      [event('tool/call', { name: 3 }), ''],
      [event('tool/result', { callId: 'c1', isError: true }), 'c1　錯誤'],
      [event('tool/result', { callId: 'c1', isError: 'yes' }), 'c1'],
      [event('tool/result', { callId: 7 }), ''],
      [event('model/usage', { inputTokens: 1200, outputTokens: 30 }), '輸入 1,200・輸出 30'],
      [event('model/usage', { inputTokens: 1200 }), ''],
      [event('model/usage', { outputTokens: 30 }), ''],
      [event('request/system', { system: '四個字元' }), '4 字元'],
      [event('request/system', { system: ['不是字串'] }), ''],
      [event('session/other', { anything: 1 }), ''],
      [event('tool/call', undefined), ''],
      [event('tool/call', ['ls']), ''],
      [event('tool/call', null), ''],
    ];
    for (const [input, expected] of cases) {
      expect(eventSummary(input), JSON.stringify(input)).toBe(expected);
    }
  });

  it('超過 80 字截斷加「…」，剛好 80 字不截', () => {
    const exact = '字'.repeat(80);
    expect(eventSummary(event('user/message', { message: message(exact) }))).toBe(exact);
    expect(eventSummary(event('user/message', { message: message(`${exact}多`) }))).toBe(
      `${exact}…`,
    );
  });
});

describe('fieldText', () => {
  it('純量照寫，巢狀的壓成一行，超過 300 字截斷，寫不成 JSON 的是空字串', () => {
    expect(fieldText('字')).toBe('字');
    expect(fieldText(3)).toBe('3');
    expect(fieldText(false)).toBe('false');
    expect(fieldText(null)).toBe('null');
    expect(fieldText(undefined)).toBe('');
    expect(fieldText({ a: [1, '2'] })).toBe('{"a":[1,"2"]}');
    expect(fieldText(() => 1)).toBe('');
    const exact = ['x'.repeat(296)];
    expect(fieldText(exact)).toBe(JSON.stringify(exact));
    const long = ['x'.repeat(297)];
    expect(fieldText(long)).toBe(`${JSON.stringify(long).slice(0, 300)}…`);
  });
});

describe('eventParts', () => {
  it('data 沒有是空的；不是物件就整個放進一格', () => {
    expect(eventParts(event('tool/call', undefined))).toEqual([]);
    expect(eventParts(event('tool/call', [1, 2]))).toEqual([
      { kind: 'fields', rows: [['data', '[1,2]']] },
    ]);
    expect(eventParts(event('tool/call', null))).toEqual([
      { kind: 'fields', rows: [['data', 'null']] },
    ]);
    expect(eventParts(event('tool/call', 'x'))).toEqual([
      { kind: 'fields', rows: [['data', 'x']] },
    ]);
  });

  it('request/system：system 不是字串就不畫 markdown、留在欄位表；其餘欄位照列', () => {
    expect(eventParts(event('request/system', { system: '# 你是', model: 'm' }))).toEqual([
      { kind: 'markdown', text: '# 你是' },
      { kind: 'fields', rows: [['model', 'm']] },
    ]);
    expect(eventParts(event('request/system', { system: 3 }))).toEqual([
      { kind: 'fields', rows: [['system', '3']] },
    ]);
  });

  it('訊息：空字串不畫 markdown，訊息留在欄位表', () => {
    expect(eventParts(event('assistant/message', { message: message(''), id: 'm1' }))).toEqual([
      {
        kind: 'fields',
        rows: [
          ['message', '{"type":"ai","data":{"content":""}}'],
          ['id', 'm1'],
        ],
      },
    ]);
    expect(eventParts(event('user/message', { message: 3 }))).toEqual([
      { kind: 'fields', rows: [['message', '3']] },
    ]);
    expect(eventParts(event('user/message', { message: message('嗨') }))).toEqual([
      { kind: 'markdown', text: '嗨' },
    ]);
  });

  it('tool/call：arguments 是字串才排成「參數」（JSON 排好、不是 JSON 照原樣），不是字串就留在欄位表', () => {
    expect(eventParts(event('tool/call', { arguments: '{"path":"/"}', name: 'ls' }))).toEqual([
      { kind: 'code', label: '參數', text: '{\n  "path": "/"\n}' },
      { kind: 'fields', rows: [['name', 'ls']] },
    ]);
    expect(eventParts(event('tool/call', { arguments: 'not json' }))).toEqual([
      { kind: 'code', label: '參數', text: 'not json' },
    ]);
    expect(eventParts(event('tool/call', { arguments: { path: '/' } }))).toEqual([
      { kind: 'fields', rows: [['arguments', '{"path":"/"}']] },
    ]);
  });

  it('tool/result：有文字才有「結果」；錯誤取 message，沒有就整個錯誤；沒畫成一塊的留在欄位表', () => {
    expect(eventParts(event('tool/result', { message: message('輸出'), callId: 'c1' }))).toEqual([
      { kind: 'code', label: '結果', text: '輸出' },
      { kind: 'fields', rows: [['callId', 'c1']] },
    ]);
    expect(eventParts(event('tool/result', { error: { message: '壞了' } }))).toEqual([
      { kind: 'code', label: '錯誤', text: '壞了', tone: 'error' },
    ]);
    expect(eventParts(event('tool/result', { error: { code: 'E1' } }))).toEqual([
      { kind: 'code', label: '錯誤', text: '{"code":"E1"}', tone: 'error' },
    ]);
    expect(eventParts(event('tool/result', { error: '不是物件' }))).toEqual([
      { kind: 'fields', rows: [['error', '不是物件']] },
    ]);
    expect(eventParts(event('tool/result', { message: { data: {} } }))).toEqual([
      { kind: 'fields', rows: [['message', '{"data":{}}']] },
    ]);
  });

  it('model/usage：數字排成表，沒有數字就不畫表、留在欄位表，其他欄位照列', () => {
    expect(
      eventParts(event('model/usage', { inputTokens: 1200, cacheReadTokens: 5, model: 'm' })),
    ).toEqual([
      {
        kind: 'table',
        rows: [
          ['輸入 token', '1,200'],
          ['快取讀 token', '5'],
        ],
      },
      { kind: 'fields', rows: [['model', 'm']] },
    ]);
    expect(eventParts(event('model/usage', { inputTokens: '多' }))).toEqual([
      { kind: 'fields', rows: [['inputTokens', '多']] },
    ]);
  });

  it('其他類型：全部欄位；沒有欄位就空', () => {
    expect(eventParts(event('session/other', { a: 1 }))).toEqual([
      { kind: 'fields', rows: [['a', '1']] },
    ]);
    expect(eventParts(event('session/other', {}))).toEqual([]);
  });
});
