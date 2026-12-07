import { convertOpenAICompletionsStream } from '@langchain/core/language_models/openai_completions_stream';
import type { OpenAICompletionsStreamChunk } from '@langchain/core/language_models/openai_completions_stream';
import { ChatModelStream } from '@langchain/core/language_models/stream';
import type { AIMessage } from '@langchain/core/messages';

import type { ModelStreamChunk } from './port.js';

export interface CollectedModelStream {
  readonly message: AIMessage;
  /** 串流裡最後一個非空的 `finish_reason`，**原始值**（沒映射）；從來沒有就是 `undefined`。 */
  readonly finishReason: string | undefined;
  /** 串流裡最後一個 `usage`；沒有就是 `undefined`。 */
  readonly usage: ModelStreamChunk['usage'] | undefined;
}

export interface CollectOptions {
  /** 中止訊號：舉起來就拋。 */
  readonly signal?: AbortSignal;
}

/**
 * 把一條 chunk 串流收完、組成一則訊息，同時交出原始的 `finish_reason`。
 *
 * @throws {Error} 串流沒有任何 chunk（`Received empty response from chat model call.`）。
 */
export async function collectModelStream(
  stream: AsyncIterable<ModelStreamChunk>,
  options: CollectOptions = {},
): Promise<CollectedModelStream> {
  const { signal } = options;
  let sawChunk = false;
  let finishReason: string | undefined;
  let usage: ModelStreamChunk['usage'] | undefined;
  const watched = (async function* (): AsyncGenerator<OpenAICompletionsStreamChunk> {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      sawChunk = true;
      const reason = chunk.choices[0]?.finish_reason;
      if (reason !== undefined && reason !== null) finishReason = reason;
      if (chunk.usage !== undefined && chunk.usage !== null) usage = chunk.usage;
      yield chunk as unknown as OpenAICompletionsStreamChunk;
    }
  })();
  const message = await new ChatModelStream({
    async *[Symbol.asyncIterator]() {
      yield* convertOpenAICompletionsStream(watched, { streamUsage: true, provider: 'openai' });
    },
  });
  signal?.throwIfAborted();
  if (!sawChunk) throw new Error('Received empty response from chat model call.');
  return { message, finishReason, usage };
}
