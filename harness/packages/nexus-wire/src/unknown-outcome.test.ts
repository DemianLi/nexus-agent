import { describe, expect, it } from 'vitest';

import { answersUnknownOutcome, parseUnknownOutcomeParams } from './unknown-outcome.js';

const QUESTION = '00112233445566778899aabbccddeeff';
const answer = { log: 'l', seq: 3, choice: 'redo' };
const response = { kind: 'unknown_outcome', question: QUESTION, answers: [answer] };
const params = { namespace: ['a'], interrupt_id: 'i-1', response };

const withAnswer = (change: object) => ({
  ...params,
  response: { ...response, answers: [answer, { ...answer, ...change }] },
});

describe('parseUnknownOutcomeParams', () => {
  it('收得下的原樣回來：三種選擇、seq 是 0 與最大的安全整數、空的 namespace', () => {
    const full = {
      ...params,
      namespace: [],
      response: {
        ...response,
        answers: [
          { log: '', seq: 0, choice: 'done' },
          { log: 'l', seq: Number.MAX_SAFE_INTEGER, choice: 'stop' },
          answer,
        ],
      },
    };
    expect(parseUnknownOutcomeParams(full)).toEqual(full);
  });

  it.each<[string, unknown]>([
    ['seq 是負數', withAnswer({ seq: -1 })],
    ['seq 是小數', withAnswer({ seq: 1.5 })],
    ['seq 超過安全整數', withAnswer({ seq: 2 ** 53 })],
    ['seq 是字串', withAnswer({ seq: '1' })],
    ['不認得的選項', withAnswer({ choice: 'approve' })],
    ['沒有選項', withAnswer({ choice: undefined })],
    ['log 不是字串', withAnswer({ log: 1 })],
    ['一筆多一個鍵', withAnswer({ callId: 'c' })],
    ['清單是空的', { ...params, response: { ...response, answers: [] } }],
    ['清單不是陣列', { ...params, response: { ...response, answers: answer } }],
    ['response 多一個鍵', { ...params, response: { ...response, decisions: [] } }],
    ['編號有大寫', { ...params, response: { ...response, question: QUESTION.toUpperCase() } }],
    ['編號有十六進位以外的字', { ...params, response: { ...response, question: 'g'.repeat(32) } }],
    ['編號太短', { ...params, response: { ...response, question: QUESTION.slice(1) } }],
    ['編號太長', { ...params, response: { ...response, question: `${QUESTION}0` } }],
    ['編號前面多字', { ...params, response: { ...response, question: `\n${QUESTION}` } }],
    ['別的 kind', { ...params, response: { ...response, kind: 'approval' } }],
    ['params 多一個鍵', { ...params, responses: [] }],
    ['interrupt_id 不是字串', { ...params, interrupt_id: 5 }],
    ['沒有 namespace', { interrupt_id: 'i-1', response }],
    ['namespace 不是字串的陣列', { ...params, namespace: [1] }],
  ])('%s：不收', (_name, value) => {
    expect(parseUnknownOutcomeParams(value)).toBeUndefined();
  });
});

it('一萬筆都不對：只驗第一筆就停', () => {
  let read = 0;
  const bad = {
    get log() {
      read++;
      return 1;
    },
    seq: 0,
    choice: 'done',
  };
  const answers = Array.from({ length: 10_000 }, () => bad);
  expect(
    parseUnknownOutcomeParams({ ...params, response: { ...response, answers } }),
  ).toBeUndefined();
  expect(read).toBeGreaterThan(0);
  expect(read).toBeLessThan(10);
});

describe('answersUnknownOutcome', () => {
  it('只看 response.kind，其餘不對也算', () => {
    expect(answersUnknownOutcome({ response: { kind: 'unknown_outcome' } })).toBe(true);
    for (const other of [
      undefined,
      null,
      {},
      { response: null },
      { response: { decisions: [{ type: 'approve' }] } },
      { response: { kind: 'approval' } },
      { responses: [{ response }] },
    ]) {
      expect(answersUnknownOutcome(other)).toBe(false);
    }
  });
});
