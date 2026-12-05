/** 摘要測試共用的對話、假摘要模型與呼叫收尾。只給本套件的測試用，不從 `index.ts` 對外匯出。 */

import { AIMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';

import type { createSummarizer, SummarizationSettings } from './summarization.js';

export const BIG = '這是一段很長的內容。'.repeat(300);

export const conversation = (): BaseMessage[] => [
  new HumanMessage(BIG),
  new AIMessage('一'),
  new HumanMessage('二'),
  new AIMessage('三'),
  new HumanMessage('四'),
  new AIMessage('五'),
  new HumanMessage('短問題'),
];

export const TOKEN_TRIGGER: Partial<SummarizationSettings> = {
  trigger: [{ type: 'tokens', value: 2_000 }],
};

/** 摘要模型：每次 `invoke` 都回 `reply()`，並數次數。 */
export function countingModel(reply: () => unknown) {
  let invokes = 0;
  return {
    get invokes() {
      return invokes;
    },
    profile: {},
    invoke: async () => {
      invokes += 1;
      return reply();
    },
  };
}

/** {@link countingModel} 的常用形狀：`fail` 給了就拋它，否則回摘要。 */
export function summaryModel(fail?: () => Error) {
  return countingModel(() => {
    if (fail !== undefined) throw fail();
    return { text: '這是摘要。' };
  });
}

/**
 * 叫一次 `wrapModelCall`，拋出的錯收成 `error`。`handled` 累積下游收到的訊息串；`handlerThrows` 照它的長度（1 起算）
 * 決定那一次拋什麼，其餘回 `好。`。
 */
export async function callSummarizer(
  middleware: ReturnType<typeof createSummarizer>,
  request: Record<string, unknown>,
  handled: BaseMessage[][],
  handlerThrows?: (call: number) => Error | undefined,
): Promise<{ result?: unknown; error?: unknown }> {
  try {
    return {
      result: await middleware.wrapModelCall?.(
        { systemMessage: new SystemMessage('系統。'), tools: [], ...request } as never,
        ((sent: { messages: BaseMessage[] }) => {
          handled.push(sent.messages);
          const error = handlerThrows?.(handled.length);
          if (error !== undefined) throw error;
          return new AIMessage('好。');
        }) as never,
      ),
    };
  } catch (error) {
    return { error };
  }
}
