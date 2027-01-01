/*
 * 照搬 `@langchain/openai@1.5.10`（MIT，Copyright (c) LangChain, Inc.；授權全文見
 * https://github.com/langchain-ai/langchainjs/blob/main/LICENSE）的 Chat Completions 那一支：
 * `dist/chat_models/index.js`（`ChatOpenAI` 外殼）、`dist/chat_models/base.js`（`BaseChatOpenAI`）、
 * `dist/chat_models/completions.js`（`ChatOpenAICompletions`）、`dist/converters/completions.js`，以及
 * `dist/utils/{client,errors,misc,tools,output}.js` 裡用得到的函式。兩層類別併成一層，請求與回應的處理照原樣。
 *
 * 只有 Chat Completions 一條路：Responses API、Azure、LangSmith gateway、結構化輸出、moderation、token 估算都沒有。會讓
 * `@langchain/openai` 改走別條路的工具形狀與呼叫選項在這裡拋（{@link assertCompletionsOnly}、{@link toCompletionsTool}），不會靜靜送出
 * 另一個請求；型號名不會讓它改路。環境變數只讀 `OPENAI_ORGANIZATION`，其餘的由 `openai` SDK 自己讀（例如 `OPENAI_BASE_URL`）。
 * `profile` 是基底的 `{}`。SDK 自己帶 `User-Agent: OpenAI/JS <版號>`（`openai@7.5.0` `client.js:801`），這個類別不另外加；送出前的 fetch
 * 一律換成我們的（`live-model.ts` 的 `withAttribution`）。
 * 建好之後才改的實例欄位（例如 `modelKwargs`）會進同一個實例之後的請求；`withConfig`／`bindTools` 建的新實例只沿用建構欄位。
 */

/**
 * 直接呼叫 `openai` SDK 的 chat model。走 Chat Completions 時，送出的請求本文
 * 跟 `@langchain/openai@1.5.10` 的 `ChatOpenAI` 逐位元組相同（工具的參數 schema 除外，見 {@link toSentTool}），交出來的串流事件、callback 與錯誤也相同；已知的差異列在
 * `base-chat-openai.test.ts` 的「已知的差異」，同一個檔的差分測試對同一個假端點比對。
 *
 * **這個檔維持照搬**：nexus 自己對請求與回應的修正（空內容、助手 `name`、串流內錯誤、閒置逾時、完成檢查、`User-Agent`）一律疊在
 * `live-model.ts` 的 fetch 層，不寫進這裡，差分測試才比得了。例外：native 的 `llm/stream` 環繞寫在這裡，因為它要包住 SDK 回的串流；
 * 沒有環繞函式時這條路照搬，差分測試比的就是它。撤除條件：差分測試不再拿 `@langchain/openai` 當基準。
 *
 * 繼承 `BaseChatModel`：`langchain` 的 `AgentNode` 與 native loop 的模型節點（`harness/packages/nexus-core/src/native-loop/model-node.ts`）要
 * `bindTools`／`invoke`；線上的 token、請求快照、`model/start` 都靠它發的 callback。
 *
 * @module
 */

import { randomUUID } from 'node:crypto';

import { ContextOverflowError, stampRetryable } from '@langchain/core/errors';
import type { BaseLanguageModelInput } from '@langchain/core/language_models/base';
import { isOpenAITool } from '@langchain/core/language_models/base';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type {
  BaseChatModelCallOptions,
  BaseChatModelParams,
  BindToolsInput,
} from '@langchain/core/language_models/chat_models';
import type { ChatModelStreamEvent } from '@langchain/core/language_models/event';
import { convertOpenAICompletionsStream } from '@langchain/core/language_models/openai_completions_stream';
import type { OpenAICompletionsStreamChunk } from '@langchain/core/language_models/openai_completions_stream';
import { ChatModelStream } from '@langchain/core/language_models/stream';
import {
  AIMessage,
  AIMessageChunk,
  ChatMessage,
  ChatMessageChunk,
  FunctionMessageChunk,
  HumanMessageChunk,
  SystemMessageChunk,
  ToolMessage,
  ToolMessageChunk,
  convertToProviderContentBlock,
  isAIMessage,
  isDataContentBlock,
  parseBase64DataUrl,
  parseMimeType,
} from '@langchain/core/messages';
import type { BaseMessage, BaseMessageChunk } from '@langchain/core/messages';
import {
  convertLangChainToolCallToOpenAI,
  makeInvalidToolCall,
  parseToolCall,
} from '@langchain/core/output_parsers/openai_tools';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import type { ChatGeneration, ChatResult } from '@langchain/core/outputs';
import type { Runnable } from '@langchain/core/runnables';
import { getEnvironmentVariable } from '@langchain/core/utils/env';
import { convertToOpenAITool, isLangChainTool } from '@langchain/core/utils/function_calling';
import { isInteropZodSchema } from '@langchain/core/utils/types';
import { APIConnectionTimeoutError, APIUserAbortError, OpenAI } from 'openai';
import type { ClientOptions } from 'openai';
import {
  beginFirstToken,
  beginPartialReply,
  imageBudgetOf,
  LLM_STREAM_CONFIG_KEY,
  routeOfModel,
} from '@nexus/core';
import type { ModelStreamAround } from '@nexus/core';
import type { ModelDescription, ModelPort, ModelRequest, ModelStreamChunk } from '@nexus/model';

/** {@link BaseChatOpenAI} 的建構欄位。沒列在這裡的 `ChatOpenAI` 欄位不讀（例如 `streaming`）。 */
export interface BaseChatOpenAIFields extends BaseChatModelParams {
  readonly model?: string;
  /** 被 `configuration.apiKey` 蓋過（同 `@langchain/openai`）。 */
  readonly apiKey?: ClientOptions['apiKey'];
  readonly configuration?: ClientOptions;
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
  readonly timeout?: number;
  /** 併進請求本文的其餘參數。 */
  readonly modelKwargs?: Record<string, unknown>;
  /** 串流請求帶 `stream_options.include_usage`。預設 `true`。 */
  readonly streamUsage?: boolean;
}

/** 呼叫時的選項；請求參數那幾格照 `@langchain/openai` 的 `ChatOpenAICallOptions` 讀，多半由 `bindTools` 與 middleware 帶進來。 */
export interface BaseChatOpenAICallOptions extends BaseChatModelCallOptions {
  readonly tools?: readonly unknown[];
  readonly strict?: boolean;
  readonly promptIndex?: number;
  readonly functions?: unknown;
  readonly function_call?: unknown;
  readonly response_format?: unknown;
  readonly stream_options?: unknown;
  readonly seed?: unknown;
  readonly parallel_tool_calls?: unknown;
  readonly audio?: unknown;
  readonly modalities?: unknown;
  readonly promptCacheKey?: unknown;
  readonly promptCacheRetention?: unknown;
  readonly verbosity?: unknown;
  readonly prediction?: unknown;
  readonly service_tier?: unknown;
  readonly reasoning?: unknown;
  readonly reasoningEffort?: unknown;
  readonly maxRetries?: number;
  /** 原樣交給 SDK 的請求選項（`headers` 之類）。 */
  readonly options?: Record<string, unknown>;
  /** native 的 `llm/stream`：`invoke`／`stream` 從 `configurable` 搬過來，見 {@link takeAround}。 */
  readonly [LLM_STREAM_CONFIG_KEY]?: ModelStreamAround;
}

type CallOptions = BaseChatOpenAICallOptions;
type Params = Record<string, unknown> & { model: string; stream?: boolean };
type RawToolCall = Parameters<typeof parseToolCall>[0];

const DEFAULT_MODEL = 'gpt-3.5-turbo';

/**
 * Chat Completions 的 chat model：三條呼叫路徑（`_generate`、`_streamResponseChunks`、`_streamChatModelEvents`）都經
 * {@link BaseChatOpenAI.completionWithRetry} 打 `openai` SDK；SDK client 建成 `maxRetries: 0`（`configuration.maxRetries` 會跟著 client 設定進每次請求的選項、蓋過它）。子類（`GuardedChatOpenAI` 等）要覆寫
 * `withConfig`，否則 `bindTools`／`withConfig` 建出來的會是這個基底類別。
 */
export class BaseChatOpenAI
  extends BaseChatModel<BaseChatOpenAICallOptions, AIMessageChunk>
  implements ModelPort
{
  model: string;
  /** 序列化時記成 `OPENAI_API_KEY` 的秘密佔位（同 `@langchain/openai`），值不會寫出去。 */
  apiKey: ClientOptions['apiKey'] | undefined;
  /** 沒在 `configuration` 給就讀 `OPENAI_ORGANIZATION`（同 `@langchain/openai`），送成 `OpenAI-Organization` 標頭；序列化時同 `apiKey` 記成秘密佔位。 */
  organization: string | null | undefined;
  temperature: number | undefined;
  topP: number | undefined;
  maxTokens: number | undefined;
  timeout: number | undefined;
  modelKwargs: Record<string, unknown>;
  streaming = false;
  streamUsage: boolean;
  /** 建構欄位原樣留著，`withConfig` 建新實例時用。 */
  fields: BaseChatOpenAIFields;
  defaultOptions: Partial<CallOptions> | undefined;
  /** @internal 第一次請求時才建。 */
  client: OpenAI | undefined;
  /** @internal */
  clientConfig: ClientOptions;

  override _llmType(): string {
    return 'openai';
  }

  static override lc_name(): string {
    return 'ChatOpenAI';
  }

  override get callKeys(): string[] {
    return [
      ...super.callKeys,
      'options',
      'function_call',
      'functions',
      'tools',
      'tool_choice',
      'promptIndex',
      'response_format',
      'seed',
      'reasoning',
      'reasoning_effort',
      'service_tier',
      'useResponsesApi',
    ];
  }

  override lc_serializable = true;

  override get lc_secrets(): Record<string, string> {
    return { apiKey: 'OPENAI_API_KEY', organization: 'OPENAI_ORGANIZATION' };
  }

  override get lc_aliases(): Record<string, string> {
    return { apiKey: 'openai_api_key', modelName: 'model' };
  }

  override get lc_serializable_keys(): string[] {
    return [
      'configuration',
      'logprobs',
      'topLogprobs',
      'prefixMessages',
      'supportsStrictToolCalling',
      'modalities',
      'audio',
      'temperature',
      'maxTokens',
      'topP',
      'frequencyPenalty',
      'presencePenalty',
      'n',
      'logitBias',
      'user',
      'streaming',
      'streamUsage',
      'model',
      'modelName',
      'modelKwargs',
      'stop',
      'stopSequences',
      'timeout',
      'apiKey',
      'cache',
      'maxConcurrency',
      'maxRetries',
      'verbose',
      'callbacks',
      'tags',
      'metadata',
      'disableStreaming',
      'zdrEnabled',
      'reasoning',
      'promptCacheKey',
      'promptCacheRetention',
      'verbosity',
      'useResponsesApi',
    ];
  }

  constructor(fields: BaseChatOpenAIFields) {
    super(fields);
    this.fields = fields;
    const configApiKey =
      typeof fields.configuration?.apiKey === 'string' ||
      typeof fields.configuration?.apiKey === 'function'
        ? fields.configuration.apiKey
        : undefined;
    this.apiKey = fields.apiKey ?? configApiKey;
    this.organization =
      fields.configuration?.organization ?? getEnvironmentVariable('OPENAI_ORGANIZATION');
    this.model = fields.model ?? DEFAULT_MODEL;
    this.modelKwargs = fields.modelKwargs ?? {};
    this.timeout = fields.timeout;
    this.temperature = fields.temperature;
    this.topP = fields.topP;
    this.maxTokens = fields.maxTokens;
    this.streamUsage = fields.streamUsage ?? true;
    this.clientConfig = {
      apiKey: this.apiKey,
      organization: this.organization,
      dangerouslyAllowBrowser: true,
      ...fields.configuration,
    };
  }

  override getLsParams(options: this['ParsedCallOptions']) {
    const params = this.invocationParams(options);
    return {
      ls_provider: 'openai',
      ls_model_name: this.model,
      ls_model_type: 'chat' as const,
      ls_temperature: (params['temperature'] as number | undefined) ?? undefined,
      ls_max_tokens: (params['max_tokens'] as number | undefined) ?? undefined,
      ls_stop: options.stop,
    };
  }

  /** @ignore */
  override _identifyingParams(): Record<string, unknown> {
    return { model_name: this.model, ...this.invocationParams(), ...this.clientConfig };
  }

  identifyingParams(): Record<string, unknown> {
    return this._identifyingParams();
  }

  _combineCallOptions(additionalOptions?: Partial<CallOptions>): CallOptions {
    return { ...this.defaultOptions, ...(additionalOptions ?? {}) } as CallOptions;
  }

  /**
   * 請求本文除了 `messages` 以外的那些格。
   * @param options - 呼叫選項（先併上 `withConfig` 帶的預設）。
   * @param extra - `streaming` 為真（或實例的 `streaming` 為真）時，沒指定 `stream_options` 且 `streamUsage` 開著才帶 `include_usage`。
   * @returns 請求參數；值是 `undefined` 的格送出時不會出現。
   */
  override invocationParams(
    options?: Partial<CallOptions>,
    extra?: { readonly streaming?: boolean },
  ): Params {
    const combined = this._combineCallOptions(options);
    assertCompletionsOnly(combined);
    let strict: boolean | undefined;
    if (combined.strict !== undefined) strict = combined.strict;
    let streamOptionsConfig: Record<string, unknown> = {};
    if (combined.stream_options !== undefined)
      streamOptionsConfig = { stream_options: combined.stream_options };
    else if (this.streamUsage && (this.streaming || extra?.streaming))
      streamOptionsConfig = { stream_options: { include_usage: true } };
    const audio = combined.audio;
    const modalities = combined.modalities;
    const params: Params = {
      model: this.model,
      temperature: this.temperature,
      top_p: this.topP,
      frequency_penalty: undefined,
      presence_penalty: undefined,
      logprobs: undefined,
      top_logprobs: undefined,
      n: undefined,
      logit_bias: undefined,
      stop: combined.stop,
      user: undefined,
      stream: this.streaming,
      functions: combined.functions,
      function_call: combined.function_call,
      tools: combined.tools?.length
        ? combined.tools.map((tool) => toCompletionsTool(tool, { strict }))
        : undefined,
      tool_choice: formatToOpenAIToolChoice(combined.tool_choice),
      response_format: combined.response_format,
      seed: combined.seed,
      ...streamOptionsConfig,
      parallel_tool_calls: combined.parallel_tool_calls,
      ...(audio ? { audio } : {}),
      ...(modalities ? { modalities } : {}),
      ...this.modelKwargs,
      prompt_cache_key: combined.promptCacheKey,
      prompt_cache_retention: combined.promptCacheRetention,
      verbosity: combined.verbosity,
    };
    if (combined.prediction !== undefined) params['prediction'] = combined.prediction;
    if (combined.service_tier !== undefined) params['service_tier'] = combined.service_tier;
    const effort = reasoningEffortOf(this.model, combined);
    if (effort !== undefined) params['reasoning_effort'] = effort;
    if (isReasoningModel(params.model))
      params['max_completion_tokens'] = this.maxTokens === -1 ? undefined : this.maxTokens;
    else params['max_tokens'] = this.maxTokens === -1 ? undefined : this.maxTokens;
    return params;
  }

  /**
   * 工具換成 Chat Completions 的 function 形狀，交給 {@link withConfig}：帶 `extras.providerToolDefinition` 的原樣送，
   * `extras.defer_loading` 為真的補 `defer_loading: true`；Responses 才收的形狀拋錯（{@link toCompletionsTool}）。
   */
  override bindTools(
    tools: BindToolsInput[],
    kwargs?: Partial<CallOptions>,
  ): Runnable<BaseLanguageModelInput, AIMessageChunk, CallOptions> {
    return this.withConfig({
      tools: toBoundTools(tools, kwargs?.strict),
      ...kwargs,
    } as Partial<CallOptions>);
  }

  /** 用同一份建構欄位建新實例、併上呼叫預設；不沿用建好之後才改的實例欄位。子類覆寫成建自己。 */
  override withConfig(
    config: Partial<CallOptions>,
  ): Runnable<BaseLanguageModelInput, AIMessageChunk, CallOptions> {
    const next = new BaseChatOpenAI(this.fields);
    next.defaultOptions = { ...this.defaultOptions, ...config };
    return next;
  }

  override async stream(input: BaseLanguageModelInput, options?: Partial<CallOptions>) {
    return super.stream(input, this._combineCallOptions(takeAround(options)));
  }

  override async invoke(input: BaseLanguageModelInput, options?: Partial<CallOptions>) {
    return super.invoke(input, this._combineCallOptions(takeAround(options)));
  }

  /** callback 收到的呼叫選項不帶 `llm/stream` 的環繞函式。 */
  override _getCallOptionsForTracing(
    options: this['ParsedCallOptions'],
    invocationParams: ReturnType<this['invocationParams']>,
  ): this['ParsedCallOptions'] {
    return withoutAround(super._getCallOptionsForTracing(options, invocationParams));
  }

  override async _generate(
    messages: BaseMessage[],
    rawOptions: this['ParsedCallOptions'],
    _runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    const options = this._combineCallOptions(rawOptions);
    options.signal?.throwIfAborted();
    if (isNativeStream(options)) return this.#aggregate(messages, options);
    const usageMetadata: Record<string, unknown> = {};
    const params = this.invocationParams(options);
    const messagesMapped = toCompletionsMessages(messages, this.model);
    const data = (await this.completionWithRetry(
      { ...params, stream: false, messages: messagesMapped },
      {
        signal: options.signal,
        maxRetries: options.maxRetries,
        ...options.options,
      },
    )) as CompletionResponse;
    const usage = data?.usage ?? {};
    const {
      completion_tokens: completionTokens,
      prompt_tokens: promptTokens,
      total_tokens: totalTokens,
      prompt_tokens_details: promptTokensDetails,
      completion_tokens_details: completionTokensDetails,
    } = usage;
    if (completionTokens)
      usageMetadata['output_tokens'] =
        ((usageMetadata['output_tokens'] as number) ?? 0) + completionTokens;
    if (promptTokens)
      usageMetadata['input_tokens'] =
        ((usageMetadata['input_tokens'] as number) ?? 0) + promptTokens;
    if (totalTokens)
      usageMetadata['total_tokens'] =
        ((usageMetadata['total_tokens'] as number) ?? 0) + totalTokens;
    if (
      promptTokensDetails?.audio_tokens !== null ||
      promptTokensDetails?.cached_tokens !== null ||
      promptTokensDetails?.cache_write_tokens != null
    )
      usageMetadata['input_token_details'] = {
        ...(promptTokensDetails?.audio_tokens !== null && {
          audio: promptTokensDetails?.audio_tokens,
        }),
        ...(promptTokensDetails?.cached_tokens !== null && {
          cache_read: promptTokensDetails?.cached_tokens,
        }),
        ...(promptTokensDetails?.cache_write_tokens != null && {
          cache_creation: promptTokensDetails?.cache_write_tokens,
        }),
      };
    if (
      completionTokensDetails?.audio_tokens !== null ||
      completionTokensDetails?.reasoning_tokens !== null
    )
      usageMetadata['output_token_details'] = {
        ...(completionTokensDetails?.audio_tokens !== null && {
          audio: completionTokensDetails?.audio_tokens,
        }),
        ...(completionTokensDetails?.reasoning_tokens !== null && {
          reasoning: completionTokensDetails?.reasoning_tokens,
        }),
      };
    const generations: ChatGeneration[] = [];
    for (const part of data?.choices ?? []) {
      const message = toBaseMessage(part.message ?? { role: 'assistant' }, data);
      const generation: ChatGeneration = {
        text: (part.message?.content as string | null | undefined) ?? '',
        message,
      };
      generation.generationInfo = {
        ...(part.finish_reason ? { finish_reason: part.finish_reason } : {}),
        ...(part.logprobs ? { logprobs: part.logprobs } : {}),
      };
      if (isAIMessage(generation.message))
        generation.message.usage_metadata = usageMetadata as never;
      generation.message = new AIMessage(
        Object.fromEntries(
          Object.entries(generation.message).filter(([key]) => !key.startsWith('lc_')),
        ) as never,
      );
      generations.push(generation);
    }
    return {
      generations,
      llmOutput: {
        tokenUsage: {
          promptTokens: usageMetadata['input_tokens'],
          completionTokens: usageMetadata['output_tokens'],
          totalTokens: usageMetadata['total_tokens'],
        },
      },
    };
  }

  /** content-block 那一套串流事件（core 在有偏好 stream-event 的 handler 時把 `invoke` 轉到這裡；v3 的 `streamEvents()` 也走這裡）。 */
  override _streamChatModelEvents(
    messages: BaseMessage[],
    rawOptions: this['ParsedCallOptions'],
    _runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatModelStreamEvent> {
    return this.#events(messages, this._combineCallOptions(rawOptions));
  }

  /**
   * 兩條路（`_generate` 的聚合、core 的 stream-event handler）共用的串流事件。**開串流這一刻就抓住這次呼叫的格子**，
   * 之後的事件可能在別的脈絡被拉；餵進去的事件，失敗時起訖紀錄器靠它記作廢的半段。所以這裡不是 generator 函式本身，
   * generator 函式是裡面那一層：呼叫這個方法的當下就跑 `beginPartialReply()`。
   *
   * 首字時刻（`beginFirstToken`）兩個 loop 都餵。**半段回覆只在 native 餵**：native 的 `model-node.ts` 放了 `llm/stream` 的環繞函式，`langgraph` 沒有。`langgraph` 下作廢的半段由 pump 在失敗收尾之後寫，
   * 寫不進去吞錯（`thread-pump.ts` 的 `#discardOpenReply`）；這裡也餵的話，`langgraph` 的位置與失敗行為都會變。
   */
  #events(messages: BaseMessage[], options: CallOptions): AsyncGenerator<ChatModelStreamEvent> {
    const feed = isNativeStream(options) ? beginPartialReply() : undefined;
    return this.#feeding(feed, beginFirstToken(), messages, options);
  }

  async *#feeding(
    feed: ((event: unknown) => void) | undefined,
    noteFirstToken: ((fragment: string) => void) | undefined,
    messages: BaseMessage[],
    options: CallOptions,
  ): AsyncGenerator<ChatModelStreamEvent> {
    const streamIterable = (await this.#openStream(
      messages,
      options,
    )) as AsyncIterable<OpenAICompletionsStreamChunk>;
    for await (const event of convertOpenAICompletionsStream(
      abortable(streamIterable, options.signal),
      { streamUsage: this.streamUsage, provider: 'openai' },
    )) {
      if (event.event === 'content-block-delta') {
        if (event.delta.type === 'text-delta') noteFirstToken?.(event.delta.text);
        if (event.delta.type === 'reasoning-delta') noteFirstToken?.(event.delta.reasoning);
      }
      feed?.(event);
      yield event;
    }
  }

  /**
   * 有 `llm/stream` 時 `_generate` 改打串流、用 core 處理 stream-event handler 的同一套聚合收成一則訊息，
   * 交出的形狀與 serve（有 stream-event handler、core 改走 `_streamChatModelEvents`）相同。
   */
  async #aggregate(messages: BaseMessage[], options: CallOptions): Promise<ChatResult> {
    let sawEvent = false;
    const events = this.#events(messages, options);
    const message = await new ChatModelStream({
      async *[Symbol.asyncIterator]() {
        for await (const event of events) {
          options.signal?.throwIfAborted();
          sawEvent = true;
          yield event;
        }
      },
    });
    options.signal?.throwIfAborted();
    if (!sawEvent) throw new Error('Received empty response from chat model call.');
    return { generations: [{ text: message.text, message }], llmOutput: undefined };
  }

  /**
   * 開一條串流請求。有 `llm/stream` 的環繞函式時交給它：迭代 `next()` 回的串流才送請求，監聽者不迭代就一個請求都不送。
   * 監聽者回的不是 `AsyncIterable`（包括回 Promise）時拋 `TypeError`，見 {@link streamFromListener}。
   */
  async #openStream(
    messages: BaseMessage[],
    options: CallOptions,
  ): Promise<AsyncIterable<unknown>> {
    const params = {
      ...this.invocationParams(options, { streaming: true }),
      messages: toCompletionsMessages(messages, this.model),
      stream: true,
    };
    const requestOptions = withoutAround(options);
    const request = async () =>
      (await this.completionWithRetry(params, requestOptions)) as AsyncIterable<ModelStreamChunk>;
    const around = options[LLM_STREAM_CONFIG_KEY];
    if (around === undefined) return request();
    return streamFromListener(
      around(async function* () {
        yield* await request();
      }),
    );
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    rawOptions: this['ParsedCallOptions'],
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const options = this._combineCallOptions(rawOptions);
    let defaultRole: string | undefined;
    const streamIterable = (await this.#openStream(
      messages,
      options,
    )) as AsyncIterable<CompletionChunk>;
    let usage: CompletionUsage | undefined;
    for await (const data of streamIterable) {
      if (options.signal?.aborted) return;
      const choice = data?.choices?.[0];
      if (data.usage) usage = data.usage;
      if (!choice) continue;
      const { delta } = choice;
      if (!delta) continue;
      const chunk = toMessageChunk(delta, data, defaultRole);
      defaultRole = delta.role ?? defaultRole;
      const newTokenIndices = { prompt: options.promptIndex ?? 0, completion: choice.index ?? 0 };
      if (typeof chunk.content !== 'string') {
        console.log(
          '[WARNING]: Received non-string content from OpenAI. This is currently not supported.',
        );
        continue;
      }
      const generationInfo: Record<string, unknown> = { ...newTokenIndices };
      if (choice.finish_reason != null) {
        generationInfo['finish_reason'] = choice.finish_reason;
        generationInfo['system_fingerprint'] = data.system_fingerprint;
        generationInfo['model_name'] = data.model;
        generationInfo['service_tier'] = data.service_tier;
      }
      const generationChunk = new ChatGenerationChunk({
        message: chunk,
        text: chunk.content,
        generationInfo,
      });
      yield generationChunk;
      await runManager?.handleLLMNewToken(
        generationChunk.text ?? '',
        newTokenIndices,
        undefined,
        undefined,
        undefined,
        { chunk: generationChunk },
      );
    }
    if (usage) {
      const inputTokenDetails = {
        ...(usage.prompt_tokens_details?.audio_tokens !== null && {
          audio: usage.prompt_tokens_details?.audio_tokens,
        }),
        ...(usage.prompt_tokens_details?.cached_tokens !== null && {
          cache_read: usage.prompt_tokens_details?.cached_tokens,
        }),
        ...(usage.prompt_tokens_details?.cache_write_tokens != null && {
          cache_creation: usage.prompt_tokens_details?.cache_write_tokens,
        }),
      };
      const outputTokenDetails = {
        ...(usage.completion_tokens_details?.audio_tokens !== null && {
          audio: usage.completion_tokens_details?.audio_tokens,
        }),
        ...(usage.completion_tokens_details?.reasoning_tokens !== null && {
          reasoning: usage.completion_tokens_details?.reasoning_tokens,
        }),
      };
      const generationChunk = new ChatGenerationChunk({
        message: new AIMessageChunk({
          content: '',
          response_metadata: { usage: { ...usage } },
          usage_metadata: {
            input_tokens: usage.prompt_tokens,
            output_tokens: usage.completion_tokens,
            total_tokens: usage.total_tokens,
            ...(Object.keys(inputTokenDetails).length > 0 && {
              input_token_details: inputTokenDetails,
            }),
            ...(Object.keys(outputTokenDetails).length > 0 && {
              output_token_details: outputTokenDetails,
            }),
          } as never,
        }),
        text: '',
      });
      yield generationChunk;
      await runManager?.handleLLMNewToken(
        generationChunk.text ?? '',
        { prompt: 0, completion: 0 },
        undefined,
        undefined,
        undefined,
        { chunk: generationChunk },
      );
    }
    if (options.signal?.aborted) throw new Error('AbortError');
  }

  async *streamChunks(request: ModelRequest): AsyncGenerator<ModelStreamChunk> {
    const options = this.#portOptions(request);
    options.signal?.throwIfAborted();
    const params = {
      ...this.invocationParams(options, { streaming: true }),
      messages: toCompletionsMessages([...request.messages], this.model),
      stream: true,
    };
    const stream = (await this.completionWithRetry(
      params,
      options,
    )) as AsyncIterable<ModelStreamChunk>;
    yield* abortable(stream, options.signal);
  }

  describeModel(): ModelDescription {
    const imageBudget = imageBudgetOf(this);
    const maxInputTokens = (this.profile as { maxInputTokens?: unknown } | undefined)
      ?.maxInputTokens;
    return {
      model: this.model,
      route: routeOfModel(this) ?? { model: this.model },
      displayName: this._llmType(),
      ...(imageBudget === undefined ? {} : { imageBudget }),
      ...(typeof maxInputTokens === 'number' ? { maxInputTokens } : {}),
    };
  }

  previewParams(request: Omit<ModelRequest, 'messages'>): Readonly<Record<string, unknown>> {
    return {
      ...this.invocationParams(this.#portOptions(request), { streaming: true }),
      stream: true,
    };
  }

  #portOptions(request: Omit<ModelRequest, 'messages'>): CallOptions {
    return this._combineCallOptions({
      ...(request.tools === undefined
        ? {}
        : {
            tools: toBoundTools(request.tools, request.params?.['strict'] as boolean | undefined),
          }),
      ...request.params,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    } as Partial<CallOptions>);
  }

  /**
   * 打一次 SDK。`maxRetries` 交給 `this.caller`（建構時的 `maxRetries`／`onFailedAttempt`），其餘選項連同建構時的 client 設定原樣當成
   * SDK 的請求選項。
   * 四條呼叫路徑的回應都從這裡出去，工具呼叫 id 在這裡換成不重複的字串（{@link stringifyToolCallIds}）。
   *
   * @returns SDK 的回應；串流請求是可迭代的 chunk。
   */
  async completionWithRetry(
    request: Params & { messages: unknown[] },
    requestOptions?: object,
  ): Promise<unknown> {
    const { maxRetries, ...sdkOptions } = (requestOptions ?? {}) as { maxRetries?: unknown };
    const clientOptions = this._getClientOptions(sdkOptions);
    return this.caller.callWithOptions(
      { maxRetries: maxRetries as number | undefined } as never,
      async () => {
        try {
          const response: unknown = await this.#client().chat.completions.create(
            request as never,
            clientOptions as never,
          );
          return request.stream === true
            ? withStringToolCallIds(response as AsyncIterable<unknown>)
            : stringifyToolCallIds(response, replyCalls());
        } catch (error) {
          throw wrapOpenAIClientError(error);
        }
      },
    );
  }

  /** @internal */
  _getClientOptions(options?: Record<string, unknown>): Record<string, unknown> {
    if (this.client === undefined) {
      const params: ClientOptions = { ...this.clientConfig, timeout: this.timeout, maxRetries: 0 };
      if (!params.baseURL) delete params.baseURL;
      this.client = new OpenAI(params);
    }
    return { ...this.clientConfig, ...options };
  }

  #client(): OpenAI {
    if (this.client === undefined) this._getClientOptions();
    return this.client as OpenAI;
  }
}

/** 串流裡一個 `index` 看到的 id：還沒給、留著供應商的、或換成了這裡配的。 */
type StreamedId = 'none' | 'kept' | 'assigned';

/** 一則回覆看過的工具呼叫：用掉的 id，與串流裡各 `index` 的狀態。非串流回應與一條串流各一份。 */
interface ReplyCalls {
  readonly ids: Set<string>;
  readonly streamed: Map<unknown, StreamedId>;
}

const replyCalls = (): ReplyCalls => ({ ids: new Set(), streamed: new Map() });

const newCallId = (): string => `call_${randomUUID().replaceAll('-', '')}`;

/**
 * 供應商回的工具呼叫 `id` 原地換成字串，而且同一則回覆裡每顆呼叫的不同；之後的日誌、歷史與送回去的請求都用換過的。
 *
 * - 數字、布林、物件、陣列換成 JSON 文字。
 * - 非串流的那一顆、串流裡那個 `index` 的第一段明給 `null` 或空字串的，配一個新的 `call_<32 位十六進位>`；串流裡第一段沒有
 *   `id` 這一格、後面在拿到任何 id 之前帶空字串的，在那一段配。
 * - 換成字串後跟前面某一顆相同的，第一顆留著，之後的配新的。
 * - 沒有 `id` 這一格的不動。串流後續 delta 的 `null` 是「這一段沒有 id」；已經有 id 的那一顆，後面的空字串改成 `null`。
 *
 * 串流沒給 `index` 的呼叫全算同一顆，彼此的 id 不分開。
 *
 * @param response - 非串流回應或串流的一顆 chunk；形狀不符的部分略過。
 * @param reply - 這則回覆到目前看過的呼叫，見 {@link ReplyCalls}。
 * @returns 傳進來的同一個物件。
 */
function stringifyToolCallIds<T>(response: T, reply: ReplyCalls): T {
  const choices = (response as { choices?: unknown } | null | undefined)?.choices;
  if (!Array.isArray(choices)) return response;
  for (const choice of choices as { message?: unknown; delta?: unknown }[]) {
    for (const part of [choice?.message, choice?.delta]) {
      const calls = (part as { tool_calls?: unknown } | null | undefined)?.tool_calls;
      if (!Array.isArray(calls)) continue;
      for (const call of calls as ({ id?: unknown; index?: unknown } | null)[]) {
        if (!call) continue;
        // 非串流的每一顆都是完整的呼叫；串流的同一顆分好幾段，照 `index` 認。
        const index = call.index ?? 0;
        const seen = part === choice.delta ? reply.streamed.get(index) : undefined;
        const first = seen === undefined;
        let state: StreamedId = seen ?? 'none';
        // 後續分段的空字串是「這一段沒有 id」。
        if (call.id === '' && (state === 'kept' || state === 'assigned')) call.id = null;
        // 空字串出現時那一顆還沒有任何 id（第一段就是，或第一段沒有那一格）：配一個，不然它到最後都沒有 id。
        if (call.id === '' || (first && call.id === null)) {
          call.id = newCallId();
          state = 'assigned';
        } else if (call.id != null) {
          // 配過 id 的那一顆，後面才到的供應商 id 不收：`concat` 那條路會留下兩個不同的值。
          if (state === 'assigned') call.id = null;
          else {
            if (typeof call.id !== 'string') call.id = JSON.stringify(call.id);
            if (state === 'none') {
              state = 'kept';
              if (reply.ids.has(call.id as string)) {
                call.id = newCallId();
                state = 'assigned';
              }
            }
          }
        }
        if (typeof call.id === 'string') reply.ids.add(call.id);
        if (part === choice.delta) reply.streamed.set(index, state);
      }
    }
  }
  return response;
}

async function* withStringToolCallIds<T>(source: AsyncIterable<T>): AsyncGenerator<T> {
  const reply = replyCalls();
  for await (const data of source) yield stringifyToolCallIds(data, reply);
}

interface CompletionUsage {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly total_tokens?: number;
  readonly prompt_tokens_details?: {
    readonly audio_tokens?: number | null;
    readonly cached_tokens?: number | null;
    readonly cache_write_tokens?: number | null;
  } | null;
  readonly completion_tokens_details?: {
    readonly audio_tokens?: number | null;
    readonly reasoning_tokens?: number | null;
  } | null;
}

interface CompletionDelta {
  readonly role?: string;
  readonly content?: string | null;
  readonly function_call?: unknown;
  readonly tool_calls?: readonly {
    readonly index?: number;
    readonly id?: string;
    readonly function?: { readonly name?: string; readonly arguments?: string };
  }[];
  readonly reasoning_content?: unknown;
  readonly audio?: Record<string, unknown>;
  readonly name?: string;
  readonly tool_call_id?: string;
}

interface CompletionChunk {
  readonly id?: string;
  readonly model?: string;
  readonly system_fingerprint?: string | null;
  readonly service_tier?: string | null;
  readonly usage?: CompletionUsage | null;
  readonly choices?: readonly {
    readonly index?: number;
    readonly finish_reason?: string | null;
    readonly delta?: CompletionDelta;
  }[];
}

interface CompletionMessage {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_calls?: readonly RawToolCall[];
  readonly function_call?: unknown;
  readonly reasoning_content?: unknown;
  readonly audio?: unknown;
}

interface CompletionResponse {
  readonly id?: string;
  readonly model?: string;
  readonly system_fingerprint?: string | null;
  readonly usage?: CompletionUsage;
  readonly choices?: readonly {
    readonly message?: CompletionMessage;
    readonly finish_reason?: string | null;
    readonly logprobs?: unknown;
  }[];
}

function toBoundTools(tools: readonly BindToolsInput[], strict: boolean | undefined): unknown[] {
  return tools.map((tool) => {
    if (hasProviderToolDefinition(tool)) return tool.extras.providerToolDefinition;
    const converted = toCompletionsTool(tool, { strict }) as Record<string, unknown>;
    if (isLangChainTool(tool) && tool.extras?.['defer_loading'] === true)
      return { ...converted, defer_loading: true };
    return converted;
  });
}

/**
 * `llm/stream` 的環繞函式在 `configurable` 裡進來（`model-node.ts` 放的），搬成呼叫選項：`configurable` 會跟著 config 往下傳，
 * 留著的話下一層的模型呼叫也會取到它。
 */
export function takeAround(
  options: Partial<CallOptions> | undefined,
): Partial<CallOptions> | undefined {
  const around = options?.configurable?.[LLM_STREAM_CONFIG_KEY] as ModelStreamAround | undefined;
  if (around === undefined) return options;
  const { [LLM_STREAM_CONFIG_KEY]: _taken, ...configurable } = options!.configurable!;
  return { ...options, configurable, [LLM_STREAM_CONFIG_KEY]: around };
}

/**
 * 這次呼叫是 native 的：`model-node.ts` 放了 `llm/stream` 的環繞函式（`langgraph` 沒有）。「`_generate` 改打串流」與「餵半段回覆給起訖紀錄器」
 * 都看這一個條件，所以兩件事永遠一起發生。
 */
function isNativeStream(options: CallOptions): boolean {
  return options[LLM_STREAM_CONFIG_KEY] !== undefined;
}

/**
 * 拿掉呼叫選項上的 `llm/stream` 環繞函式：沒有這把鍵就回同一個物件，有就回不含它的淺拷貝，不改原物件。用在交給 callback 與 SDK 的選項上。
 * @returns 不帶環繞函式的選項。
 */
export function withoutAround<T extends object>(options: T): T {
  if (!(LLM_STREAM_CONFIG_KEY in options)) return options;
  const { [LLM_STREAM_CONFIG_KEY]: _around, ...rest } = options as Record<string, unknown>;
  return rest as T;
}

/**
 * 不打端點的模型（重放、腳本）接上 `llm/stream`：有環繞函式就交給它一顆從這一則推出來的 chunk，它交回的串流排乾就丟。
 * 吐出去的仍是那一則，監聽者短路也一樣。
 * @throws {TypeError} 環繞函式回的不是 `AsyncIterable`（包括回 Promise）時，見 {@link streamFromListener}。
 */
export async function passAroundOnce(options: object, message: AIMessage): Promise<void> {
  const around = (options as { readonly [LLM_STREAM_CONFIG_KEY]?: ModelStreamAround })[
    LLM_STREAM_CONFIG_KEY
  ];
  if (around === undefined) return;
  const chunk = chunkOfMessage(message);
  for await (const _ of streamFromListener(
    around(async function* () {
      yield chunk;
    }),
  ))
    continue;
}

/**
 * 驗監聽者回的是 `AsyncIterable`（只看 `Symbol.asyncIterator`，不驗 chunk 形狀），不是就拋 `TypeError`。回 Promise 也拋、不先 `await`：
 * `waterfall` 同步派發，內層監聽者回的值原樣成為外層 `next()` 的回傳，外層迭代它（`for await`／`yield*`）時當場拋 JS 自己的 `TypeError`。
 * 在這裡 `await` 只救得了原樣傳到最外層的那個 Promise，同一位監聽者能不能用就要看外層怎麼寫。
 * 拋之前替收到的 Promise 接住 reject：沒人等它，監聽者之後拋的錯會成為未處理的 rejection，serve 因此退出。
 * @param wrapped - 環繞函式回的值。
 * @returns 同一個值，型別收窄成串流。
 */
function streamFromListener(wrapped: unknown): AsyncIterable<ModelStreamChunk> {
  if (wrapped instanceof Promise) wrapped.catch(() => undefined);
  if (
    typeof wrapped !== 'object' ||
    wrapped === null ||
    typeof (wrapped as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== 'function'
  )
    throw new TypeError(
      'llm/stream 的監聽者要回 chunk 的 AsyncIterable（next() 回的那一條，或自己 yield 的），收到的不是。' +
        '監聽者要寫成 async function*，或不帶 async 直接回 next()；回 Promise 的 async 函式不行',
    );
  return wrapped as AsyncIterable<ModelStreamChunk>;
}

/** 一則整理好的回覆推回一顆 chunk：文字、推理、工具呼叫、結束原因、用量。 */
export function chunkOfMessage(message: AIMessage): ModelStreamChunk {
  const reasoning = message.additional_kwargs['reasoning_content'];
  const usage = message.usage_metadata;
  const finishReason = message.response_metadata['finish_reason'];
  return {
    ...(message.id === undefined ? {} : { id: message.id }),
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          content: message.text,
          ...(typeof reasoning === 'string' ? { reasoning_content: reasoning } : {}),
          ...(message.tool_calls === undefined || message.tool_calls.length === 0
            ? {}
            : {
                tool_calls: message.tool_calls.map((call, index) => ({
                  index,
                  ...(call.id === undefined ? {} : { id: call.id }),
                  type: 'function' as const,
                  function: { name: call.name, arguments: JSON.stringify(call.args) },
                })),
              }),
        },
        finish_reason: typeof finishReason === 'string' ? finishReason : null,
      },
    ],
    ...(usage === undefined
      ? {}
      : {
          usage: {
            prompt_tokens: usage.input_tokens,
            completion_tokens: usage.output_tokens,
            total_tokens: usage.total_tokens,
          },
        }),
  };
}

/** 收到中止訊號就停止往下交 chunk（照 `ChatOpenAICompletions._streamChatModelEvents` 的 `abortableStream`）。 */
async function* abortable<T>(source: AsyncIterable<T>, signal: AbortSignal | undefined) {
  for await (const data of source) {
    if (signal?.aborted) return;
    yield data;
  }
}

function isReasoningModel(model: string | undefined): boolean {
  if (!model) return false;
  if (/^o\d/.test(model)) return true;
  if (model.startsWith('gpt-5') && !model.startsWith('gpt-5-chat')) return true;
  return false;
}

/** 推理模型才帶 `reasoning_effort`：先看 `reasoning.effort`，沒有再看 `reasoningEffort`。 */
function reasoningEffortOf(model: string, options: CallOptions): unknown {
  if (!isReasoningModel(model)) return undefined;
  let reasoning: Record<string, unknown> | undefined;
  const fromOptions = options.reasoning as Record<string, unknown> | undefined;
  if (fromOptions !== undefined) reasoning = { ...reasoning, ...fromOptions };
  if (options.reasoningEffort !== undefined && reasoning?.['effort'] === undefined)
    reasoning = { ...reasoning, effort: options.reasoningEffort };
  return reasoning?.['effort'];
}

function hasProviderToolDefinition(
  tool: unknown,
): tool is { extras: { providerToolDefinition: Record<string, unknown> } } {
  if (typeof tool !== 'object' || tool === null || !('extras' in tool)) return false;
  const extras = (tool as { extras?: unknown }).extras;
  return (
    typeof extras === 'object' &&
    extras !== null &&
    'providerToolDefinition' in extras &&
    typeof (extras as { providerToolDefinition?: unknown }).providerToolDefinition === 'object' &&
    (extras as { providerToolDefinition?: unknown }).providerToolDefinition !== null
  );
}

/**
 * 只有 Responses API 收、或 `@langchain/openai` 會改走別的 SDK 方法的呼叫選項，碰到就拋：這裡只有 `chat.completions.create` 一條路，
 * 照送會變成另一個請求。`json_schema` 的 `response_format` 在 `@langchain/openai` 會換 schema 並改走 `chat.completions.parse`（多一個
 * SDK 標頭）。
 */
function assertCompletionsOnly(options: Partial<CallOptions>): void {
  const loose = options as Record<string, unknown>;
  const responsesOnly = ['previous_response_id', 'text', 'truncation', 'include'].filter(
    (key) => loose[key] != null,
  );
  if ((options.reasoning as { summary?: unknown } | undefined)?.summary != null)
    responsesOnly.push('reasoning.summary');
  if (responsesOnly.length > 0)
    throw new Error(`不支援只有 Responses API 收的呼叫選項：${responsesOnly.join('、')}`);
  if ((options.response_format as { type?: unknown } | undefined)?.type === 'json_schema')
    throw new Error('不支援 json_schema 的 response_format（結構化輸出）');
}

/**
 * 工具定義換成 Chat Completions 的 `function` 形狀。Responses 才收的形狀（內建工具、custom 工具）拋錯：`@langchain/openai` 碰到它們會改走
 * Responses API，這裡沒有那一支。
 */
export function toCompletionsTool(
  tool: unknown,
  fields: { readonly strict?: boolean | undefined },
): unknown {
  if (typeof tool === 'object' && tool !== null) {
    if ('type' in tool && (tool as { type?: unknown }).type !== 'function')
      throw new Error(
        `不支援 Chat Completions 以外的工具形狀（type: ${String((tool as { type?: unknown }).type)}）`,
      );
    const metadata = (tool as { metadata?: unknown }).metadata;
    if (typeof metadata === 'object' && metadata !== null && 'customTool' in metadata)
      throw new Error('不支援 custom 工具（只有 Responses API 收）');
  }
  if (isOpenAITool(tool)) {
    if (fields.strict !== undefined)
      return toSentTool({ ...tool, function: { ...tool.function, strict: fields.strict } });
    return toSentTool(tool);
  }
  const toolDef = (isLangChainTool(tool as never) ? convertToOpenAITool(tool as never) : tool) as {
    function: { strict?: boolean };
  };
  if (fields.strict !== undefined) toolDef.function.strict = fields.strict;
  if (isLangChainTool(tool as never) && !isInteropZodSchema((tool as { schema?: unknown }).schema))
    Object.assign(toolDef.function, { [VALIDATED_AS_SENT]: true });
  return toSentTool(toolDef);
}

/**
 * 記在 `function` 上：這支工具拿 JSON Schema 驗參數。symbol 鍵跟著展開複製走（轉好的定義送請求前會再轉一次），不進請求本文。
 */
const VALIDATED_AS_SENT = Symbol('validated-as-sent');

/**
 * 送給模型的參數 schema。`strict` 工具原樣送：OpenAI 的 strict 要求每層物件都帶 `additionalProperties: false`。
 *
 * MCP 工具（`mcp__` 開頭）與拿 JSON Schema 驗參數的工具（`rawParameters`）只拿掉 `$schema` 與
 * `additionalProperties: false`，`required`、型別與上下限照宣告的送：驗參數時不補預設值，模型照精簡過的 schema 少填會被擋。
 * 其餘的工具多做三件事，見 {@link defaultsAsOptional}；它們驗參數的 schema 不經過這裡。
 */
function toSentTool(toolDef: unknown): unknown {
  const fn = (
    toolDef as {
      function?: {
        name?: string;
        parameters?: unknown;
        strict?: boolean;
        [VALIDATED_AS_SENT]?: boolean;
      };
    }
  ).function;
  if (fn?.parameters === undefined || fn.strict === true) return toolDef;
  const asDeclared = fn[VALIDATED_AS_SENT] === true || fn.name?.startsWith('mcp__') === true;
  return {
    ...(toolDef as object),
    function: { ...fn, parameters: slimSchema(fn.parameters, !asDeclared) },
  };
}

/** 值是「名字 → schema」的關鍵字：名字是資料（參數可能就叫 `$schema`），只走它們的值。 */
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions']);
/** 值是一份或一串 schema 的關鍵字。其餘（`default`、`const`、`enum`、`examples`…）是資料，原樣。 */
const SCHEMA_VALUES = new Set([
  'items',
  'prefixItems',
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'additionalProperties',
]);

type SchemaNode = Record<string, unknown>;

function slimSchema(schema: unknown, optionalDefaults: boolean): unknown {
  const slim = (each: unknown): unknown => slimSchema(each, optionalDefaults);
  if (Array.isArray(schema)) return schema.map(slim);
  if (typeof schema !== 'object' || schema === null) return schema;
  const node = Object.fromEntries(
    Object.entries(schema)
      .filter(
        ([key, value]) => key !== '$schema' && !(key === 'additionalProperties' && value === false),
      )
      .map(([key, value]) => {
        if (SCHEMA_VALUES.has(key)) return [key, slim(value)];
        if (!SCHEMA_MAPS.has(key)) return [key, value];
        const named = Object.entries(value as SchemaNode);
        return [key, Object.fromEntries(named.map(([name, each]) => [name, slim(each)]))];
      }),
  );
  // `required` 看原本的屬性：精簡過的屬性可能已經沒有 `default`。
  return optionalDefaults ? defaultsAsOptional(node, (schema as SchemaNode)['properties']) : node;
}

/**
 * 一層 schema：有 `default` 的屬性不列 `required`；拿掉絕對值是 `Number.MAX_SAFE_INTEGER` 的上下限（zod 的 `int()` 自己帶的）；
 * 「預設 null 又可為 null」拿掉 null 型別與那個 `default`。
 */
function defaultsAsOptional(node: SchemaNode, properties: unknown): SchemaNode {
  const out = { ...node };
  const { required } = out;
  if (Array.isArray(required) && typeof properties === 'object' && properties !== null) {
    const named = properties as Record<string, object>;
    const kept = (required as string[]).filter(
      (name) => !(Object.hasOwn(named, name) && Object.hasOwn(named[name]!, 'default')),
    );
    if (kept.length < required.length) {
      if (kept.length === 0) delete out['required'];
      else out['required'] = kept;
    }
  }
  for (const bound of ['minimum', 'maximum']) {
    if (Math.abs(out[bound] as number) === Number.MAX_SAFE_INTEGER) delete out[bound];
  }
  return out['default'] === null ? withoutNull(out) : out;
}

/**
 * `anyOf`（有它就不看 `type`）或 `type` 陣列拿掉 null 那一種與 `default`；只剩一種時攤平。沒有 null 可拿、或只有 null 一種時原樣。
 */
function withoutNull(node: SchemaNode): SchemaNode {
  const { default: _null, anyOf, type, ...rest } = node;
  if (Array.isArray(anyOf)) {
    const branches = (anyOf as SchemaNode[]).filter((branch) => branch['type'] !== 'null');
    if (branches.length === 0 || branches.length === anyOf.length) return node;
    return branches.length === 1 ? { ...branches[0], ...rest } : { ...rest, anyOf: branches };
  }
  if (Array.isArray(type)) {
    const types = type.filter((each) => each !== 'null');
    if (types.length === 0 || types.length === type.length) return node;
    return { type: types.length === 1 ? types[0] : types, ...rest };
  }
  return node;
}

function formatToOpenAIToolChoice(toolChoice: unknown): unknown {
  if (!toolChoice) return undefined;
  if (toolChoice === 'any' || toolChoice === 'required') return 'required';
  if (toolChoice === 'auto') return 'auto';
  if (toolChoice === 'none') return 'none';
  if (typeof toolChoice === 'string') return { type: 'function', function: { name: toolChoice } };
  return toolChoice;
}

function messageToOpenAIRole(message: BaseMessage): string {
  const type = message._getType();
  switch (type) {
    case 'system':
      return 'system';
    case 'ai':
      return 'assistant';
    case 'human':
      return 'user';
    case 'function':
      return 'function';
    case 'tool':
      return 'tool';
    case 'generic': {
      if (!ChatMessage.isInstance(message)) throw new Error('Invalid generic chat message');
      const role = message.role;
      if (!['system', 'developer', 'assistant', 'user', 'function', 'tool'].includes(role))
        console.warn(`Unknown message role: ${role}`);
      return role;
    }
    default:
      throw new Error(`Unknown message type: ${type}`);
  }
}

const LC_AUTOGENERATED_FILENAME = 'LC_AUTOGENERATED';

function requiredFilenameOf(block: { metadata?: Record<string, unknown> }): unknown {
  const filename =
    block.metadata?.['filename'] ?? block.metadata?.['name'] ?? block.metadata?.['title'];
  if (!filename) {
    console.warn(
      "OpenAI may require a filename for file uploads. Specify a filename in the content block metadata, e.g.: { type: 'file', mimeType: '...', data: '...', metadata: { filename: 'my-file.pdf' } }. Using placeholder filename 'LC_AUTOGENERATED'.",
    );
    return LC_AUTOGENERATED_FILENAME;
  }
  return filename;
}

type DataBlock = {
  source_type?: string;
  url?: string;
  data?: string;
  mime_type?: string;
  id?: string;
  text?: string;
  metadata?: Record<string, unknown>;
};

function audioFormatOf(sourceType: string | undefined, rawMimeType: string): string {
  let mimeType: { type: string; subtype: string };
  try {
    mimeType = parseMimeType(rawMimeType);
  } catch {
    throw new Error(
      `Audio blocks with source_type ${sourceType} must have mime type of audio/wav or audio/mp3`,
    );
  }
  if (mimeType.type !== 'audio' || (mimeType.subtype !== 'wav' && mimeType.subtype !== 'mp3'))
    throw new Error(
      `Audio blocks with source_type ${sourceType} must have mime type of audio/wav or audio/mp3`,
    );
  return mimeType.subtype;
}

/** 標準內容區塊（`isDataContentBlock`）換成 Chat Completions 的內容片段。 */
const completionsApiContentBlockConverter = {
  providerName: 'ChatOpenAI',
  fromStandardTextBlock(block: DataBlock) {
    return { type: 'text', text: block.text };
  },
  fromStandardImageBlock(block: DataBlock) {
    const detail = block.metadata?.['detail'];
    if (block.source_type === 'url')
      return { type: 'image_url', image_url: { url: block.url, ...(detail ? { detail } : {}) } };
    if (block.source_type === 'base64')
      return {
        type: 'image_url',
        image_url: {
          url: `data:${block.mime_type ?? ''};base64,${block.data}`,
          ...(detail ? { detail } : {}),
        },
      };
    throw new Error(
      `Image content blocks with source_type ${block.source_type} are not supported for ChatOpenAI`,
    );
  },
  fromStandardAudioBlock(block: DataBlock) {
    if (block.source_type === 'url') {
      const data = parseBase64DataUrl({ dataUrl: block.url ?? '' });
      if (!data)
        throw new Error(
          `URL audio blocks with source_type ${block.source_type} must be formatted as a data URL for ChatOpenAI`,
        );
      const format = audioFormatOf(block.source_type, data.mime_type || block.mime_type || '');
      return { type: 'input_audio', input_audio: { format, data: data.data } };
    }
    if (block.source_type === 'base64') {
      const format = audioFormatOf(block.source_type, block.mime_type ?? '');
      return { type: 'input_audio', input_audio: { format, data: block.data } };
    }
    throw new Error(
      `Audio content blocks with source_type ${block.source_type} are not supported for ChatOpenAI`,
    );
  },
  fromStandardFileBlock(block: DataBlock) {
    if (block.source_type === 'url') {
      const data = parseBase64DataUrl({ dataUrl: block.url ?? '' });
      const filename = requiredFilenameOf(block);
      if (!data)
        throw new Error(
          `URL file blocks with source_type ${block.source_type} must be formatted as a data URL for ChatOpenAI`,
        );
      return { type: 'file', file: { file_data: block.url, filename } };
    }
    if (block.source_type === 'base64') {
      const filename = requiredFilenameOf(block);
      return {
        type: 'file',
        file: { file_data: `data:${block.mime_type ?? ''};base64,${block.data}`, filename },
      };
    }
    if (block.source_type === 'id') return { type: 'file', file: { file_id: block.id } };
    throw new Error(
      `File content blocks with source_type ${block.source_type} are not supported for ChatOpenAI`,
    );
  },
};

/** v1 輸出格式（`response_metadata.output_version === 'v1'`）的使用者訊息內容片段。 */
function standardBlockToContentPart(block: Record<string, unknown>): unknown {
  if (block['type'] === 'image') {
    if (block['url']) return { type: 'image_url', image_url: { url: block['url'] } };
    if (block['data'])
      return {
        type: 'image_url',
        image_url: { url: `data:${String(block['mimeType'])};base64,${String(block['data'])}` },
      };
  }
  if (block['type'] === 'audio' && block['data']) {
    const [, subtype] = String(block['mimeType']).split('/');
    const format = subtype === 'wav' || subtype === 'mp3' ? subtype : 'wav';
    return { type: 'input_audio', input_audio: { data: String(block['data']), format } };
  }
  if (block['type'] === 'file') {
    if (block['data']) {
      const filename = requiredFilenameOf(block as DataBlock);
      return {
        type: 'file',
        file: {
          file_data: `data:${String(block['mimeType'])};base64,${String(block['data'])}`,
          filename,
        },
      };
    }
    if (block['fileId']) return { type: 'file', file: { file_id: block['fileId'] } };
  }
  return undefined;
}

/** v1 輸出格式的訊息。推理模型的 `system` 在這條路上不換成 `developer`：`@langchain/openai` 1.5.10 呼叫它時沒傳 `model`。 */
function standardMessageToCompletionsMessage(message: BaseMessage): Record<string, unknown> {
  const role = messageToOpenAIRole(message);
  const blocks = message.contentBlocks as unknown as Record<string, unknown>[];
  const textBlocks = () => blocks.filter((block) => block['type'] === 'text');
  if (role === 'developer') return { role: 'developer', content: textBlocks() };
  if (role === 'system') return { role: 'system', content: textBlocks() };
  if (role === 'assistant') {
    const param: Record<string, unknown> = { role: 'assistant', content: textBlocks() };
    if (AIMessage.isInstance(message) && !!message.tool_calls?.length)
      param['tool_calls'] = message.tool_calls.map(convertLangChainToolCallToOpenAI);
    else if (message.additional_kwargs['tool_calls'] != null)
      param['tool_calls'] = message.additional_kwargs['tool_calls'];
    if (
      Array.isArray(param['content']) &&
      param['content'].length === 0 &&
      param['tool_calls'] != null
    )
      param['content'] = null;
    return param;
  }
  if (role === 'tool' && ToolMessage.isInstance(message))
    return { role: 'tool', tool_call_id: message.tool_call_id, content: textBlocks() };
  if (role === 'function')
    return { role: 'function', name: message.name ?? '', content: textBlocks().join('') };
  const content: unknown[] = [];
  for (const block of blocks) {
    if (block['type'] === 'text') content.push({ type: 'text', text: block['text'] });
    const part = standardBlockToContentPart(block);
    if (part) content.push(part);
  }
  return { role: 'user', content };
}

const DROPPED_BLOCK_TYPES = new Set([
  'tool_use',
  'tool_call',
  'functionCall',
  'reasoning',
  'reasoning_content',
  'thinking',
]);

/**
 * LangChain 訊息換成 Chat Completions 的 `messages`（照 `convertMessagesToCompletionsMessageParams`）。
 * 已存日誌推回來的呼叫 id 可能是數字、布林或 `null`，送出去是它的 JSON 文字（{@link withWireCallIds}）；
 * `null` 只在呼叫與它的結果兩邊都是 `null` 時換（{@link pairedNullIds}）。
 *
 * @param model - 模型 id；推理模型的 `system` 換成 `developer`。
 * @returns 請求本文的 `messages`。
 */
export function toCompletionsMessages(messages: readonly BaseMessage[], model: string): unknown[] {
  const nullIds = pairedNullIds(messages);
  return messages.flatMap((message) =>
    [toCompletionsParams(message, model)]
      .flat()
      .map((param) => withWireCallIds(param as Record<string, unknown>, nullIds.has(message))),
  );
}

/**
 * 呼叫 id 是 `null`、緊接著的工具結果裡也有 `null` 的那幾則（助手訊息與那些結果）。只有一邊是 `null` 的照原樣送：
 * 那是供應商沒給 id 的那一輪，結果的 id 由 `native-loop/tool-node.ts` 填。
 */
function pairedNullIds(messages: readonly BaseMessage[]): ReadonlySet<BaseMessage> {
  const paired = new Set<BaseMessage>();
  messages.forEach((message, at) => {
    if (!AIMessage.isInstance(message)) return;
    if (!message.tool_calls?.some((call) => (call.id as unknown) === null)) return;
    for (let next = at + 1; next < messages.length; next += 1) {
      const result = messages[next]!;
      if (!ToolMessage.isInstance(result)) return;
      if ((result.tool_call_id as unknown) === null) paired.add(message).add(result);
    }
  });
  return paired;
}

function toCompletionsParams(message: BaseMessage, model: string): unknown {
  if (
    'output_version' in message.response_metadata &&
    message.response_metadata['output_version'] === 'v1'
  )
    return standardMessageToCompletionsMessage(message);
  let role = messageToOpenAIRole(message);
  if (role === 'system' && isReasoningModel(model)) role = 'developer';
  const content =
    typeof message.content === 'string'
      ? message.content
      : message.content.flatMap((part) => {
          if (isDataContentBlock(part))
            return convertToProviderContentBlock(
              part,
              completionsApiContentBlockConverter as never,
            );
          if (
            typeof part === 'object' &&
            part !== null &&
            'type' in part &&
            DROPPED_BLOCK_TYPES.has(part.type as string)
          )
            return [];
          return part;
        });
  const param: Record<string, unknown> = { role, content };
  if (message.name != null) param['name'] = message.name;
  if (message.additional_kwargs['function_call'] != null)
    param['function_call'] = message.additional_kwargs['function_call'];
  if (AIMessage.isInstance(message) && !!message.tool_calls?.length)
    param['tool_calls'] = message.tool_calls.map(convertLangChainToolCallToOpenAI);
  else {
    if (message.additional_kwargs['tool_calls'] != null)
      param['tool_calls'] = message.additional_kwargs['tool_calls'];
    if (ToolMessage.isInstance(message) && message.tool_call_id != null)
      param['tool_call_id'] = message.tool_call_id;
  }
  const audio = message.additional_kwargs['audio'];
  if (audio && typeof audio === 'object' && 'id' in audio)
    return [param, { role: 'assistant', audio: { id: (audio as { id: unknown }).id } }];
  return param;
}

/**
 * 一則請求訊息裡的呼叫 id（`tool_call_id` 與 `tool_calls[].id`）換成字串：數字與布林一律換成 JSON 文字，`null` 看 `includeNull`
 * （工具結果那一則的 `tool_call_id` 被省略的也補上）。
 *
 * @returns 有換的時候是新物件，不改傳進來的那一個（`tool_calls` 可能就是訊息上的 `additional_kwargs`）。
 */
function withWireCallIds(
  param: Record<string, unknown>,
  includeNull: boolean,
): Record<string, unknown> {
  const convert = (id: unknown): boolean =>
    typeof id === 'number' || typeof id === 'boolean' || (includeNull && id === null);
  const omitted = includeNull && param['role'] === 'tool' && param['tool_call_id'] === undefined;
  const id = omitted ? null : param['tool_call_id'];
  const result = convert(id) ? { ...param, tool_call_id: JSON.stringify(id) } : param;
  const calls = result['tool_calls'];
  if (!Array.isArray(calls) || !calls.some((call: { id?: unknown }) => convert(call.id)))
    return result;
  return {
    ...result,
    tool_calls: calls.map((call: { id?: unknown }) =>
      convert(call.id) ? { ...call, id: JSON.stringify(call.id) } : call,
    ),
  };
}

/** OpenRouter 的生圖回應把圖放在 `message.images`：有的話內容改成文字加圖片區塊。 */
function multiModalOutputOf(content: unknown, message: unknown): unknown {
  if (
    message &&
    typeof message === 'object' &&
    'images' in message &&
    Array.isArray((message as { images?: unknown }).images)
  ) {
    const images = (
      (message as { images: unknown[] }).images as { image_url?: { url?: unknown } }[]
    )
      .filter((image) => typeof image?.image_url?.url === 'string')
      .map((image) => ({ type: 'image', url: image.image_url?.url }));
    return [{ type: 'text', text: content }, ...images];
  }
  return content;
}

/** 非串流回應的那一則換成 LangChain 訊息（照 `convertCompletionsMessageToBaseMessage`）。 */
function toBaseMessage(message: CompletionMessage, rawResponse: CompletionResponse): BaseMessage {
  const rawToolCalls = message.tool_calls;
  switch (message.role) {
    case 'assistant': {
      const toolCalls = [];
      const invalidToolCalls = [];
      for (const rawToolCall of rawToolCalls ?? []) {
        try {
          toolCalls.push(parseToolCall(rawToolCall, { returnId: true }));
        } catch (error) {
          invalidToolCalls.push(makeInvalidToolCall(rawToolCall, (error as Error).message));
        }
      }
      const additional_kwargs: Record<string, unknown> = {
        function_call: message.function_call,
        tool_calls: rawToolCalls,
      };
      if (message.reasoning_content !== undefined)
        additional_kwargs['reasoning_content'] = message.reasoning_content;
      const response_metadata = {
        model_provider: 'openai',
        model_name: rawResponse.model,
        usage: { ...rawResponse.usage },
        ...(rawResponse.system_fingerprint
          ? { system_fingerprint: rawResponse.system_fingerprint }
          : {}),
      };
      if (message.audio) additional_kwargs['audio'] = message.audio;
      return new AIMessage({
        content: multiModalOutputOf(
          message.content || '',
          rawResponse.choices?.[0]?.message,
        ) as never,
        tool_calls: toolCalls as never,
        invalid_tool_calls: invalidToolCalls,
        additional_kwargs,
        response_metadata,
        id: rawResponse.id,
      } as never);
    }
    default:
      return new ChatMessage((message.content as string) || '', message.role ?? 'unknown');
  }
}

/** 串流的一段 delta 換成 LangChain 的訊息片段（照 `convertCompletionsDeltaToBaseMessageChunk`）。 */
function toMessageChunk(
  delta: CompletionDelta,
  rawResponse: CompletionChunk,
  defaultRole: string | undefined,
): BaseMessageChunk {
  const role = delta.role ?? defaultRole;
  const content = delta.content ?? '';
  let additional_kwargs: Record<string, unknown>;
  if (delta.function_call) additional_kwargs = { function_call: delta.function_call };
  else if (delta.tool_calls) additional_kwargs = { tool_calls: delta.tool_calls };
  else additional_kwargs = {};
  if (delta.reasoning_content !== undefined)
    additional_kwargs['reasoning_content'] = delta.reasoning_content;
  if (delta.audio)
    additional_kwargs['audio'] = { ...delta.audio, index: rawResponse.choices?.[0]?.index };
  const response_metadata = { model_provider: 'openai', usage: { ...rawResponse.usage } };
  if (role === 'user') return new HumanMessageChunk({ content, response_metadata });
  if (role === 'assistant') {
    const toolCallChunks = (Array.isArray(delta.tool_calls) ? delta.tool_calls : []).map(
      (rawToolCall) => ({
        name: rawToolCall.function?.name,
        args: rawToolCall.function?.arguments,
        id: rawToolCall.id,
        index: rawToolCall.index,
        type: 'tool_call_chunk' as const,
      }),
    );
    return new AIMessageChunk({
      content,
      tool_call_chunks: toolCallChunks,
      additional_kwargs,
      id: rawResponse.id,
      response_metadata,
    } as never);
  }
  if (role === 'system') return new SystemMessageChunk({ content, response_metadata });
  if (role === 'developer')
    return new SystemMessageChunk({
      content,
      response_metadata,
      additional_kwargs: { __openai_role__: 'developer' },
    });
  if (role === 'function')
    return new FunctionMessageChunk({
      content,
      additional_kwargs,
      name: delta.name as string,
      response_metadata,
    });
  if (role === 'tool')
    return new ToolMessageChunk({
      content,
      additional_kwargs,
      tool_call_id: delta.tool_call_id as string,
      response_metadata,
    });
  return new ChatMessageChunk({ content, role: role as string, response_metadata });
}

function isContextOverflow(error: object): boolean {
  if (String(error).includes('context_length_exceeded')) return true;
  const message = (error as { message?: unknown }).message;
  return (
    typeof message === 'string' &&
    (message.includes('Input tokens exceed the configured limit') ||
      message.includes('exceeds the context window') ||
      message.includes('maximum context length'))
  );
}

/** 在錯誤上記 `lc_error_code`，訊息後面接 LangChain 的排錯網址（照 `addLangChainErrorFields`）。網址接在 `message` 上，`classifyTurnFailure` 與日誌讀到的都是接過的這一串。 */
function withLangChainErrorCode<T extends object>(error: T, code: string): T {
  const target = error as T & { lc_error_code?: string; message: string };
  target.lc_error_code = code;
  target.message = `${target.message}\n\nTroubleshooting URL: https://docs.langchain.com/oss/javascript/langchain/errors/${code}/\n`;
  return target;
}

/**
 * SDK 拋出來的錯換成 LangChain 那一套（照 `wrapOpenAIClientError`）：逾時與中止換成具名的 `Error`，溢出換成 `ContextOverflowError`，
 * 幾個狀態碼補 `lc_error_code`，並標可不可以重試。
 * @returns 要往外拋的錯。
 */
export function wrapOpenAIClientError(error: unknown): unknown {
  if (!error || typeof error !== 'object') return error;
  const message = (error as { message?: unknown }).message;
  const status = (error as { status?: unknown }).status;
  if (error.constructor.name === APIConnectionTimeoutError.name && typeof message === 'string') {
    const wrapped = new Error(message);
    wrapped.name = 'TimeoutError';
    return stampRetryable(wrapped, true);
  }
  if (error.constructor.name === APIUserAbortError.name && typeof message === 'string') {
    const wrapped = new Error(message);
    wrapped.name = 'AbortError';
    return stampRetryable(wrapped, false);
  }
  if (isContextOverflow(error)) return ContextOverflowError.fromError(error as Error);
  if (status === 400 && typeof message === 'string' && message.includes('tool_calls'))
    return stampRetryable(withLangChainErrorCode(error, 'INVALID_TOOL_RESULTS'), false);
  if (status === 401)
    return stampRetryable(withLangChainErrorCode(error, 'MODEL_AUTHENTICATION'), false);
  if (status === 429)
    return stampRetryable(withLangChainErrorCode(error, 'MODEL_RATE_LIMIT'), true);
  if (status === 404)
    return stampRetryable(withLangChainErrorCode(error, 'MODEL_NOT_FOUND'), false);
  return error;
}
