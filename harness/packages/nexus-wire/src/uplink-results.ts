/**
 * 上行命令的結果表（[#3337](https://github.com/DemianLi/nexus-agent/issues/3337)）：28 支命令各一列，「方法 → 成功回應的 `result`」。
 *
 * 參數由 `protocol.ts` 的 `RPC_PARAM_KEYS` 綁住，結果由這張表綁住：handler 送出的每個 `result` 經 `successResponse` 對這張表編譯，
 * client 的 `sendCommand` 回傳這張表上的型別。表漏一支方法、多一支方法，`satisfies` 那一行就編不過。
 *
 * **照現況寫，不收斂**：結果今天有三種寫法並存（`{ ok, value | error }`、裸的 `{ accepted }`／`{ run_id }`、`slash.run` 的 `kind`），
 * 這張表照實宣告，線上位元組不變。要不要收斂成一種在 #3324 定。
 *
 * 業務層的錯誤碼（`ok: false` 分支的 `error.code`）由這張表導出，見 {@link UplinkErrorCode}。傳輸層的碼（`ErrorResponse`
 * 的 `error`）是另一個共用集合，見 `protocol.ts` 的 `WireErrorCode`。
 */

import type {
  FeedbackRecordResult as CoreFeedbackRecordResult,
  MessageFeedbackDeleteResult,
  MessageFeedbackListResult,
  MessageFeedbackPutResult,
} from '@nexus/core/src/feedback.ts';

import type { DeliverableReadBytesResult, DeliverableReadResult } from './deliverables.js';
import type { GoalPauseResult } from './goal.js';
import type { ModelCatalogResult, ModelSelectResult } from './model-selection.js';
import type { PermissionCatalogResult } from './permission-presets.js';
import type {
  FeedbackDeleteResult,
  FeedbackListResult,
  FeedbackPutResult,
  FeedbackRecordResult,
  RpcMethod,
  SkillListResult,
  SlashListResult,
  SlashRunResult,
} from './protocol.js';
import type { SubagentListResult } from './subagent-list.js';
import type {
  ThreadArchiveResult,
  ThreadDeleteResult,
  ThreadForkResult,
  ThreadPinResult,
  ThreadRenameResult,
  ThreadRestoreResult,
  ThreadUnarchiveResult,
  ThreadUnpinResult,
} from './thread-management.js';

/** `run.start` 的結果：排進送出佇列的那一件的 id。帶了收過的 `request_id` 重送時是原本那一件的。 */
export type RunStartResult = { readonly run_id: string };

/** `input.respond` 的結果：接著跑的那一輪的 id。 */
export type InputRespondResult = { readonly run_id: string };

/** `run.cancel` 的結果：只代表受理，不等停穩。 */
export type RunCancelResult = { readonly accepted: true };

/** `queue.update` 的結果：改、刪、改成插話都受理了。 */
export type QueueUpdateResult = { readonly accepted: true };

/** `subagent.send` 的結果：受理，不等那一輪跑完。 */
export type SubagentSendResult = { readonly accepted: true };

/** `subagent.interrupt` 的結果：受理；不認得的編號也是受理（不讓呼叫端靠回應試探編號）。 */
export type SubagentInterruptResult = { readonly accepted: true };

/** 「方法 → 成功回應的 `result`」。 */
export type UplinkResults = {
  readonly 'run.start': RunStartResult;
  readonly 'input.respond': InputRespondResult;
  readonly 'slash.list': SlashListResult;
  readonly 'slash.run': SlashRunResult;
  readonly 'skill.list': SkillListResult;
  readonly 'run.cancel': RunCancelResult;
  readonly 'queue.update': QueueUpdateResult;
  readonly 'subagent.send': SubagentSendResult;
  readonly 'subagent.interrupt': SubagentInterruptResult;
  readonly 'subagent.list': SubagentListResult;
  readonly 'feedback.put': FeedbackPutResult;
  readonly 'feedback.delete': FeedbackDeleteResult;
  readonly 'feedback.list': FeedbackListResult;
  readonly 'feedback.record': FeedbackRecordResult;
  readonly 'goal.pause': GoalPauseResult;
  readonly 'deliverable.read': DeliverableReadResult;
  readonly 'deliverable.readBytes': DeliverableReadBytesResult;
  readonly 'model.catalog': ModelCatalogResult;
  readonly 'model.select': ModelSelectResult;
  readonly 'permission.catalog': PermissionCatalogResult;
  readonly 'thread.pin': ThreadPinResult;
  readonly 'thread.unpin': ThreadUnpinResult;
  readonly 'thread.archive': ThreadArchiveResult;
  readonly 'thread.unarchive': ThreadUnarchiveResult;
  readonly 'thread.rename': ThreadRenameResult;
  readonly 'thread.fork': ThreadForkResult;
  readonly 'thread.delete': ThreadDeleteResult;
  readonly 'thread.restore': ThreadRestoreResult;
};

/** 表上每支方法都是 `RpcMethod`、每支 `RpcMethod` 都在表上：兩邊差一支，這一行就編不過並指出是哪一支。 */
type TableCoversMethods = {
  readonly [M in RpcMethod | keyof UplinkResults]: M extends RpcMethod
    ? M extends keyof UplinkResults
      ? true
      : M
    : M;
};
const _tableCoversMethods: { readonly [M in RpcMethod | keyof UplinkResults]: true } =
  {} as TableCoversMethods;
void _tableCoversMethods;

/** 回 `{ ok, … }` 的那些方法。 */
export type OkResultMethod = {
  [M in RpcMethod]: UplinkResults[M] extends { readonly ok: boolean } ? M : never;
}[RpcMethod];

/** 一個結果的業務層錯誤碼：`ok: false` 分支的 `error.code`；沒有失敗分支的是 `never`。 */
type ErrorCodeOf<R> = R extends { readonly ok: false; readonly error: infer E }
  ? E extends { readonly code: infer C extends string }
    ? C
    : never
  : never;

/**
 * 業務層的錯誤碼。給一支或幾支方法就只有那幾支的碼；省略是全部的碼，一個封閉的 union。
 *
 * 名字今天有三種寫法（底線、連字號、`deliverable/` 前綴），照現況不改，統一在 #3324。
 */
export type UplinkErrorCode<M extends RpcMethod = RpcMethod> = {
  [K in M]: ErrorCodeOf<UplinkResults[K]>;
}[M];

/**
 * feedback 留 wire 那套當契約（決定 6）：core 的結果一定放得進 wire 的那一格。core 多一種失敗、或成功值多一個 wire 沒有的
 * 形狀，這幾行就編不過。
 */
type FeedbackCoreFits = [
  MessageFeedbackPutResult extends FeedbackPutResult ? true : 'feedback.put',
  MessageFeedbackDeleteResult extends FeedbackDeleteResult ? true : 'feedback.delete',
  MessageFeedbackListResult extends FeedbackListResult ? true : 'feedback.list',
  CoreFeedbackRecordResult extends FeedbackRecordResult ? true : 'feedback.record',
];
const _feedbackCoreFits: readonly [true, true, true, true] = [] as unknown as FeedbackCoreFits;
void _feedbackCoreFits;
