import type { BaseMessage } from '@langchain/core/messages';
import { replayConversation, SUMMARY_ENTRY_INSTRUCTION, SUMMARY_INSTRUCTION } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { expect } from 'vitest';

import { toolResultAsSeen } from './conversation-restore.js';

/**
 * 這份 prompt 是不是生摘要的那一次呼叫：模板（一則「Conversation to condense:」開頭的人話）或重播
 * （最後一則是摘要指令，[#2775](https://github.com/DemianLi/nexus-agent/issues/2775)）。`state` 與 `log` 的摘要請求形狀不同，
 * 比「兩邊每一輪 prompt 相同」的測試先用它把摘要那幾次分出去。
 *
 * @param prompt - 模型那一次收到的訊息串。
 * @returns 是不是生摘要的呼叫。
 */
export function isSummaryCallPrompt(prompt: readonly BaseMessage[]): boolean {
  const content = prompt.at(-1)?.content;
  return (
    content === SUMMARY_INSTRUCTION ||
    content === SUMMARY_ENTRY_INSTRUCTION ||
    (prompt.length === 1 &&
      typeof content === 'string' &&
      content.startsWith('Conversation to condense:'))
  );
}

/** 每一次主呼叫：日誌推出的歷史是不是實際送出的那一串。 */
export function derivedVersusActual(run: {
  model: { seen: readonly (readonly string[])[] };
  events: readonly SessionEvent[];
}): string[] {
  const mains = run.model.seen
    .map((messages, index) => ({ call: index + 1, messages }))
    .filter((entry) => entry.messages[0]?.startsWith('system:'));
  const starts = run.events.filter((event) => event.type === 'model/start');
  expect(starts).toHaveLength(mains.length);
  return starts.map((start, index) => {
    const replay = replayConversation(
      run.events.filter((event) => event.seq < start.seq),
      { toolResultAsSeen, applyPrunes: true, applyArgTruncations: true },
    );
    if (replay.kind !== 'replayed') return `call${mains[index]!.call}:${replay.kind}`;
    const derived = replay.messages.map((m) => `${m.getType()}:${String(m.content)}`);
    return JSON.stringify(derived) === JSON.stringify(mains[index]!.messages.slice(1))
      ? 'EQ'
      : `call${mains[index]!.call}:DIFF`;
  });
}
