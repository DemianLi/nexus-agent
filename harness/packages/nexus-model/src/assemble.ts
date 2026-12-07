/**
 * 把 chunk 串流組成一則訊息、把串流收完。**組訊息的函式只有這一份**：一次性的呼叫者（標題、摘要）與之後的 loop 都用它。
 *
 * 組法同 `BaseChatOpenAI` 的 `_generate` 在 native 下的聚合：chunk 先轉成 content-block 事件
 * （`convertOpenAICompletionsStream`），再由 `ChatModelStream` 收成一則 `AIMessage`。
 *
 * @module
 */

import { convertOpenAICompletionsStream } from '@langchain/core/language_models/openai_completions_stream';
import type { OpenAICompletionsStreamChunk } from '@langchain/core/language_models/openai_completions_stream';
import { ChatModelStream } from '@langchain/core/language_models/stream';
import type { AIMessage } from '@langchain/core/messages';

import type { ModelStreamChunk } from './port.js';

/** {@link collectModelStream} 的結果。 */
export interface CollectedModelStream {
  /** 組出來的訊息。 */
  readonly message: AIMessage;
  /** 串流裡最後一個非空的 `finish_reason`，**原始值**（沒映射）；從來沒有就是 `undefined`。 */
  readonly finishReason: string | undefined;
  /** 串流裡最後一個 `usage`；沒有就是 `undefined`。 */
  readonly usage: ModelStreamChunk['usage'] | undefined;
}

/** {@link collectModelStream} 的選項。 */
export interface CollectOptions {
  /** 中止訊號：舉起來就拋。 */
  readonly signal?: AbortSignal;
}

/**
 * 把一條 chunk 串流收完、組成一則訊息，同時交出原始的 `finish_reason`（標題只收原始值是 `stop` 的回覆）。
 *
 * @throws {Error} 串流沒有任何 chunk（`Received empty response from chat model call.`，同 `BaseChatOpenAI` 的聚合）。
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
