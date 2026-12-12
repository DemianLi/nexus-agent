/**
 * 假模型碰到摘要請求時的回覆。摘要請求重播上一次主請求（帶著工具），最後一則 user 是兩段摘要指令之一；
 * 指令要模型只回文字、不叫工具，真的模型照做，假模型也要照做，否則摘要被拒收、每步重試，量到的是另一種工作負載。
 */

import { SUMMARY_ENTRY_INSTRUCTION, SUMMARY_INSTRUCTION } from '@nexus/core';

const firstLine = (text: string): string => text.split('\n', 1)[0]!;
const ENTRY_HEAD = firstLine(SUMMARY_ENTRY_INSTRUCTION);
const STATE_HEAD = firstLine(SUMMARY_INSTRUCTION);

/** 請求最後一則訊息的文字；不是 user 或沒有文字時是空字串。 */
export function lastUserText(
  messages: readonly { readonly role: string; readonly content?: unknown }[],
): string {
  const last = messages.at(-1);
  if (last?.role !== 'user') return '';
  const { content } = last;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : '',
    )
    .join('');
}

/**
 * @param text - 請求最後一則 user 的文字，見 {@link lastUserText}。
 * @param turn - 寫進回覆的輪次，只為了讓每次的文字不同。
 * @returns 摘要請求的回覆文字；不是摘要請求回 `undefined`。
 */
export function summaryReply(text: string, turn: number): string | undefined {
  if (text.startsWith(ENTRY_HEAD))
    return [
      `Title: 量測會話第 ${turn} 輪之前`,
      '- 每輪依序查三個系統並整理重點。',
      `Anchors: item-${turn % 50}`,
    ].join('\n');
  if (text.startsWith(STATE_HEAD))
    return [
      '## Primary Request and Intent',
      '- 每輪查三個系統並整理重點。',
      '## Key Technical Concepts',
      '- (none)',
      '## Files and Code',
      '- (none)',
      '## Errors and Fixes',
      '- (none)',
      '## Pending Jobs',
      '- (none)',
      '## Current Work',
      `- 第 ${turn} 輪`,
      '## Next Step',
      '- (none)',
      '## Critical Context',
      '- (none)',
    ].join('\n');
  return undefined;
}
