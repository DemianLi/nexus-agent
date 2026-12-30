import { describe, expect, it } from 'vitest';

import {
  FILE_CHARS,
  REPLY_CHARS,
  STALL_MS,
  fileText,
  foreignMarkers,
  markerOf,
  maxSilence,
  parseScript,
  replyText,
  spread,
  turnProblems,
  userText,
} from './group-node.js';
import type { Script, TurnResult } from './group-node.js';

const script: Script = { slot: 3, turn: 7, mode: 'tools', chunks: 4, gapMs: 0 };
const answered = (reply: string): TurnResult => ({
  slot: 3,
  turn: 7,
  outcome: 'completed',
  acceptMs: 1,
  firstMs: 2,
  totalMs: 3,
  maxGapMs: 1,
  reply,
});

describe('group-node 的判定', () => {
  it('腳本寫進使用者訊息再讀得回來；被跳脫過的不當成腳本', () => {
    expect(parseScript(userText(script))).toEqual(script);
    expect(parseScript(JSON.stringify({ text: userText(script) }))).toBeUndefined();
  });

  it('長度是報告寫的那幾個字數', () => {
    expect(fileText(3, 7)).toHaveLength(FILE_CHARS);
    expect(replyText(3, 7)).toHaveLength(REPLY_CHARS);
  });

  it('自己的回覆是綠的；別格的、別輪的、沒完成的都是紅的', () => {
    expect(turnProblems(answered(replyText(3, 7)))).toEqual([]);
    expect(turnProblems(answered(replyText(4, 7))).join()).toContain(`混到 ${markerOf(4)}`);
    expect(turnProblems(answered(replyText(3, 6)))).toHaveLength(1);
    expect(turnProblems({ ...answered(replyText(3, 7)), outcome: 'cut' })).toHaveLength(1);
    expect(foreignMarkers(3, fileText(3, 1) + fileText(5, 1))).toEqual([markerOf(5)]);
  });

  it('沉默量得到中間的洞，也量得到還沒等到的那一段', () => {
    expect(maxSilence([0, 1_000, 17_000, 18_000], 18_500)).toBeGreaterThan(STALL_MS);
    expect(maxSilence([0, 1_000], 17_500)).toBe(16_500);
    expect(maxSilence([0, 1_000, 2_000], 2_500)).toBe(1_000);
  });

  it('摘要是最小、中位、最大', () => {
    expect(spread([3, 1, 2, 10])).toEqual({ n: 4, min: 1, median: 2.5, max: 10 });
    expect(spread([])).toBeNull();
  });
});
