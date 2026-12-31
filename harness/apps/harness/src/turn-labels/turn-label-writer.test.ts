/**
 * 每輪標籤的寫者那一側（#3950）：更正怎麼落進日誌、交件口的放手、內部路由兩端的本文，與讀盤時對 `turnSeq` 的關係檢查。
 */

import { AIMessage } from '@langchain/core/messages';
import { SessionCorruptionError, SessionLog, toLoggedMessage } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { assertStoredRelationships } from '../session-log-validation.js';
import { effectiveTurnLabels } from './turn-label-events.js';
import {
  applyCorrection,
  createLocalTurnLabelWriter,
  backfillResponse,
  parseBackfillOrder,
  readBackfillResponse,
  parseCorrectionInput,
  parseCorrectResult,
} from './turn-label-writer.js';
import type { OnBackfillTurn } from './turn-label-writer.js';

function logWithQuestion(): { log: SessionLog; turnSeq: number; replySeq: number } {
  const log = new SessionLog('t');
  const start = log.append('turn/start', { kind: 'message', text: '請假怎麼請？' });
  const reply = log.append('assistant/message', {
    message: toLoggedMessage(new AIMessage('填表單。')),
  });
  log.append('turn/end', {});
  return { log, turnSeq: start.seq, replySeq: reply.seq };
}

function label(log: SessionLog, turnSeq: number): void {
  log.append(
    'turn/label',
    { turnSeq, topic: 'procedure', status: 'answered', topicsVersion: 1 },
    { ignorable: true },
  );
}

describe('applyCorrection', () => {
  it('兩格都給：記一顆 ignorable 的更正，蓋過模型的標籤', () => {
    const { log, turnSeq } = logWithQuestion();
    label(log, turnSeq);
    const result = applyCorrection(log, {
      turnSeq,
      topics: ['policy'],
      status: 'unanswered',
      topicsVersion: 2,
      by: 'dev',
    });
    expect(result).toEqual({
      ok: true,
      label: { turnSeq, topic: 'policy', status: 'unanswered', topicsVersion: 2 },
    });
    const last = log.events.at(-1);
    expect(last).toMatchObject({
      type: 'turn/label-correction',
      ignorable: true,
      data: { turnSeq, topic: 'policy', status: 'unanswered', topicsVersion: 2, by: 'dev' },
    });
    expect(effectiveTurnLabels(log.events).get(turnSeq)).toMatchObject({
      topic: 'policy',
      status: 'unanswered',
    });
  });

  it('只給一格：另一格取那一題現在的標籤', () => {
    const { log, turnSeq } = logWithQuestion();
    label(log, turnSeq);
    const result = applyCorrection(log, {
      turnSeq,
      status: 'partial',
      topicsVersion: 1,
      by: 'dev',
    });
    expect(result).toEqual({
      ok: true,
      label: { turnSeq, topic: 'procedure', status: 'partial', topicsVersion: 1 },
    });
  });

  it('只給一格、那一題還沒有標籤：label_missing，不寫', () => {
    const { log, turnSeq } = logWithQuestion();
    const before = log.events.length;
    expect(
      applyCorrection(log, { turnSeq, status: 'partial', topicsVersion: 1, by: 'dev' }),
    ).toEqual({
      ok: false,
      error: 'label_missing',
    });
    expect(log.events).toHaveLength(before);
  });

  it('兩格都給、還沒有標籤：照樣寫（人工直接標）', () => {
    const { log, turnSeq } = logWithQuestion();
    const result = applyCorrection(log, {
      turnSeq,
      topics: ['other'],
      status: 'answered',
      topicsVersion: 1,
      by: 'buyer',
    });
    expect(result.ok).toBe(true);
  });

  it('turnSeq 不是一題的開頭：turn_not_found，不寫', () => {
    const { log, replySeq } = logWithQuestion();
    const before = log.events.length;
    for (const turnSeq of [replySeq, 999]) {
      expect(
        applyCorrection(log, {
          turnSeq,
          topics: ['policy'],
          status: 'answered',
          topicsVersion: 1,
          by: 'dev',
        }),
      ).toEqual({ ok: false, error: 'turn_not_found' });
    }
    expect(log.events).toHaveLength(before);
  });
});

const ORDER = [{ turnSeqs: [0] }, () => undefined, new AbortController().signal] as const;

describe('createLocalTurnLabelWriter', () => {
  it('載不到：thread_not_found；載得到：做完一定放手', async () => {
    const { log, turnSeq } = logWithQuestion();
    let released = 0;
    const writer = createLocalTurnLabelWriter(async (threadId) =>
      threadId === 't'
        ? {
            log,
            labels: undefined,
            release: () => {
              released += 1;
            },
          }
        : undefined,
    );
    expect(
      await writer.correct('nope', { turnSeq, status: 'answered', topicsVersion: 1, by: 'd' }),
    ).toEqual({
      ok: false,
      error: 'thread_not_found',
    });
    expect(
      (
        await writer.correct('t', {
          turnSeq,
          topics: ['policy'],
          status: 'answered',
          topicsVersion: 1,
          by: 'd',
        })
      ).ok,
    ).toBe(true);
    expect(await writer.backfill('t', ...ORDER)).toEqual({ ok: false, error: 'unavailable' });
    expect(released).toBe(2);
  });

  it('補貼交給那條 thread 的標籤掛件：名單與每一題的結果原樣過；中止了不算做完', async () => {
    const { log } = logWithQuestion();
    const stopping = new AbortController();
    const orders: unknown[] = [];
    const writer = createLocalTurnLabelWriter(async () => ({
      log,
      labels: {
        backfill: async (order: unknown, onTurn: OnBackfillTurn, signal: AbortSignal) => {
          orders.push(order);
          onTurn(3, 'labeled');
          expect(signal).toBe(stopping.signal);
        },
      } as never,
      release: () => undefined,
    }));
    const turns: unknown[] = [];
    const run = () =>
      writer.backfill(
        't',
        { turnSeqs: [3], addedVersion: 2 },
        (...turn) => void turns.push(turn),
        stopping.signal,
      );
    expect(await run()).toEqual({ ok: true });
    expect(orders).toEqual([{ turnSeqs: [3], addedVersion: 2 }]);
    expect(turns).toEqual([[3, 'labeled']]);
    stopping.abort();
    expect(await run()).toEqual({ ok: false, error: 'unavailable' });
  });

  it('在但這次載不進來：unavailable，不說成找不到', async () => {
    const writer = createLocalTurnLabelWriter(async () => 'unavailable');
    expect(await writer.backfill('t', ...ORDER)).toEqual({ ok: false, error: 'unavailable' });
    expect(
      await writer.correct('t', { turnSeq: 0, status: 'answered', topicsVersion: 1, by: 'd' }),
    ).toEqual({ ok: false, error: 'unavailable' });
  });
});

describe('內部路由的本文', () => {
  const base = { turnSeq: 3, topicsVersion: 1, by: 'dev' };

  it('更正：至少一格、狀態在宣告裡、版本從 1 起', () => {
    expect(parseCorrectionInput({ ...base, status: 'answered' })).toEqual({
      ...base,
      status: 'answered',
    });
    expect(parseCorrectionInput({ ...base, topics: ['x'] })).toEqual({ ...base, topics: ['x'] });
    expect(parseCorrectionInput(base)).toBeUndefined();
    expect(parseCorrectionInput({ ...base, status: 'maybe' })).toBeUndefined();
    expect(parseCorrectionInput({ ...base, topics: [''] })).toBeUndefined();
    expect(parseCorrectionInput({ ...base, topicsVersion: 0, status: 'answered' })).toBeUndefined();
    expect(parseCorrectionInput({ ...base, turnSeq: -1, status: 'answered' })).toBeUndefined();
    expect(parseCorrectionInput({ ...base, by: '', status: 'answered' })).toBeUndefined();
    expect(parseCorrectionInput(null)).toBeUndefined();
  });

  it('補貼的名單：整數的陣列，addedVersion 省略或是整數；別的都不收', () => {
    expect(parseBackfillOrder({ turnSeqs: [1, 2] })).toStrictEqual({ turnSeqs: [1, 2] });
    expect(parseBackfillOrder({ turnSeqs: [], addedVersion: 4 })).toStrictEqual({
      turnSeqs: [],
      addedVersion: 4,
    });
    for (const bad of [
      undefined,
      null,
      {},
      { turnSeqs: 1 },
      { turnSeqs: ['1'] },
      { turnSeqs: [1.5] },
      { turnSeqs: [1], addedVersion: '4' },
    ]) {
      expect(parseBackfillOrder(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it('回答讀不懂一律當 unavailable，認得的錯誤原樣', () => {
    expect(parseCorrectResult({ ok: false, error: 'turn_not_found' })).toEqual({
      ok: false,
      error: 'turn_not_found',
    });
    expect(parseCorrectResult({ ok: false, error: 'boom' })).toEqual({
      ok: false,
      error: 'unavailable',
    });
    expect(parseCorrectResult(null)).toEqual({ ok: false, error: 'unavailable' });
  });
});

describe('寫者與本文的邊角', () => {
  const base = { turnSeq: 3, topicsVersion: 1, by: 'dev' };

  it('只給主題：答了沒取現在的標籤；還沒有標籤就 label_missing', () => {
    const { log, turnSeq } = logWithQuestion();
    expect(
      applyCorrection(log, { turnSeq, topics: ['policy'], topicsVersion: 1, by: 'd' }),
    ).toEqual({
      ok: false,
      error: 'label_missing',
    });
    label(log, turnSeq);
    expect(
      applyCorrection(log, { turnSeq, topics: ['policy'], topicsVersion: 1, by: 'd' }),
    ).toStrictEqual({
      ok: true,
      label: { turnSeq, topic: 'policy', status: 'answered', topicsVersion: 1 },
    });
  });

  it('目標續跑的 turn/start 不算一題', () => {
    const log = new SessionLog('t');
    const start = log.append('turn/start', { kind: 'goal' } as never);
    log.append('turn/end', {});
    expect(
      applyCorrection(log, {
        turnSeq: start.seq,
        topics: ['policy'],
        status: 'answered',
        topicsVersion: 1,
        by: 'd',
      }),
    ).toEqual({ ok: false, error: 'turn_not_found' });
  });

  it('同一個 seq 帶 kind 的別種事件不算一題', () => {
    const events = [{ seq: 0, type: 'turn/end', data: { kind: 'message' } }];
    const log = { events, append: () => undefined } as unknown as SessionLog;
    expect(
      applyCorrection(log, {
        turnSeq: 0,
        topics: ['p'],
        status: 'answered',
        topicsVersion: 1,
        by: 'd',
      }),
    ).toEqual({ ok: false, error: 'turn_not_found' });
  });

  it('人工更正之後模型再貼一次：現在的標籤仍是更正那筆', () => {
    const { log, turnSeq } = logWithQuestion();
    label(log, turnSeq);
    applyCorrection(log, {
      turnSeq,
      topics: ['policy'],
      status: 'unanswered',
      topicsVersion: 1,
      by: 'd',
    });
    label(log, turnSeq);
    expect(effectiveTurnLabels(log.events).get(turnSeq)).toEqual({
      turnSeq,
      topic: 'policy',
      status: 'unanswered',
      topicsVersion: 1,
      source: 'correction',
    });
  });

  it('補標載不到：thread_not_found', async () => {
    const writer = createLocalTurnLabelWriter(async () => undefined);
    expect(await writer.backfill('nope', ...ORDER)).toEqual({
      ok: false,
      error: 'thread_not_found',
    });
  });

  it('更正本文：數字要真的是整數、字串要真的是字串；只帶給了的那一格', () => {
    for (const bad of [
      { ...base, turnSeq: '3', status: 'answered' },
      { ...base, turnSeq: 1.5, status: 'answered' },
      { ...base, topicsVersion: '2', status: 'answered' },
      { ...base, by: 5, status: 'answered' },
      { ...base, topics: 5 },
    ]) {
      expect(parseCorrectionInput(bad)).toBeUndefined();
    }
    expect(Object.keys(parseCorrectionInput({ ...base, status: 'answered' }) ?? {})).toStrictEqual([
      'turnSeq',
      'topicsVersion',
      'by',
      'status',
    ]);
    expect(Object.keys(parseCorrectionInput({ ...base, topics: ['x'] }) ?? {})).toStrictEqual([
      'turnSeq',
      'topicsVersion',
      'by',
      'topics',
    ]);
  });

  it('更正的回答：ok 且帶標籤才算寫下', () => {
    const value = { turnSeq: 3, topic: 'p', status: 'answered', topicsVersion: 1 };
    expect(parseCorrectResult({ ok: true, label: value })).toEqual({ ok: true, label: value });
    for (const bad of [
      { ok: 'true', label: value },
      { ok: true },
      { ok: true, label: null },
      { ok: true, label: 'x' },
    ]) {
      expect(parseCorrectResult(bad)).toEqual({ ok: false, error: 'unavailable' });
    }
  });

  it('補貼的回應：一題一行，最後一行是結果；切在哪裡都讀得回來', async () => {
    const response = backfillResponse(async (onTurn) => {
      onTurn(3, 'labeled');
      onTurn(9, 'failed');
      return { ok: false, error: 'thread_not_found' };
    });
    const text = await response.text();
    expect(text.trimEnd().split('\n')).toHaveLength(3);
    for (const size of [1, 7, text.length]) {
      const turns: unknown[] = [];
      const bytes = new TextEncoder().encode(text);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < bytes.length; at += size)
            controller.enqueue(bytes.slice(at, at + size));
          controller.close();
        },
      });
      expect(await readBackfillResponse(body, (...turn) => void turns.push(turn))).toEqual({
        ok: false,
        error: 'thread_not_found',
      });
      expect(turns).toEqual([
        [3, 'labeled'],
        [9, 'failed'],
      ]);
    }
  });

  it('補貼的回應：再試也打不開的原樣傳到前台，不變成可以再試', async () => {
    const response = backfillResponse(async () => ({ ok: false, error: 'unopenable' }));
    expect(await readBackfillResponse(response.body!, () => undefined)).toEqual({
      ok: false,
      error: 'unopenable',
    });
  });

  it('補貼的回應：沒有最後一行（行程死了）當沒做完；做的那一側拋了也一樣；認不得的行略過', async () => {
    const read = (text: string, turns: unknown[] = []) =>
      readBackfillResponse(new Response(text).body!, (...turn) => void turns.push(turn));
    const turns: unknown[] = [];
    const lines =
      '{"turnSeq":"1","outcome":"labeled"}\n{"turnSeq":1,"outcome":"deleted"}\n{"turnSeq":1,"outcome":"skipped"}\n';
    expect(await read(lines, turns)).toEqual({ ok: false, error: 'unavailable' });
    expect(turns).toEqual([[1, 'skipped']]);
    expect(await read('{"ok":true}\n')).toEqual({ ok: true });
    expect(await read('{"ok":false,"error":"boom"}\n')).toEqual({
      ok: false,
      error: 'unavailable',
    });
    const thrown = backfillResponse(() => Promise.reject(new Error('壞了')));
    expect(await read(await thrown.text())).toEqual({ ok: false, error: 'unavailable' });
  });
});

describe('讀盤的關係檢查：標籤的 turnSeq 要指到更早的一顆人話', () => {
  const question = { type: 'turn/start', seq: 0, time: 1, data: { kind: 'message', text: '嗨' } };
  const end = { type: 'turn/end', seq: 1, time: 1, data: {} };

  for (const type of ['turn/label-request', 'turn/label', 'turn/label-correction']) {
    it(`${type} 指到人話：過；指到別的：拒開`, () => {
      const good = [
        question,
        end,
        { type, seq: 2, time: 1, ignorable: true, data: { turnSeq: 0 } },
      ];
      expect(() =>
        assertStoredRelationships('a', good as unknown as SessionEvent[], 0),
      ).not.toThrow();
      const bad = [question, end, { type, seq: 2, time: 1, ignorable: true, data: { turnSeq: 1 } }];
      expect(() => assertStoredRelationships('a', bad as unknown as SessionEvent[], 0)).toThrow(
        SessionCorruptionError,
      );
      expect(() => assertStoredRelationships('a', bad as unknown as SessionEvent[], 0)).toThrow(
        `第 3 行的 ${type} 的 turnSeq 不是更早的一顆人話`,
      );
    });
  }

  it('非人話的 turn/start（目標續跑）不算', () => {
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { kind: 'goal' } },
      { type: 'turn/end', seq: 1, time: 1, data: {} },
      { type: 'turn/label', seq: 2, time: 1, ignorable: true, data: { turnSeq: 0 } },
    ];
    expect(() => assertStoredRelationships('a', events as unknown as SessionEvent[], 0)).toThrow(
      SessionCorruptionError,
    );
  });
});

describe('多個主題的更正', () => {
  it('只改答了沒：整串主題都在；改主題：整串換掉，一個的時候沒有 topics', () => {
    const { log, turnSeq } = logWithQuestion();
    log.append('turn/label', {
      turnSeq,
      topic: 'a',
      topics: ['a', 'b', 'c'],
      status: 'answered',
      topicsVersion: 1,
    });
    expect(
      applyCorrection(log, { turnSeq, status: 'partial', topicsVersion: 1, by: 'd' }),
    ).toStrictEqual({
      ok: true,
      label: { turnSeq, topic: 'a', topics: ['a', 'b', 'c'], status: 'partial', topicsVersion: 1 },
    });
    expect(effectiveTurnLabels(log.events).get(turnSeq)?.topics).toEqual(['a', 'b', 'c']);
    expect(
      applyCorrection(log, { turnSeq, topics: ['d'], topicsVersion: 1, by: 'd' }),
    ).toStrictEqual({
      ok: true,
      label: { turnSeq, topic: 'd', status: 'partial', topicsVersion: 1 },
    });
  });

  it('內部路由的 topics：1 到 5 個非空字串', () => {
    const base = { turnSeq: 3, topicsVersion: 1, by: 'dev' };
    const five = ['a', 'b', 'c', 'd', 'e'];
    expect(parseCorrectionInput({ ...base, topics: five })).toEqual({ ...base, topics: five });
    for (const topics of ['a', [], [...five, 'f'], [''], ['a', 5]]) {
      expect(parseCorrectionInput({ ...base, topics }), JSON.stringify(topics)).toBeUndefined();
    }
  });
});
