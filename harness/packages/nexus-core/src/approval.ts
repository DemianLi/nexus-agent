/**
 * 核准：一條 pre-execute waterfall，加上把決定送到人面前的那一格。
 *
 * **形狀照 dsh 的 `tools/pre-execute`**（`references/deepseek-harness/packages/core/tools/src/index.ts:152`）：
 * listener 拿到**活的那一次呼叫**（工具名、已解析的參數、call id），回
 * {@link PreToolDecision}；`next()` 委派給下一位，鏈底是 allow。
 *
 * **這取代了原本的 `interrupts.require(toolName, ...)`。** 舊機制是「宣告一份工具名
 * 清單、執行時由基座查表」，所以永遠有一份名單要跟真實工具集合對齊——名字打錯的閘門
 * 會靜靜地什麼都不擋（`hitl.js` 查不到就 auto-approve），而我們只能在 fold 加一條後置
 * 檢查去追它。**工具名現在是執行當下就在手上的，那個 bug class 不存在了**，順帶
 * `when` 述詞不再是一個額外的擴充點：listener 本來就看得到參數。決議見
 * [#111](https://github.com/DemianLi/nexus-agent/issues/111)。
 *
 * **偏離標註**：dsh 的 waterfall 由 Cordis 的事件系統承載，listener 掛在 `ctx` 上、
 * 生命週期綁 `ctx.effect`；我們沒有 Cordis，所以退到「registry 收一份 listener 陣列、
 * fold 時折成一個 `wrapToolCall` middleware」。決策詞彙與 `next()` 的語義照抄。
 */

import { randomUUID } from 'node:crypto';
import { ToolMessage } from '@langchain/core/messages';
import { interrupt, isGraphBubbleUp } from '@langchain/langgraph';
import {
  APPROVAL_POLICY_SERVICE,
  DEFAULT_APPROVAL_POLICY,
  type ApprovalPolicySource,
} from './approval-policy.js';
import type { ToolGateExecution } from '@nexus/tools';
import type { AgentMiddleware } from './base-types.js';
import type { ToolEventSessions } from './containment.js';
import type { NamedEntry } from './entries.js';
import { rawArgumentsOf } from './invalid-tool-args.js';
import { ownerRequestOf } from './tool-call-owner.js';
import { humanInputOf, humanInputUnavailable } from './human-input.js';
import { formatOrigin, type NexusPlugin } from './plugin.js';
import type { ApprovalOutcome } from './session-log.js';
import { isBackgroundAddress } from './session-address.js';
import { createToolCallStepMiddleware } from './tool-call-step.js';
import type { ToolCallResult, ToolCallSite, ToolCallStep } from './tool-call-step.js';
import {
  APPROVAL_INVALID_REPLY,
  APPROVAL_NO_CHANNEL,
  APPROVAL_POLICY_NEVER,
  APPROVAL_REJECTED_BY_USER,
  approvalDenied,
  TOOL_DENIED_BY_LISTENER,
  toolRefusal,
  type ToolErrorInfo,
} from './tool-events.js';

/** 核准閘門 middleware 的名字。錯誤訊息與排序斷言用得到。 */
export const APPROVAL_GATE_MIDDLEWARE_NAME = 'nexusApprovalGate';

/** 一次待決的工具呼叫。 */
export type ToolExecution = ToolGateExecution;

/**
 * 一次 pre-execute 決定。
 *
 * **三格封閉，照 dsh**（`packages/core/tools/src/index.ts:589`）。沒有 edit／rewrite
 * 那一格，dsh 的型別自己寫了理由：參數已經被記錄也被呈現過了。我們這側還多一層
 * 證據——基座的 `processDecision` 拿到 `{ type: 'edit' }` 而 `allowedDecisions` 裡沒有
 * 它時當場拋（`hitl.js:407`），所以那不是一個靜默降級。
 */
export type PreToolDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string }
  | { readonly kind: 'ask'; readonly reason?: string };

/**
 * 一位 pre-execute listener。
 *
 * @param exec - 活的那一次呼叫。
 * @param next - 委派給下一位；鏈底回 `{ kind: 'allow' }`。**不呼叫就是把後面的人整個
 *   短路掉**，那是刻意可以做的事（照 dsh 的 waterfall 語義）。
 */
export type PreToolListener = (
  exec: ToolExecution,
  next: () => Promise<PreToolDecision>,
) => Promise<PreToolDecision> | PreToolDecision;

/**
 * 這一次組裝有沒有人可以按核准，以及為什麼沒有。
 *
 * **三格分開不是形式**——[#111](https://github.com/DemianLi/nexus-agent/issues/111) 的
 * (b) 拍板「兩個都要」，而 dsh 的兩個來源答的是不同的問題：`ApprovalPolicy: 'never'`
 * 問的是**政策**（管道在，答案恆定是不），`ctx.get('approval') === undefined` 問的是
 * **能力**（根本沒有管道）。**dsh 的三個非授權結果各自帶不同的 deny 理由**，`serviceAsk`
 * 的 JSDoc 明說那是為了讓模型分得出 “a human "no"” 與 “an absent approval channel”，
 * 逐字是 “the three non-grants deny with distinct reasons”
 * （`references/deepseek-harness/packages/core/tools/src/index.ts`，SHA
 * `d347e703908d0406b7a7ef80e3a0e594d86b2215`；**引句比行號耐得住**——dsh 那邊搬了程式碼，
 * grep 那句話還找得到）。
 *
 * **三是結果詞彙，不是數字串。** 三 ＝ `ApprovalOutcome` 四值裡的非授權那三個。
 * `serviceAsk` 今天實際會回**五**條不同的 deny 字串，多出來的兩條是 pre-dispatch 的降級
 * （沒有 service、沒有 agent），落在 `ApprovalOutcome` 之外、也就落在那句引文的射程之外。
 * 數字串數到五、引文說三，兩個讀法都成立——**別再把它改回一個兩邊都不是的數**
 * （原本寫的「四」就是這麼來的，見
 * [#223](https://github.com/DemianLi/nexus-agent/issues/223)）。
 *
 * **數量對上不等於成員對得上。** dsh 的三個是 `rejected`／`cancelled`／`unavailable`，
 * 我們的三格是 `human`／`policy-never`／`no-channel`，`cancelled` 在我們這側沒有對應物。
 * 抄過來的是「分得開才有價值」這條紀律，不是一張對照表。收斂成同一句就等於把這一格的
 * 價值丟掉。
 */
/**
 * 中斷酬載上的判別式：**這一顆是核准請求**。
 *
 * 線上每一顆中斷都出自這個檔案的那一行 `interrupt()`（`interruptOn` 在生產程式碼裡已無
 * 活的用法），所以加得了這個欄位。
 *
 * **缺席即核准**，那是給既有測試的向後相容（`@nexus/wire` 的 `reduceInputRequested`
 * 那側寫著理由）；但**認不得的值不是核准**，那一支要明著壞掉。
 */
export const APPROVAL_INTERRUPT_KIND = 'approval';

/**
 * 中斷酬載上的判別式：**這一顆是問人一組問題**。
 *
 * 生產者有三個，見 {@link QuestionInterruptItem}。常數放在 core 是因為判別式的兩端（發的人與折的人）
 * 分屬不同 package，字串各寫一次就會有一天對不上。
 */
export const QUESTION_INTERRUPT_KIND = 'question';

/**
 * 提問中斷的**生產者有三個**：`@nexus/plugin-ask-user`（模型自己問）、`@nexus/plugin-plan-mode`
 * 的 `exit_plan_mode`（計劃審核，[#652](https://github.com/DemianLi/nexus-agent/issues/652)），
 * 以及 MCP server 的反問（elicitation）：`@nexus/plugin-mcp` 把工具呼叫停在自己的 `interrupt()` 上，
 * 宿主（`harness/apps/harness/src/mcp-elicitation.ts`）把那顆酬載翻成這個形狀再廣播。
 * 所以一題的形狀、回覆的形狀、判「有沒有人可以回答」的服務名都放在這裡，各邊讀同一份。
 */
export interface QuestionInterruptItem {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  /** 跟著這一題一起畫、但不進選項標籤的補充內容。計劃審核把計劃全文放在這裡。 */
  readonly detail?: string;
  readonly options?: readonly { readonly label: string; readonly description?: string }[];
  readonly multiSelect?: boolean;
  /** 純呈現用：認得的 UI 照它畫，不認得的照一般提問畫。答法兩邊一樣。 */
  readonly intent?: PlanReviewIntent;
}

/**
 * 這一題**就是**一次計劃審核。照 dsh 的 `AskUserQuestionIntent`。
 *
 * `approve` 是同意那個選項的**標籤**，其餘選項都是不同意——用名字不用位置，所以沒有 UI
 * 需要從選項順序猜哪個是同意。
 */
export interface PlanReviewIntent {
  readonly kind: 'plan-review';
  readonly approve: string;
  /** 參數裡裝著這份計劃的那顆工具呼叫，日誌 `tool/call` 的 `callId`。 */
  readonly callId?: string;
}

/** 提問中斷的酬載。 */
export interface QuestionInterruptPayload {
  readonly kind: typeof QUESTION_INTERRUPT_KIND;
  readonly questions: readonly QuestionInterruptItem[];
}

/** 一題的答案。空的 `selected` 且沒有 `custom` ＝ 那一題被跳過。 */
export interface QuestionAnswerItem {
  readonly id: string;
  readonly selected: readonly string[];
  readonly custom?: string;
}

/** 人回來的東西。`cancelled` 那一格是「放棄整組」，不是一份答案。 */
export interface QuestionReply {
  readonly answers?: readonly QuestionAnswerItem[];
  readonly cancelled?: boolean;
}

/**
 * 「這次組裝有沒有人可以回答」這個服務的名字，型別見 `NexusServices.channel`。
 *
 * 由**組裝點**提供（`harness/apps/harness` 的 `createHostServicesPlugin`）：產品路徑一律呼叫
 * {@link deriveApprovalChannel} 明著算一次再提供出來，理由是消費者（核准閘門、`ask_user_question`、
 * `exit_plan_mode`）必須讀到同一個值。以前住在 `@nexus/plugin-ask-user`，第二個提問的生產者
 * 出現之後搬來這裡——它與 {@link ApprovalChannel} 是同一個擁有者。
 */
export const CHANNEL_SERVICE = 'channel';

/**
 * 「這條 thread 有沒有人可以回答」：{@link CHANNEL_SERVICE} 的逐條 thread 版
 * （[#1418](https://github.com/DemianLi/nexus-agent/issues/1418)）。
 *
 * **為什麼要有它。** 今天每條 thread 各組裝一次，組裝點在那一次算出一個 {@link ApprovalChannel} 交給 `channel`，
 * 消費者在 `apply` 當下抓住那個值。插件只套一次之後，一份 registry 要服務好幾條 thread，各自的答題者不同
 * （這條有人在、那條是 `policy-never`），`apply` 當下抓的那個值就只對一條。所以改成**呼叫當下依這次呼叫的 thread 取**
 * （dsh：身分隨呼叫明確傳進來，`exec.agent`）：消費者拿 {@link callThreadId} 問這支函式。
 *
 * **可選，缺席就退回 {@link CHANNEL_SERVICE}**：產品路徑今天一條 thread 一份組裝，只提供 `channel`，行為與以前相同。
 * 回 `undefined` 也退回 `channel`（這支函式不認得那條 thread）。
 *
 * **宿主的義務：同一份組裝服務多條 thread 時，`channel` 是每一條 thread 都會拿到的預設。** 所以 `channel` 只能放
 * 每條 thread 都適用的值；逐條不同的答題者一律交給這支函式，並且不提供 `channel`（或只放每條都適用的那個）。
 * 這是照 dsh：它的答題者用 `scopeTarget(agent, agent)` 分發，對**沒有標籤的監聽者一律放行**、只有帶標籤的才看是不是
 * 這個 agent 或它的上層（`packages/core/scope/src/index.ts:170-185`）——行程級、不分 scope 的答題者服務每一個 agent。
 * 我們的 `channel` 對應那個沒有標籤的監聽者，往下退回它就是那個語意。
 *
 * @param threadId - 這次呼叫的 `thread_id`；認不出來（不在圖裡）是 `undefined`。
 */
export type ChannelForThread = (threadId: string | undefined) => ApprovalChannel | undefined;

/** {@link ChannelForThread} 這個服務的名字。型別見 `NexusServices.channelForThread`。 */
export const CHANNEL_FOR_THREAD_SERVICE = 'channelForThread';

export type ApprovalChannel =
  /** 有人在，`ask` 真的會停下來問。 */
  | { readonly kind: 'human' }
  /**
   * 政策：這一層沒有人在，每次 ask 確定性地拒絕。`reason` 缺席是這個 session 關掉了核准（`approvals.enabled === false`，CLI／評測）；
   * `background-subagent` 是背景子代理（#324／#737）：主對話沒有在等它，沒有人可以問（[#2649](https://github.com/DemianLi/nexus-agent/issues/2649)）。
   * 兩者只差給模型的話。
   */
  | { readonly kind: 'policy-never'; readonly reason?: 'background-subagent' }
  /** 能力：這次組裝等不到答覆（langgraph 沒有 checkpointer 時中斷接不回來），所以連問都不能問；或這一層沒人可問（native 的 `NO_HUMAN_INPUT`）。 */
  | { readonly kind: 'no-channel' };

/**
 * 從組裝的兩格算出這次的核准管道。
 *
 * **抽出來是因為它有第二個消費者了**：`@nexus/plugin-ask-user` 的 `ask_user_question`
 * 用同一個判準決定要不要 fail-closed（[#231](https://github.com/DemianLi/nexus-agent/issues/231)
 * 第 7 項）。兩邊各算一次遲早會分岔，而分岔的樣子是「核准擋得下來、問答還在那裡掛著」
 * ——沒有任何測試會紅。
 *
 * **`enabled === false` 為什麼也管到問答**：那個旗標的意思不是「這個 session 不做核准」，
 * 是**「這個 session 沒有人在」**（見 `ApprovalPolicy.enabled` 的 JSDoc，例子是批次跑的
 * CLI）。沒有人在的時候問人，是掛著等一個不會來的答案。**這一格與 dsh 不同**：dsh 的
 * 核准與問答是兩條各自獨立的通道，各有各的政策；我們只有一個旗標，而它問的是人在不在。
 *
 * **`awaitsAnswer` 是組裝點的事實**：langgraph 要有 checkpointer 才接得回中斷；native 在行程內 await，入口背後有沒有人
 * 仍是入口的事。fold 沒收到時照有沒有 checkpointer 算（`FoldOptions.awaitsAnswer`）。
 *
 * @param assembly - `approvals.enabled` 與「這次組裝等不等得到答覆」。
 * @returns 這次組裝的核准管道。
 */
export function deriveApprovalChannel(assembly: {
  readonly approvalsEnabled?: boolean;
  readonly awaitsAnswer: boolean;
}): ApprovalChannel {
  if (assembly.approvalsEnabled === false) return { kind: 'policy-never' };
  if (!assembly.awaitsAnswer) return { kind: 'no-channel' };
  return { kind: 'human' };
}

/**
 * 跑完整條 waterfall。
 *
 * listener 自己拋的錯要指得出是誰——但**中斷與 `Command` 這類控制流是用拋例外走的**，
 * 包起來會把功能吃掉，所以照 `containment.ts` 的同一個判準先讓它們穿出去。
 */
export async function runApprovalGate(
  listeners: readonly NamedEntry<PreToolListener>[],
  exec: ToolExecution,
): Promise<PreToolDecision> {
  const step = async (index: number): Promise<PreToolDecision> => {
    const entry = listeners[index];
    if (entry === undefined) return { kind: 'allow' };
    try {
      return await entry.value(exec, () => step(index + 1));
    } catch (error) {
      if (isGraphBubbleUp(error)) throw error;
      throw new Error(
        `${formatOrigin(entry.origin)} 的核准閘門在判斷 "${exec.name}" 時拋錯：` +
          `${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  };
  return step(0);
}

/** 問人之前那幾格判出來的結果：只有決定與拒絕碼，不含給模型看的文字。 */
export type ApprovalSettlement =
  | { readonly kind: 'run' }
  | { readonly kind: 'ask'; readonly because: string }
  | { readonly kind: 'deny'; readonly reason: string }
  | {
      readonly kind: 'refuse';
      readonly because: string;
      readonly cause: 'channel-never' | 'no-channel' | 'policy-never';
      readonly code: typeof APPROVAL_POLICY_NEVER | typeof APPROVAL_NO_CHANNEL;
      readonly audit: 'rejected' | 'unavailable';
    };

/**
 * 閘門的答案、管道與政策合起來怎麼收。
 *
 * @param decision - 閘門鏈的答案。
 * @param around - 管道與政策。`humanUnavailable` 與 `policy` 只在輪到它們時才讀。
 */
export function settleApproval(
  decision: PreToolDecision,
  around: {
    readonly exec: Pick<ToolExecution, 'name'>;
    readonly channel: ApprovalChannel;
    readonly humanUnavailable: () => boolean;
    readonly policy: ApprovalPolicySource;
  },
): ApprovalSettlement {
  if (decision.kind === 'allow') return { kind: 'run' };
  if (decision.kind === 'deny') return { kind: 'deny', reason: decision.reason };
  const { exec } = around;
  const because = decision.reason ?? `"${exec.name}" 需要人工核准`;
  const refuse = (
    cause: 'channel-never' | 'no-channel' | 'policy-never',
    code: typeof APPROVAL_POLICY_NEVER | typeof APPROVAL_NO_CHANNEL,
    audit: 'rejected' | 'unavailable',
  ): ApprovalSettlement => ({ kind: 'refuse', because, cause, code, audit });
  if (around.channel.kind === 'policy-never') {
    return refuse('channel-never', APPROVAL_POLICY_NEVER, 'rejected');
  }
  // native 在讀不到等人服務的呼叫上放「這裡沒人可問」（`human-input.ts`）：組裝的管道是 human，這一顆照樣是沒有管道那一格。
  if (around.channel.kind === 'no-channel' || around.humanUnavailable()) {
    return refuse('no-channel', APPROVAL_NO_CHANNEL, 'unavailable');
  }
  // **政策在管道之後判**：入口沒有人在（上面兩格）是更根本的原因，說的話也不同。政策每次判都現讀：`/permission` 切換之後，
  // 下一次呼叫與還在等答覆的這一顆都照新的一格。
  if (around.policy() === 'never') {
    return refuse('policy-never', APPROVAL_POLICY_NEVER, 'rejected');
  }
  return { kind: 'ask', because };
}

/** 問人之前判一次：這次呼叫照閘門鏈、管道與政策怎麼收。判不出來就拋。 */
export type ApprovalJudge = (
  exec: ToolExecution,
  around: Pick<Parameters<typeof settleApproval>[1], 'channel' | 'humanUnavailable' | 'policy'> & {
    /** 人核准之後的補判：這次判成要問也不會再問人。 */
    readonly recheck?: true;
  },
) => Promise<ApprovalSettlement>;

/**
 * 組裝點換掉「判」這一步用的接縫（組合模式交給組合行程判）。
 *
 * @param listeners - 這顆閘門的整條鏈。
 * @param ownerOf - 工具名查得到的登記插件名。
 */
export type ApprovalJudgeFactory = (
  listeners: readonly NamedEntry<PreToolListener>[],
  ownerOf: (name: string) => string | undefined,
) => ApprovalJudge;

/** 在這個行程裡跑整條鏈再收。 */
export function localApprovalJudge(
  listeners: readonly NamedEntry<PreToolListener>[],
): ApprovalJudge {
  return async (exec, around) =>
    settleApproval(await runApprovalGate(listeners, exec), { exec, ...around });
}

function refusalText(
  settled: Extract<ApprovalSettlement, { kind: 'refuse' }>,
  channel: ApprovalChannel,
  afterApproval: boolean,
): string {
  const { because, cause } = settled;
  if (cause === 'channel-never') {
    return channel.kind === 'policy-never' && channel.reason === 'background-subagent'
      ? `${because}，但背景子代理沒有人可以問（主對話沒有在等它），所以沒有執行。` +
          `這不是有人拒絕了它——是沒有人被問到。需要的話，在最終結果裡說明，讓委派你的 agent 處理。`
      : `${because}，但這個 session 關掉了人工核准，所以沒有執行。` +
          `這不是有人拒絕了它——是沒有人被問到。`;
  }
  if (cause === 'no-channel') {
    return (
      `${because}，但這次組裝沒有 checkpointer，核准之後接不回來，所以沒有執行。` +
      `這不是有人拒絕了它——是沒有可用的核准管道。`
    );
  }
  return !afterApproval
    ? `${because}，但這個 session 的核准政策是不問（never），所以沒有執行。` +
        `這不是有人拒絕了它——是沒有人被問到。`
    : `${because}，人答了之後，這個 session 的核准政策已切到不問（never），所以沒有執行。`;
}

/**
 * 一則說得出原因的拒絕，政策擋的與人按拒絕的都走這裡。dsh 兩種都是 `Error: <原因>`
 * （`packages/core/tools/src/index.ts:1479-1487`）。**`status` 不是模型分辨它的依據**：Chat
 * Completions 的轉換器不送它（見 `tool-events.ts` 的 `toolRefusal`），模型靠的是前綴與原因。
 */
function denial(exec: ToolExecution, reason: string, error: ToolErrorInfo): ToolMessage {
  return toolRefusal(reason, { callId: exec.callId ?? '', name: exec.name, error });
}

/** listener 直接 deny 的 `ToolErrorInfo.name`（核准的三個見 {@link approvalDenied}）。 */
const PRE_EXECUTE_DENIED = 'PreExecuteDenied';

/**
 * 不必問人就確定結果的那幾條路（政策關掉、沒有管道）在圖內一次寫一對 `approval/asked`＋`approval/decided`，照 dsh
 * （`ApprovalService.request` 對 `never` 政策也先寫 asked 再回 `rejected`）。找不到這次呼叫屬於哪份日誌（只給閘門、沒給
 * `sessions` 的測試組裝）就整對不記。
 *
 * **寫不進去就往外拋**（[#1702](https://github.com/DemianLi/nexus-agent/issues/1702)），照 dsh：`user-approval` 的兩顆
 * 都直接 `append`、不接（`packages/interaction/user-approval/src/index.ts:225`、`:232`），拋出去由工具執行那層轉成這次呼叫的
 * 錯誤結果（`packages/core/tools/src/index.ts:1544-1545` → `toolErrorResult`）。我們的對應物是排在第 0 格、包住這顆閘門的
 * 圍堵（`containment.ts` 的 `createContainmentMiddleware`）：它接住這裡拋的錯、翻成錯誤 ToolMessage 並記 `tool/result`。
 * 工具本體一樣沒跑，模型看到的從「被拒」變成「審計寫不進去」的工具錯誤。
 *
 * **人那條路不在這裡寫**：`langgraph` 下閘門在圖內、`interrupt()` 之後會從頭重跑，在它前面寫會寫成兩筆；asked 由 pump 在記
 * `interrupt/raised` 的同一刻寫、decided 在收到回覆那一刻寫（`harness/apps/harness/src/thread-pump.ts`）。例外：等人期間政策切到 `never` 時，
 * 這裡照樣寫一對 `rejected`，pump 那一對照答覆記。native（讀得到等人服務）只在人核准之後這樣寫；`langgraph` 接回時整段重跑，不論人
 * 答什麼都會寫。
 */
function auditDecision(
  sessions: ToolEventSessions | undefined,
  call: Pick<ToolCallSite, 'configurable'>,
  exec: ToolExecution,
  reason: string,
  outcome: ApprovalOutcome,
): void {
  if (sessions === undefined) return;
  const found = sessions.forCall({ configurable: call.configurable });
  if (found.kind !== 'ok') return;
  const id = randomUUID();
  found.log.append(
    'approval/asked',
    {
      id,
      toolName: exec.name,
      ...(exec.callId === undefined || exec.callId === '' ? {} : { callId: exec.callId }),
      reason,
    },
    { ignorable: true },
  );
  found.log.append('approval/decided', { id, outcome }, { ignorable: true });
}

/**
 * 把 waterfall 折成一個 `wrapToolCall` middleware。
 *
 * **中斷的酬載刻意長得跟基座一模一樣**：`interrupt({ actionRequests, reviewConfigs })`
 * 送出、`{ decisions: [{ type }] }` 收回（`hitl.js:325-346`、`:469`）。換掉的是「誰產生
 * 它」，不是線上的形狀——`harness/packages/nexus-wire` 與 web 那一側因此一行都不用動。
 *
 * **順帶關掉基座的批次語義。** 基座是在 `afterModel` 整批停下來問，一批裡有人被拒，
 * 被核准的那些會靜靜地不執行、而且從 `tool_calls` 裡被抹掉（`hitl.js:483-496`）。
 * 這裡是逐次呼叫各自判斷，所以 `actionRequests` 恆長度 1，那個抹除不存在。
 * **代價是同一批裡排在前面的工具在人被問到時已經跑完了**——基座是問之前一個都沒跑。
 * 兩種都不是全有全無，差別在副作用落在問之前還是問之後。實測見 #111 的 spike 留言。
 *
 * **核准的問與答在日誌上各有一顆事件**（[#1029](https://github.com/DemianLi/nexus-agent/issues/1029)，翻了
 * [#220](https://github.com/DemianLi/nexus-agent/issues/220) 的「認帳不做」：側欄是第一個消費者）。照 dsh 每次
 * request 一對 `approval/asked`＋`approval/decided`（`references/deepseek-harness/packages/interaction/user-approval/src/types.ts:44-58`，
 * `5badb15`，log-only 審計）：
 *
 * - **人那條路由 pump 寫**（`harness/apps/harness/src/thread-pump.ts`）：asked 在它記 `interrupt/raised` 的同一刻（`id` 就是
 *   中斷的 id），decided 在收到回覆（核准／拒絕；看不懂的回覆記 `unavailable`）或收回（`cancelled`）那一刻。**不在這裡寫**：`langgraph` 下閘門在圖內，
 *   `interrupt()` 回來之後整顆 middleware 從頭重跑，在 `interrupt()` 前寫會是兩筆。中斷酬載多帶 `callId`，
 *   asked 才配得上 `tool/call`。
 * - **不必問人就確定的由這裡寫**（{@link auditDecision}）：政策關掉 → `rejected`，沒有管道 → `unavailable`，
 *   背景子代理的閘門管道固定 `policy-never`（#324）走前者、native 前景子代理那一層走後者，寫進子代理自己的日誌。native 人核准之後
 *   補判、政策已切到 `never` 時也由這裡寫一對 `rejected`，人其實問過了，pump 那一對照答覆記；人拒絕或答覆看不懂時不補判，這裡不寫。
 *   `langgraph` 接回時整段重跑，政策是 `never` 就寫，不看人答什麼。
 * - **listener 直接回 `deny` 不寫**：沒有問任何人，dsh 也不寫（只有 `ask` 才進核准服務）。
 *
 * **拒絕的 `tool/result` 帶碼**（`APPROVAL_REJECTED_BY_USER`／`APPROVAL_POLICY_NEVER`／`APPROVAL_NO_CHANNEL`／
 * `APPROVAL_INVALID_REPLY`／`TOOL_DENIED_BY_LISTENER`，見 `tool-events.ts`），讓「被人拒」與「工具自己失敗」在日誌上分得開。**這是 dsh 沒有的**
 * （它的核准拒絕不帶 `info`）。依據是 #1018 Q2 的「拒絕帶原因碼」決定，載體是 dsh `deny.info` 那一格，
 * 登記見 `tool-events.ts` 的碼定義。
 *
 * 閱讀面在 `harness/apps/harness/src/interception-index.test.ts` 第 4 列。
 *
 * **參數解不開的那顆照樣先問人**（dsh 核准在驗參數之前），拒絕在內側那顆
 * （`invalid-tool-args.ts`）。listener 拿到的是歷史裡的 `{}`；**只有中斷酬載的 `args` 換成
 * 模型吐的原字串**——人要看的是模型想做什麼，不是改寫後的空物件。這是登記過的偏離：dsh 的核准
 * 請求只帶 `callId`，連到已顯示的工具卡。
 *
 * @param listeners - 依註冊順序的 listener。
 * @param channel - 這次組裝有沒有人可以按核准。
 * @param sessions - 記審計事件用的通道（`registry.sessions`）；不給就只回拒絕、不寫 `approval/*`。
 * @param policy - 核准政策的來源（[#437](https://github.com/DemianLi/nexus-agent/issues/437)），**每次要問人之前讀一次；讀得到等人服務時，人核准之後、listener 仍回 ask 就再讀一次**。
 *   `never` 時確定性回絕、不發中斷；省略即 `ask`（手搭的測試組裝）。只在管道是 `human` 時才讀：管道非人
 *   （入口沒有人在、沒有 checkpointer，或這顆呼叫上是 `NO_HUMAN_INPUT`）時那兩格自己的拒絕在前，理由說的是「沒有人被問到」的真正原因。
 * @returns 可以交給 `registry.middleware.use()` 或塞進 subagent 的 middleware。
 */
export function createApprovalGateMiddleware(
  listeners: readonly NamedEntry<PreToolListener>[],
  channel: ApprovalChannel,
  sessions?: ToolEventSessions,
  policy: ApprovalPolicySource = () => DEFAULT_APPROVAL_POLICY,
  judge?: ApprovalJudge,
): AgentMiddleware {
  return createToolCallStepMiddleware(
    APPROVAL_GATE_MIDDLEWARE_NAME,
    approvalGateToolStep(listeners, channel, sessions, policy, judge),
  );
}

/**
 * 核准閘門的一步：跑 listener，要人核准就問，放行才往內交。參數與行為見 {@link createApprovalGateMiddleware}。
 * 要問人時讀得到等人服務就 await 它；讀不到經 `interrupt()` **拋例外**往外傳，呼叫方不能把這一步包在 try/catch 裡；
 * 呼叫上是 `NO_HUMAN_INPUT` 時不問、走沒有管道那一格。讀得到等人服務時，**只在人核准之後**把問人之前的幾格（listener、管道、政策）
 * 照同一個順序再判一次：listener 回 allow 就直接往內交、不讀政策；改判 deny 或政策切到 `never`，就回那一格的拒絕，否則往內交（管道
 * 那兩格答覆前後不會變）。人拒絕或答覆看不懂時本來就不跑，不補判，回的是人拒絕或看不懂那一格的碼。`langgraph` 接回時本體整段重跑，
 * 不論人答什麼都照問人之前的順序再判：listener 回 allow 會直接往內交、蓋過人的拒絕（#2613）；listener 改判 deny 或政策切到 `never`
 * 回的是那一格的碼，不是人拒絕的碼。兩個 loop 在人拒絕或答覆看不懂時結局不同。
 *
 * @param listeners - 依註冊順序的 listener。
 * @param channel - 這次組裝有沒有人可以按核准。
 * @param sessions - 記審計事件用的通道。
 * @param policy - 核准政策的來源。
 * @param judge - 問人之前由誰判；省略是 {@link localApprovalJudge}。它拋的錯照閘門自己拋的處理。
 * @returns 這一步。
 */
export function approvalGateToolStep(
  listeners: readonly NamedEntry<PreToolListener>[],
  channel: ApprovalChannel,
  sessions?: ToolEventSessions,
  policy: ApprovalPolicySource = () => DEFAULT_APPROVAL_POLICY,
  judge: ApprovalJudge = localApprovalJudge(listeners),
): ToolCallStep {
  return async (call, next) => {
    const exec: ToolExecution = {
      name: call.name,
      args: (call.args ?? {}) as Record<string, unknown>,
      callId: call.callId,
    };
    // 問人之前的幾格。人看卡片的那段時間裡 listener 的判斷或政策（`/permission`）可能已經換了，答覆之後要照同一個順序再判一次：
    // `langgraph` 接回時本體整段重跑、自然再判（那邊 listener 回 allow 會直接放行，#2613）；讀得到等人服務（native）時由人核准之後
    // 那一次補上（`afterApproval`）。
    const beforeAsking = async (
      afterApproval = false,
    ): Promise<{ readonly done: ToolCallResult } | { readonly ask: string }> => {
      const settled = await judge(exec, {
        channel,
        humanUnavailable: () => humanInputUnavailable({ configurable: call.configurable }),
        policy,
        ...(afterApproval && { recheck: true as const }),
      });
      if (settled.kind === 'run') return { done: await next() };
      if (settled.kind === 'ask') return { ask: settled.because };
      if (settled.kind === 'deny') {
        return {
          done: denial(exec, settled.reason, {
            name: PRE_EXECUTE_DENIED,
            code: TOOL_DENIED_BY_LISTENER,
          }),
        };
      }
      auditDecision(sessions, call, exec, settled.because, settled.audit);
      return {
        done: denial(
          exec,
          refusalText(settled, channel, afterApproval),
          approvalDenied(settled.code),
        ),
      };
    };
    const before = await beforeAsking();
    if ('done' in before) return before.done;
    const because = before.ask;

    // 讀得到等人服務（native）就 await 它；讀不到用 `interrupt()`，它用拋例外傳播，**不能包在 try/catch 裡**
    // （`@langchain/langgraph@1.4.19`，`dist/pregel/runnable_types.d.ts:56-58`）。
    const raw = rawArgumentsOf(ownerRequestOf(call), sessions);
    const human = humanInputOf({ configurable: call.configurable });
    const ask = (value: unknown): Promise<unknown> =>
      human === undefined ? Promise.resolve(interrupt(value)) : human.ask(value);
    const answer = (await ask({
      kind: APPROVAL_INTERRUPT_KIND,
      actionRequests: [
        {
          name: exec.name,
          args: raw ?? exec.args,
          description: because,
          // pump 記 `approval/asked` 要配得上 `tool/call`（#1029）；選填，基座那一側不讀它。
          ...(exec.callId === undefined || exec.callId === '' ? {} : { callId: exec.callId }),
        },
      ],
      reviewConfigs: [{ actionName: exec.name, allowedDecisions: ['approve', 'reject'] }],
    })) as { decisions?: { type?: string; message?: string }[] } | undefined;

    const verdict = answer?.decisions?.[0];
    if (verdict?.type === 'approve') {
      // 補判只攔本來會放行的答覆：人拒絕或答覆看不懂本來就不跑。`beforeAsking` 在 listener 回 allow 時會直接執行本體，所以只能在
      // 這一支呼叫。讀不到等人服務（langgraph）時，接回已經整段重跑過一次，不補判。
      if (human === undefined) return next();
      const again = await beforeAsking(true);
      return 'done' in again ? again.done : next();
    }
    if (verdict?.type === 'reject') {
      return denial(
        exec,
        verdict.message ?? `有人看過並拒絕了 "${exec.name}"。`,
        approvalDenied(APPROVAL_REJECTED_BY_USER),
      );
    }
    // 看不懂的回覆收成拒絕（fail closed）；pump 把這一對稽核的結局記成 `unavailable`（#2027）。
    return denial(
      exec,
      `${because}，但收到的核准回覆看不懂（${JSON.stringify(answer)}；只收 approve 或 reject），所以沒有執行。` +
        `這不是有人拒絕了它——是沒有拿到有效的決定。`,
      approvalDenied(APPROVAL_INVALID_REPLY),
    );
  };
}

/**
 * 這個條目的 plugin 名。
 *
 * **它跟另外五顆 core 條目的鍵不同型**：那幾顆的名字是拿去問
 * {@link ./registry.ts | DisabledEntryView} 的（「這一顆被關掉了嗎」），這一顆**沒有人
 * 會去問**——它關不掉，載入器在條目驗證那一刻就擋下來了
 * （`harness/apps/harness/src/plugin-config.ts` 的保護名單）。這個常數的用途只有一個：讓
 * `cordis.yml` 那一列的 `name` 與這個模組對得上。
 */
export const APPROVAL_GATE_PLUGIN_NAME = 'approval-gate';

/**
 * 核准閘門的**設定條目**（[#456](https://github.com/DemianLi/nexus-agent/issues/456)）。
 *
 * **它一顆服務都不註冊、`apply` 除了接核准政策的審計（見 `apply`）什麼都不做，而且它是這幾顆裡唯一關不掉的。** 這一列在場有
 * 兩個各自獨立的理由，兩個都不是「掛上一個功能」：
 *
 * 1. **讓 `disabled: true` 變成失敗，而不是一句讀起來像成功的話。** 這一列不存在的時候，
 *    一條 `- id: approval-gate` ＋ `disabled: true` 的 patch 走的是
 *    {@link ../../../apps/harness/src/plugin-config.ts | applyEntryPatches} 的「找不到 id」
 *    那條——**警告一行、然後跳過**。量過（2026-09-22）：`exit 0`、stderr 剛好一行、
 *    `--dump-config` 的輸出跟完全沒帶那份 patch **逐字相同**。核准其實照樣開著（
 *    {@link ./fold.ts | foldApprovalGate} 無條件建閘門），失敗的方向是安全的那一邊，
 *    但**讀起來像成功關掉了**。這個部署是完全內網、多人共用主機
 *    （[#387](https://github.com/DemianLi/nexus-agent/issues/387)），那個誤會的代價由別人付。
 *    id 存在之後，同一條 patch 會在載入期當場拋。
 * 2. **讓核准在 `--dump-config` 裡看得見。** 同一次量測的另一半：那份 dump 從頭到尾
 *    沒有任何一列跟核准有關，所以一個想確認「這台機器上核准是開的嗎」的維運者，
 *    在 dump 裡分不出來。`cordis.yml` 的檔頭正是叫人用 `--dump-config` 看「這台機器上
 *    實際長什麼樣」。
 *
 * **關不掉是結論不是傾向。** 今天樹上沒有任何一條路能把閘門從 stack 裡拿掉：CLI 與
 * serve 沒有對應的旗標，`approvals` 只在組裝點傳，而
 * {@link ./fold.ts | foldApprovalGate} 是無條件建的；
 * {@link ./fold.ts | ApprovalPolicy.enabled} 的 `false` 也不是拿掉它，是讓需要核准的
 * 工具確定性地回一則 `status: 'error'` 的 ToolMessage（fail-closed）。所以替這一列留一個
 * 「真的要關就這樣寫」的後門，會是**新增一個今天不存在的能力**，不是保留現況。
 *
 * **因此這一列沒有 `config`**：沒有 Config schema，寫了也沒有作用——照 dsh 原樣交給 `apply`、不驗，產品路徑上
 * 啟動時印一句警告（見 {@link ./plugin.ts | parseEntryConfig}）。
 */
export const approvalGatePlugin: NexusPlugin = {
  name: APPROVAL_GATE_PLUGIN_NAME,
  apply(registry) {
    // **核准政策的審計掛在這一列上**（[#437](https://github.com/DemianLi/nexus-agent/issues/437)）：它關不掉，所以「政策有沒有記進日誌」
    // 不會因為某個部署少掛了一列而悄悄不成立。控制器本身歸組裝點（`NexusServices.approvalPolicy`），這裡只接線。
    // 沒有人提供控制器（手搭的測試組裝）就什麼都不接，閘門照 `ask` 判。
    const controller = registry.services.get(APPROVAL_POLICY_SERVICE);
    if (controller === undefined) return;
    registry.sessions.join((subject) => {
      if (subject.address.kind === 'root') return controller.attach(subject);
      // 背景子代理：委派時一律釘成 `never`（照 dsh `child-agent.ts:254-275`，編背景圖時換上的閘門管道固定 `policy-never`，#324／#737），
      // 日誌上補一顆讓讀的人答得出。第一次開啟時寫一次；這一份日誌之後沒有人會切它。
      // 背景續行的子代理被叫醒時日誌是從磁碟讀回來的，已經有這一顆就不再寫。
      // **前景子代理不寫**（#328 第 1 項）：它用 root 當下的政策，記了 `never` 是假話；root 的切換已經記在 root 日誌上。
      if (
        isBackgroundAddress(subject.address) &&
        !subject.log.events.some((event) => event.type === 'approval/policy')
      ) {
        subject.log.append('approval/policy', { policy: 'never', source: 'delegation' });
      }
      return undefined;
    });
  },
};

export default approvalGatePlugin;
