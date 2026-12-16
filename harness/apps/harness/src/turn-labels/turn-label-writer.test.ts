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
  parseBackfillInput,
  parseBackfillResult,
  parseCorrectionInput,
  parseCorrectResult,
} from './turn-label-writer.js';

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
      topic: 'policy',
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
      topic: 'other',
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
          topic: 'policy',
          status: 'answered',
          topicsVersion: 1,
          by: 'dev',
        }),
      ).toEqual({ ok: false, error: 'turn_not_found' });
    }
    expect(log.events).toHaveLength(before);
  });
});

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
          topic: 'policy',
          status: 'answered',
          topicsVersion: 1,
          by: 'd',
        })
      ).ok,
    ).toBe(true);
    expect(await writer.backfill('t', 0, 1)).toEqual({ ok: false, error: 'unavailable' });
    expect(released).toBe(2);
  });

  it('補標交給那條 thread 的標籤掛件', async () => {
    const { log } = logWithQuestion();
    const writer = createLocalTurnLabelWriter(async () => ({
      log,
      labels: {
        detach: () => undefined,
        busy: () => false,
        backfill: async (from: number, to: number) => ({ labeled: from, skipped: to, failed: 0 }),
      } as never,
      release: () => undefined,
    }));
    expect(await writer.backfill('t', 1, 2)).toEqual({
      ok: true,
      counts: { labeled: 1, skipped: 2, failed: 0 },
    });
  });
});

describe('內部路由的本文', () => {
  const base = { turnSeq: 3, topicsVersion: 1, by: 'dev' };

  it('更正：至少一格、狀態在宣告裡、版本從 1 起', () => {
    expect(parseCorrectionInput({ ...base, status: 'answered' })).toEqual({
      ...base,
      status: 'answered',
    });
    expect(parseCorrectionInput({ ...base, topic: 'x' })).toEqual({ ...base, topic: 'x' });
    expect(parseCorrectionInput(base)).toBeUndefined();
    expect(parseCorrectionInput({ ...base, status: 'maybe' })).toBeUndefined();
    expect(parseCorrectionInput({ ...base, topic: '' })).toBeUndefined();
    expect(parseCorrectionInput({ ...base, topicsVersion: 0, status: 'answered' })).toBeUndefined();
    expect(parseCorrectionInput({ ...base, turnSeq: -1, status: 'answered' })).toBeUndefined();
    expect(parseCorrectionInput({ ...base, by: '', status: 'answered' })).toBeUndefined();
    expect(parseCorrectionInput(null)).toBeUndefined();
  });

  it('補標：兩個整數', () => {
    expect(parseBackfillInput({ from: 1, to: 2 })).toEqual({ from: 1, to: 2 });
    expect(parseBackfillInput({ from: '1', to: 2 })).toBeUndefined();
    expect(parseBackfillInput(undefined)).toBeUndefined();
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
    expect(
      parseBackfillResult({ ok: true, counts: { labeled: 1, skipped: 0, failed: 0 } }),
    ).toEqual({
      ok: true,
      counts: { labeled: 1, skipped: 0, failed: 0 },
    });
    expect(parseBackfillResult({ ok: true, counts: { labeled: 1 } })).toEqual({
      ok: false,
      error: 'unavailable',
    });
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
