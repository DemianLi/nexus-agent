import { describe, expect, it } from 'vitest';

import {
  appendAnswers,
  emptyConversation,
  reduceConversation,
  settleUnknownOutcome,
} from './conversation.js';
import type { Event } from './protocol.js';
import { readUnknownOutcomePayload } from './unknown-outcome-question.js';

const CALL = { log: 'root', seq: 9, callId: 'c-9', tool: 't', arguments: '{}' };
const ITEM = { ...CALL, seq: 4, callId: 'c-4', time: 1, code: 'MCP_TIMEOUT', agent: 'a' };
const FULL = {
  kind: 'unknown_outcome',
  question: 'q',
  current: { ...CALL, argumentsTruncated: true },
  items: [
    { ...ITEM, argumentsTruncated: true },
    { log: 'sub', seq: 0, agent: 'b', unreadable: true },
  ],
};

describe('readUnknownOutcomePayload', () => {
  it('完整的酬載原樣通過，多的欄位剝掉', () => {
    expect(readUnknownOutcomePayload(FULL)).toEqual(FULL);
    expect(
      readUnknownOutcomePayload({ ...FULL, extra: 1, current: { ...FULL.current, extra: 1 } }),
    ).toEqual(FULL);
  });

  it.each([
    ['沒有任何一筆', { ...FULL, items: [] }],
    ['編號重複', { ...FULL, items: [ITEM, ITEM] }],
    ['少了眼前這筆', { ...FULL, current: undefined }],
    ['少了問題編號', { ...FULL, question: undefined }],
    ['讀得到的那一筆少了工具名', { ...FULL, items: [{ ...ITEM, tool: undefined }] }],
    ['讀得到的那一筆少了時間', { ...FULL, items: [{ ...ITEM, time: undefined }] }],
    ['讀不到的那一份 seq 不是 0', { ...FULL, items: [{ log: 's', seq: 1, unreadable: true }] }],
    ['時間超出日期範圍', { ...FULL, items: [{ ...ITEM, time: 1e20 }] }],
    ['時間剛超過日期上限', { ...FULL, items: [{ ...ITEM, time: 8.64e15 + 1 }] }],
    ['眼前這筆少了 log', { ...FULL, current: { ...CALL, log: undefined } }],
    ['眼前這筆少了 seq', { ...FULL, current: { ...CALL, seq: undefined } }],
    ['眼前這筆少了參數', { ...FULL, current: { ...CALL, arguments: undefined } }],
    ['讀得到的那一筆少了 log', { ...FULL, items: [{ ...ITEM, log: undefined }] }],
    ['讀得到的那一筆少了 seq', { ...FULL, items: [{ ...ITEM, seq: undefined }] }],
    ['讀不到的那一份少了 log', { ...FULL, items: [{ seq: 0, unreadable: true }] }],
    ['讀不到的那一份少了 seq', { ...FULL, items: [{ log: 's', unreadable: true }] }],
    ['只有編號、沒說讀不到', { ...FULL, items: [{ log: 's', seq: 0 }] }],
    ['少了 kind', { ...FULL, kind: undefined }],
    ['時間是負的', { ...FULL, items: [{ ...ITEM, time: -1 }] }],
    ['時間是小數', { ...FULL, items: [{ ...ITEM, time: 1.5 }] }],
    ['seq 是小數', { ...FULL, items: [{ ...ITEM, seq: 1.5 }] }],
    ['少了呼叫編號', { ...FULL, items: [{ ...ITEM, callId: undefined }] }],
    ['seq 是負的', { ...FULL, items: [{ ...ITEM, seq: -1 }] }],
  ])('壞的被擋：%s', (_name, payload) => {
    expect(readUnknownOutcomePayload(payload)).toBeUndefined();
  });

  it('同一份日誌、不同 seq 不算重複', () => {
    const items = [ITEM, { ...ITEM, seq: 5 }];
    expect(readUnknownOutcomePayload({ ...FULL, items })?.items).toHaveLength(2);
  });

  it('同一個 seq、不同一份日誌不算重複', () => {
    const items = [ITEM, { ...ITEM, log: 'sub' }];
    expect(readUnknownOutcomePayload({ ...FULL, items })?.items).toHaveLength(2);
  });
});

describe('折疊', () => {
  const asked = reduceConversation(emptyConversation(), {
    type: 'event',
    seq: 1,
    method: 'input.requested',
    params: { namespace: [], timestamp: 0, data: { interrupt_id: 'i', payload: FULL } },
  } as Event);

  it('掛成一顆自己的種類，不是核准也不是提問', () => {
    expect(asked.status).toBe('awaiting-input');
    expect(asked.pendings).toEqual([
      {
        kind: 'unknown_outcome',
        interruptId: 'i',
        namespace: [],
        question: 'q',
        current: FULL.current,
        items: FULL.items,
      },
    ]);
    expect(appendAnswers(asked, 'i', [])).toBe(asked);
  });

  it('別的 kind 帶著同樣三格：不畫成結果不明', () => {
    const other = reduceConversation(emptyConversation(), {
      type: 'event',
      seq: 1,
      method: 'input.requested',
      params: {
        namespace: [],
        timestamp: 0,
        data: { interrupt_id: 'i', payload: { ...FULL, kind: 'something_else' } },
      },
    } as Event);
    expect(other.pendings).toEqual([]);
    expect(other.status).toBe('failed');
  });

  it('收掉一張、還有別張：照舊等人', () => {
    const two = {
      ...asked,
      pendings: [...asked.pendings, { ...asked.pendings[0]!, interruptId: 'j' }],
    };
    const settled = settleUnknownOutcome(two, 'i', 'q');
    expect(settled.pendings).toHaveLength(1);
    expect(settled.status).toBe('awaiting-input');
  });

  it('收卡要中斷 id 與問題編號都對', () => {
    expect(settleUnknownOutcome(asked, 'i', 'other')).toBe(asked);
    expect(settleUnknownOutcome(asked, 'x', 'q')).toBe(asked);
    const settled = settleUnknownOutcome(asked, 'i', 'q');
    expect(settled.pendings).toEqual([]);
    expect(settled.status).toBe('running');
  });
});
