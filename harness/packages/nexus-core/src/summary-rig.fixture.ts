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

export function summaryModel(fail?: () => Error) {
  return countingModel(() => {
    if (fail !== undefined) throw fail();
    return { text: '這是摘要。' };
  });
}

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
