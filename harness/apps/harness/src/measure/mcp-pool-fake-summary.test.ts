import { SUMMARY_ENTRY_INSTRUCTION, SUMMARY_INSTRUCTION, parseEntryDraft } from '@nexus/core';
import { describe, expect, it } from 'vitest';
import { lastUserText, summaryReply } from './mcp-pool-fake-summary.js';

describe('假模型的摘要回覆', () => {
  it('索引條目的回覆讀得成條目', () => {
    const reply = summaryReply(SUMMARY_ENTRY_INSTRUCTION, 7);
    expect(reply).toBeDefined();
    expect(parseEntryDraft(reply!, 0)).toMatchObject({
      title: '量測會話第 7 輪之前',
      anchors: 'item-7',
    });
  });

  it('現況的回覆照指令的八段標題依序寫', () => {
    const reply = summaryReply(SUMMARY_INSTRUCTION, 7);
    expect(reply).toBeDefined();
    const headings = (text: string): string[] =>
      text.split('\n').filter((line) => line.startsWith('## '));
    expect(headings(reply!)).toEqual(headings(SUMMARY_INSTRUCTION));
    expect(headings(reply!)).toHaveLength(8);
  });

  it('一般的 user 訊息不是摘要請求', () => {
    expect(summaryReply('第 7 輪：請查三個系統並整理重點。', 7)).toBeUndefined();
  });

  it('只看最後一則，而且要是 user', () => {
    expect(lastUserText([{ role: 'user', content: SUMMARY_INSTRUCTION }])).toBe(
      SUMMARY_INSTRUCTION,
    );
    expect(
      lastUserText([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b' },
          ],
        },
      ]),
    ).toBe('ab');
    expect(
      lastUserText([
        { role: 'user', content: SUMMARY_INSTRUCTION },
        { role: 'tool', content: 'x' },
      ]),
    ).toBe('');
  });

  it('陣列只接 text 片段，其他形狀當成沒有文字', () => {
    expect(
      lastUserText([
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'x' } },
            { type: 'text', text: 'a' },
          ],
        },
      ]),
    ).toBe('a');
    expect(lastUserText([{ role: 'user', content: { text: SUMMARY_INSTRUCTION } }])).toBe('');
    expect(lastUserText([{ role: 'user' }])).toBe('');
  });
});
