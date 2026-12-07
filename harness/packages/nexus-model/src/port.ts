/**
 * `ModelPort`：loop 與模型之間的那一面。只有串流，沒有非串流的方法；一次性的呼叫者（標題、摘要）自己用
 * {@link ./assemble.ts} 的 `collectModelStream` 收完。理由見 `docs/adr/` 的「模型 port 只有串流」。
 *
 * 請求與組出來的訊息先用 LangChain 的訊息型別（#2363 換掉）。成員名字避開 `BaseChatModel` 已有的
 * `stream`／`invoke`：真模型與假模型是同一個物件，兩面都有。
 *
 * @module
 */

import type { BindToolsInput } from '@langchain/core/language_models/chat_models';
import type { BaseMessage } from '@langchain/core/messages';

/**
 * 一顆 chunk：OpenAI Chat Completions 串流 chunk 的形狀。打端點的模型交 SDK 收到的原始 chunk、不翻譯；不打端點的模型（腳本、重放）交從回覆推出來的一顆。
 * 只寫監聽者會讀的格；`reasoning_content` 不在 SDK 的型別裡，所以是選填；`id`、`model` 選填。
 */
export interface ModelStreamChunk {
  readonly id?: string;
  readonly model?: string;
  readonly choices: readonly {
    readonly index: number;
    readonly delta?: {
      readonly role?: string | null;
      readonly content?: string | null;
      readonly reasoning_content?: string | null;
      readonly tool_calls?: readonly {
        readonly index: number;
        readonly id?: string;
        readonly type?: string;
        readonly function?: { readonly name?: string; readonly arguments?: string };
      }[];
    };
    readonly finish_reason?: string | null;
  }[];
  readonly usage?: {
    readonly prompt_tokens: number;
    readonly completion_tokens: number;
    readonly total_tokens: number;
    readonly prompt_tokens_details?: { readonly cached_tokens?: number } | null;
    readonly completion_tokens_details?: { readonly reasoning_tokens?: number } | null;
  } | null;
}

/** 一次呼叫的路由。`effort` 沒有就是供應商／型錄的預設，**不寫 `'default'`**。 */
export interface ModelRoute {
  readonly model: string;
  /** 推理強度（型錄宣告過的等級名，今天只有 `off`）。缺席＝預設行為。 */
  readonly effort?: string;
}

/**
 * 一次請求的圖片額度，來自型錄（`imageBudget`）。**兩格都省略＝不檢查**，同 dsh `LlmImageRequestBudget` 的「absent leaves … unbounded」。
 *
 * `countQuantum`／`byteQuantum`（dsh 讓路由一次多省幾張以維持快取前綴）我們沒有：省略的永遠是剛好夠的最少張數。
 */
export interface ImageBudget {
  /** 一次請求最多留幾張圖。 */
  readonly maxImages?: number;
  /** 一次請求的圖片 base64 總長度上限（位元組）。 */
  readonly maxBytes?: number;
}

/** 送給 {@link ModelPort.streamChunks} 的請求。 */
export interface ModelRequest {
  readonly messages: readonly BaseMessage[];
  /** 這次請求帶的工具（同 `bindTools` 收的）。 */
  readonly tools?: readonly BindToolsInput[];
  /** 中止訊號：舉起來就停止往下交 chunk、關連線。 */
  readonly signal?: AbortSignal;
  /** 供應端的呼叫選項（`tool_choice`、`strict`、`stream_options` 等），原樣併進請求參數。 */
  readonly params?: Readonly<Record<string, unknown>>;
}

/** {@link ModelPort.describeModel} 的唯讀描述。 */
export interface ModelDescription {
  /** 模型名（路由、窗口、上限、token 估算都靠它）。 */
  readonly model: string;
  /** 這顆模型走的路由。 */
  readonly route: ModelRoute;
  /** 顯示名（`BaseChatModel._llmType()` 那一格）。 */
  readonly displayName: string;
  /** 圖片額度；沒宣告就沒有。 */
  readonly imageBudget?: ImageBudget;
  /** 輸入 token 上限；不知道就沒有。 */
  readonly maxInputTokens?: number;
}

/**
 * 模型的 port 面。
 *
 * 另有兩條環境通道留給實作用，見 {@link ./channels.ts}：`beginAttemptReport`（fetch 層回報每次嘗試的用量）、
 * `streamFailureReporter`（回報串流失敗給重試）。
 */
export interface ModelPort {
  /**
   * 收一個請求，回 chunk 的串流。迭代它才送出請求。
   * @param request - 訊息、工具、中止訊號、供應端參數。
   */
  streamChunks(request: ModelRequest): AsyncIterable<ModelStreamChunk>;
  /** 唯讀的模型描述。 */
  describeModel(): ModelDescription;
  /**
   * 回答這個請求會送出哪些供應端參數（不含 `messages`）；不送請求。
   * @param request - 同 {@link ModelPort.streamChunks}，只看工具與供應端參數。
   */
  previewParams(request: Omit<ModelRequest, 'messages'>): Readonly<Record<string, unknown>>;
}
