import { describe, expect, it } from 'vitest';

import {
  charTimes,
  markerOf,
  overheadOf,
  positiveInt,
  replyCharTimes,
  sentenceOfRequest,
  summarizeOverhead,
  upstreamBySentence,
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
        user([{ type: 'text', text: `${markerOf(2)}這一句` }]),
        { role: 'assistant', content: markerOf(9) },
        user('Time sampled while preparing turn 2'),
      ],
    };
    expect(sentenceOfRequest(body)).toBe(2);
  });

  it('同一則訊息有兩個記號時取後面那個', () => {
    expect(sentenceOfRequest({ messages: [user(`${markerOf(3)}引用${markerOf(4)}`)] })).toBe(4);
  });

  it('沒有記號就是旁路請求', () => {
    expect(sentenceOfRequest({ messages: [user('替這段取標題')] })).toBeUndefined();
    expect(sentenceOfRequest({})).toBeUndefined();
    expect(sentenceOfRequest(null)).toBeUndefined();
  });
});

describe('upstreamBySentence', () => {
  const request = (sentence: number | undefined, receivedAt: number) => ({
    sentence,
    timing: { receivedAt, charAt: [] },
  });

  it('一句剛好一個請求才放行，照句序排', () => {
    const out = upstreamBySentence(2, [request(1, 20), request(0, 10)]);
    expect(out.map((t) => t.receivedAt)).toEqual([10, 20]);
  });

  it.each([
    ['多一個旁路請求', [0, 1, undefined]],
    ['同一句打兩次', [0, 1, 1]],
    ['兩個請求都是同一句', [0, 0]],
    ['少一個', [0]],
    ['認不出的那個頂掉一句', [0, undefined]],
    ['序號超出範圍', [0, 2]],
  ])('%s就拋', (_, ids) => {
    const requests = ids.map((id) => request(id, 0));
    expect(() => upstreamBySentence(2, requests)).toThrow(Error);
  });
});

describe('replyCharTimes', () => {
  const deltas = [
    { at: 1, text: '一二' },
    { at: 2, text: '三' },
  ];

  it('內容相同才給時刻', () => {
    expect(replyCharTimes(deltas, '一二三')).toEqual([1, 1, 2]);
  });

  it('字數相同、內容不同也拋', () => {
    expect(() => replyCharTimes(deltas, '一二四')).toThrow(Error);
  });
});

describe('positiveInt', () => {
  it('沒給用預設，給了用給的', () => {
    expect(positiveInt('D', undefined, 200)).toBe(200);
    expect(positiveInt('D', '5', 200)).toBe(5);
  });

  it.each(['0', '-1', '1.5', 'x', ''])('%j 不收', (raw) => {
    expect(() => positiveInt('D', raw, 200)).toThrow(Error);
  });
});
