import { describe, expect, it } from 'vitest';

import {
  charTimes,
  markerOf,
  overheadOf,
  requestMismatch,
  sentenceOfRequest,
  summarizeOverhead,
} from './harness-overhead.js';
import type { Sample } from './harness-overhead.js';

describe('overheadOf', () => {
  it('TTFT 與 TPOT 都扣掉上游實際花的時間', () => {
    // 上游收到後 230 才送第一個字（不是任何設定值），之後間隔 25、18。
    const out = overheadOf(
      { sentAt: 1000, charAt: [1300, 1330, 1345] },
      { receivedAt: 1040, charAt: [1270, 1295, 1313] },
    );
    expect(out.ttftMs).toBe(70);
    expect(out.tpotMs).toEqual([5, -3]);
  });

  it('client 一次收到好幾個字時，那幾個字是同一個時刻', () => {
    const charAt = charTimes([
      { at: 100, text: '一二' },
      { at: 150, text: '三' },
    ]);
    expect(charAt).toEqual([100, 100, 150]);
    expect(
      overheadOf({ sentAt: 0, charAt }, { receivedAt: 0, charAt: [100, 120, 140] }).tpotMs,
    ).toEqual([-20, 30]);
  });

  it('代理對算一個字', () => {
    expect(charTimes([{ at: 5, text: '𠮷a' }])).toEqual([5, 5]);
  });

  it('兩邊字數不同就拋', () => {
    expect(() => overheadOf({ sentAt: 0, charAt: [1] }, { receivedAt: 0, charAt: [1, 2] })).toThrow(
      Error,
    );
    expect(() => overheadOf({ sentAt: 0, charAt: [] }, { receivedAt: 0, charAt: [] })).toThrow(
      Error,
    );
  });
});

describe('summarizeOverhead', () => {
  it('第一句與後續、短與長各自一組，取 nearest-rank 的 p50、p95', () => {
    const later = Array.from({ length: 20 }, (_, k): Sample => ({
      prompt: 'short',
      position: 'later',
      ttftMs: k + 1,
      tpotMs: [k, -k],
    }));
    const out = summarizeOverhead([
      { prompt: 'short', position: 'first', ttftMs: 900, tpotMs: [7] },
      ...later,
      { prompt: 'long', position: 'later', ttftMs: 33.333, tpotMs: [] },
    ]);
    expect(Object.keys(out).sort()).toEqual(['long.later', 'short.first', 'short.later']);
    expect(out['short.later']?.ttftAddedMs).toEqual({ n: 20, p50: 10, p95: 19 });
    expect(out['short.later']?.tpotAddedMs).toEqual({ n: 40, p50: 0, p95: 17 });
    expect(out['short.first']?.ttftAddedMs).toEqual({ n: 1, p50: 900, p95: 900 });
    expect(out['long.later']?.ttftAddedMs.p50).toBe(33.33);
  });
});

describe('sentenceOfRequest', () => {
  const user = (content: unknown): object => ({ role: 'user', content });

  it('認最靠後那一句的記號，略過後面沒有記號的插入訊息', () => {
    const body = {
      messages: [
        user(`${markerOf(1)}舊的一句`),
        { role: 'assistant', content: markerOf(9) },
        user([{ type: 'text', text: `${markerOf(2)}這一句` }]),
        user('Time sampled while preparing turn 2'),
      ],
    };
    expect(sentenceOfRequest(body)).toBe(2);
  });

  it('沒有記號就是旁路請求', () => {
    expect(sentenceOfRequest({ messages: [user('替這段取標題')] })).toBeUndefined();
    expect(sentenceOfRequest({})).toBeUndefined();
  });
});

describe('requestMismatch', () => {
  it('一句剛好一個請求才放行', () => {
    expect(requestMismatch(2, [0, 1])).toBeUndefined();
    expect(requestMismatch(2, [1, 0])).toBeUndefined();
  });

  it.each([
    ['多一個旁路請求', [0, 1, undefined]],
    ['同一句打兩次', [0, 0]],
    ['少一個', [0]],
    ['認不出的那個頂掉一句', [0, undefined]],
    ['序號超出範圍', [0, 2]],
  ])('%s', (_, requests) => {
    expect(requestMismatch(2, requests)).toBeDefined();
  });
});
