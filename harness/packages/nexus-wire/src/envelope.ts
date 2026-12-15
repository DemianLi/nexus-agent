/**
 * 上行封包與回應的信封（[#3337](https://github.com/DemianLi/nexus-agent/issues/3337) 決定 5）。
 *
 * 形狀照 `@langchain/protocol@0.0.18` 的 `Command`、`CommandResponse`、`ErrorResponse`、`ErrorCode`、`Extensible`、
 * `InputRespondOne`、`RunStartParams`，**只留這條線收得下的那一塊**：`Command` 只剩 `run.start` 與 `input.respond`（協定的其餘
 * 八個 method 這台 server 一律 404，見 `protocol.ts` 的 `UPLINK_METHODS`）。協定的 `any` 換成 `unknown`：線上來的值一律先檢查再讀。
 *
 * 成功回應的 `result` 不在這裡：它由方法決定，見 `uplink-results.ts` 的 {@link UplinkResults}。
 */

import type { RpcMethod } from './protocol.js';
import type { UplinkResults } from './uplink-results.js';

/** 協定允許任何封包多帶欄位（前向相容），具名欄位之外的鍵都是它。 */
export type Extensible = { readonly [key: string]: unknown };

/** 協定的十個錯誤碼。我們自己的命令另外擴充的碼見 `protocol.ts` 的 `WireErrorCode`。 */
export type ErrorCode =
  | 'invalid_argument'
  | 'unknown_command'
  | 'unknown_error'
  | 'no_such_run'
  | 'no_such_subscription'
  | 'no_such_namespace'
  | 'no_such_interrupt'
  | 'no_such_checkpoint'
  | 'permission_denied'
  | 'not_supported';

/** 回應的附帶資訊：這次處理套到日誌的哪個位置為止。 */
export type ResponseMeta = Extensible & {
  readonly applied_through_seq?: number;
};

/** `run.start` 的參數。`assistant_id` 指部署上的某個 graph，`input` 是 graph 的輸入。 */
export interface RunStartParams {
  readonly assistant_id: string;
  readonly input: unknown;
  /** 這一次的 config 覆寫。這台 server 沒實作，見 `protocol.ts` 的 `RPC_PARAMS_NOT_IMPLEMENTED`。 */
  readonly config?: Readonly<Record<string, unknown>>;
  /** 這一次的 metadata。這台 server 沒實作，同上。 */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** 送進 graph 的一個跳轉：節點名，或節點加給它的輸入。這台 server 沒實作。 */
export interface RunSend {
  readonly node: string;
  readonly input?: unknown;
}

export type Goto = string | RunSend | readonly (string | RunSend)[];

/** 回答一個中斷。`update`、`goto`、`config`、`metadata` 這台 server 沒實作。 */
export interface InputRespondOne {
  readonly namespace: readonly string[];
  readonly interrupt_id: string;
  readonly response: unknown;
  readonly update?: Readonly<Record<string, unknown>>;
  readonly goto?: Goto;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** 批次回答裡的一個。 */
export interface InputRespondEntry {
  readonly namespace: readonly string[];
  readonly interrupt_id: string;
  readonly response: unknown;
}

/** 一次回答多個中斷。這台 server 對批次形回 `not_supported`。 */
export interface InputRespondMany {
  readonly responses: readonly InputRespondEntry[];
  readonly update?: Readonly<Record<string, unknown>>;
  readonly goto?: Goto;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type InputRespondParams = InputRespondOne | InputRespondMany;

/** 協定自己的兩支上行命令。我們加的命令各有自己的型別，見 `protocol.ts` 的 `RpcMethod`。 */
export type Command = Extensible & { readonly id: number } & (
    | { readonly method: 'run.start'; readonly params: RunStartParams }
    | { readonly method: 'input.respond'; readonly params: InputRespondParams }
  );

/** 成功回應。`result` 是 {@link UplinkResults} 上那支方法的那一格。 */
export type CommandResponse<M extends RpcMethod = RpcMethod> = Extensible & {
  readonly type: 'success';
  readonly id: number;
  readonly result: UplinkResults[M];
  readonly meta?: ResponseMeta;
};

/** 協定的錯誤回應：這條線收不了。業務層的失敗走成功回應的 `ok: false`。 */
export type ErrorResponse = Extensible & {
  readonly type: 'error';
  readonly id: number | null;
  readonly error: ErrorCode;
  readonly message: string;
  readonly stacktrace?: string;
  readonly meta?: ResponseMeta;
};
