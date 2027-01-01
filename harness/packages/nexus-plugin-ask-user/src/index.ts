/**
 * `ask_user_question`：模型自己判斷該問人的時候，停下來問一組結構化的問題。
 *
 * 模型面的形狀：
 *
 * - **五個欄位**：`id`、`question`、`header?`、`options?: {label, description?}[]`、
 *   `multi_select?`。`QuestionInterruptItem` 型別上另有 `detail?` 與 `intent?`，但工具 schema
 *   不給模型這兩格。一題的形狀放在 `@nexus/core` 的 `QuestionInterruptItem`，各個生產者讀同一份。
 * - **`multi_select` 是蛇形，內部是 `multiSelect`**，不是筆誤。
 * - **回程 `{ answers: [{ id, selected: string[], custom? }] }`**。
 * - **不加型別、不加必填、不加格式**（[#231](https://github.com/DemianLi/nexus-agent/issues/231)
 *   第 1 項）。**代價明講：日期打成 `2026/13/45` 這一面不會擋。**
 *
 * ## 一條通道加一個判別式
 *
 * LangGraph 只給一顆 `interrupt()`，各種請求走同一條，所以**同一顆中斷，酬載明著帶
 * `kind`**。判別式的另一半在 `@nexus/wire` 的 `reduceInputRequested`。
 *
 * ## fail-closed 用的是核准那條路的同一個判準
 *
 * 沒有人可以回答時**回錯誤，不靜默通過**（#231 第 7 項）。判準是
 * {@link ApprovalChannel}——與核准閘門同一個值、同一個推導（`deriveApprovalChannel`），
 * 不是這裡自己再算一次。
 *
 * **它量得到的與量不到的**：`policy-never`（這個 session 沒有人在）與 `no-channel`
 * （langgraph 沒有 checkpointer，`interrupt()` 會當場拋 `No checkpointer set`；native 是這一次呼叫沒有人可以回答）都擋得下來；
 * **「瀏覽器到底有沒有接上來」它量不到**。那是核准閘門今天就有的同一個盲點
 * （`channel.kind === 'human'` 在那邊也不代表有人真的看得到卡片），這一刀把它原樣繼承，
 * 沒有把它擴大，也沒有只為問答這條路補一半。
 *
 * ## 子代理不問人
 *
 * 子代理叫這個工具一律被拒，碼是 `DELEGATED_CALLER`（{@link DELEGATED_CALLER_ERROR}）。載體是
 * `rootOnly`：fold 把每個子代理那一份換成拒絕樁，句與碼由這裡帶。所以上面那個判準只管 root。
 *
 * ## 遷上樹（[#1458](https://github.com/DemianLi/nexus-agent/issues/1458)，Part of #1385）
 *
 * 新契約（`@nexus/sdk/v2`）：具名匯出 `manifest`（`contract: 'v2'`）、`apply(handles, config, signal)` 與 `plugin`，**沒有 default**；
 * `src` 不 import `@nexus/core`（套 #1420 的 lint 設定）。要的兩個 handle 由宿主給：
 *
 * - `tools`（`@nexus/tools`，契約 `^2.13.0`）：登記工具，**帶 `rootOnly` 與 `outputSchema` 兩個選項**；工具本體用 `exec.interrupt()`，
 *   工具宣告帶 `repairArguments`（`2.13.0` 起）。
 * - `approvalChannel`（`@nexus/approval-channel`，契約 `^1.0.0`）：行程級的預設答題管道。**在 `apply` 當下抓進閉包**，
 *   呼叫當下才問它的 `current()`：抓住的那份在列卸載之後仍可呼叫，所以「這一列停用之後，開著的 thread 照樣問得到」。
 *
 * **不查 `channelForThread`**：管道在一個行程裡是常數（入口有沒有人在、有沒有 checkpointer），
 * 逐條 thread 的查詢一定落空。等出現真的逐條不同的答題者時，提供者與查詢一起加上
 * （`docs/internals/plugin-contract.md` 的偏離表）。
 *
 * **`NexusPlugin` 外殼在 `harness/apps/harness/src/ask-user.fixture.ts`**：還在相容層
 * 組裝的測試經它掛這顆工具，它與樹上這一列共用 {@link createAskUserTool}，所以兩邊的工具本體是同一份程式碼。
 *
 * @module
 */

import { CHANNEL_SERVICE, QUESTION_INTERRUPT_KIND } from '@nexus/approval-channel';
import type {
  ApprovalChannel,
  ApprovalChannelService,
  QuestionAnswerItem,
  QuestionInterruptPayload,
  QuestionReply,
} from '@nexus/approval-channel';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import { isHumanInputUnavailable, refusal, zodTool } from '@nexus/tools';
import type {
  JsonValue,
  NexusTool,
  NexusToolResult,
  ToolErrorInfo,
  ToolExec,
  ToolRegisterOptions,
  ToolRegistry,
} from '@nexus/tools';
import { z } from 'zod';

/** 模型看到的工具名。 */
export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question';

/**
 * 工具描述。
 *
 * **命令句，不是建議句。** schema 裡的軟提示壓不動模型（實測），而這條路整個的前提是
 * 「模型自己判斷該問」——描述寫成「你可以問」，它就不會問。
 */
export const ASK_USER_QUESTION_DESCRIPTION =
  'Ask the user when you need a decision, a choice between options, or information you cannot get yourself. Do not guess.';

const optionSchema = z.object({
  label: z.string(),
  description: z.string().optional(),
});

const questionSchema = z.object({
  id: z.string(),
  question: z.string(),
  header: z.string().optional(),
  options: z
    .array(optionSchema)
    .optional()
    .describe('Choices. Put your recommendation first and end its label with 「（推薦）」.'),
  multi_select: z.boolean().optional().describe('Allow several choices.'),
});

const askSchema = z.object({
  questions: z.array(questionSchema),
});

function isRecord(value: JsonValue | undefined): value is { readonly [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 模型常寫錯而意圖清楚的兩種參數改回正確格式，在照 {@link askSchema} 驗證之前跑：`questions` 是解得出陣列的
 * JSON 字串、`options` 裡的純字串是選項文字（原字就是 `label`）。其餘原樣交回，由驗證擋下。
 *
 * **只改這兩格**：`id`、`question` 本來就是文字，內容像 JSON 也不解。會話日誌與工具卡留的是模型送出的原文，
 * 所以 web 的 `questionsOf` 認同樣兩種寫法；兩邊讀同一份 `@nexus/wire` 的 `ask-user-argument-shapes.fixture.json` 測。
 *
 * 純函式：`langgraph` 恢復時對同一份原參數再跑一次，要得到同一份題目。
 *
 * @param args - 模型給的參數。
 * @returns 改過的副本，或原樣的 `args`。
 */
export function repairAskArguments(args: JsonValue): JsonValue {
  if (!isRecord(args)) return args;
  let { questions } = args;
  if (typeof questions === 'string') {
    try {
      questions = JSON.parse(questions) as JsonValue;
    } catch {
      return args;
    }
  }
  if (!Array.isArray(questions)) return args;
  return {
    ...args,
    questions: (questions as readonly JsonValue[]).map((question) => {
      if (!isRecord(question) || !Array.isArray(question.options)) return question;
      return {
        ...question,
        options: (question.options as readonly JsonValue[]).map((option) =>
          typeof option === 'string' ? { label: option } : option,
        ),
      };
    }),
  };
}

/**
 * 成功那一條的輸出 schema，註冊時帶。
 * 四條錯誤出口都是 `status: 'error'`，校驗器不驗。
 */
export const ASK_USER_OUTPUT_SCHEMA = z.object({
  answers: z.array(
    z.object({ id: z.string(), selected: z.array(z.string()), custom: z.string().optional() }),
  ),
});

/** 一題問答的答案。形狀住在 `@nexus/core`，因為提問的生產者不只這一個（見 `QuestionInterruptItem`）。 */
export type AskUserAnswerItem = QuestionAnswerItem;

/** 人回來的東西。`cancelled` 那一格是「放棄整組」，不是一份答案。 */
export type AskUserAnswer = QuestionReply;

/**
 * 人放棄整組問題時回給模型的話。
 *
 * **與「每一題都跳過」是兩件事**：全跳過仍然回傳一份答案（每題空陣列），模型可以據此
 * 繼續；放棄則是這一則錯誤，模型該知道人不打算走這條路了。
 */
export const CANCELLED_MESSAGE = `人放棄了這一組問題，沒有任何一題被回答。不要重問同一組——先講清楚你卡在哪，或換一條不需要這些資料的路。`;

/**
 * 人放棄整組時那則錯誤的碼，給會話日誌的 `tool/result` 讀
 *
 * **其餘三個錯誤出口不標**：沒有人可以回答、空清單、看不懂的回覆。
 */
export const CANCELLED_ERROR: ToolErrorInfo = { name: 'UserQuestionError', code: 'ASK_CANCELLED' };

/**
 * 子代理叫到這個工具時那則錯誤的碼。
 */
export const DELEGATED_CALLER_ERROR: ToolErrorInfo = {
  name: 'UserQuestionError',
  code: 'DELEGATED_CALLER',
};

/** 子代理叫到這個工具時模型看到的那一句（前面由宿主加 `Error: `）。 */
export const DELEGATED_CALLER_MESSAGE =
  '呼叫的 agent 由另一個執行中的 agent 擁有，這時無法與人互動；' +
  '把沒解決的問題或待定的決定寫進子代理的最終結果。';

/** 「這次組裝有沒有人可以回答」這個服務的名字，定義在 `@nexus/core`，這裡轉出。 */
export { CHANNEL_SERVICE };

/** 空的問題清單：工具本體當場擋下，不問任何人。 */
export const EMPTY_QUESTIONS_MESSAGE = `${ASK_USER_QUESTION_TOOL_NAME} 至少要有一題，收到的是空清單，所以沒有問任何人。`;

/** 這次組裝沒有人提供答題管道（{@link CHANNEL_SERVICE} 沒人 provide）時的拒絕。 */
export const NO_CHANNEL_MESSAGE = `這次組裝沒有指定問答管道，${ASK_USER_QUESTION_TOOL_NAME} 不知道該問誰，所以沒有問。這不是有人拒絕回答——是沒有被問到。你要嘛用手上已經有的資料繼續，要嘛說清楚缺了什麼。`;

export function noAnswererMessage(channel: ApprovalChannel): string {
  if (channel.kind === 'policy-never') {
    return (
      `這個 session 沒有人在（關掉了人工核准），${ASK_USER_QUESTION_TOOL_NAME} 問不到任何人，所以沒有問。` +
      `這不是有人拒絕回答——是沒有人被問到。你要嘛用手上已經有的資料繼續，要嘛說清楚缺了什麼。`
    );
  }
  const why =
    channel.kind === 'no-channel' && channel.reason === 'unanswerable-call'
      ? '這一次呼叫沒有人可以回答'
      : '這次組裝沒有 checkpointer，問了之後接不回來';
  return (
    `${why}，${ASK_USER_QUESTION_TOOL_NAME} 所以沒有問。` +
    `這不是有人拒絕回答——是沒有可用的問答管道。`
  );
}

/**
 * 組出 `ask_user_question` 這顆工具。
 *
 * **工具本體只有這一份**：樹上的列（{@link apply}）與還在相容層組裝的測試（`harness/apps/harness/src/ask-user.fixture.ts`）都從這裡
 * 取。它們之間唯一不同的是「這次呼叫的答題者怎麼來」，所以那一格是參數。
 *
 * **fail-closed 排在最前面**：沒有人在的時候連中斷都不該發出去，因為 `no-channel` 底下 `interrupt()` 是當場拋，
 * 而那個錯訊說不出原因。
 *
 * @param channelOf - 這次呼叫的答題者；`undefined` 是沒有人提供（回 {@link NO_CHANNEL_MESSAGE}，**不退成「有人在」**）。
 *   **在呼叫當下才呼叫它**，不在建工具的時候。參數是這次呼叫的 `ToolExec`（取得 thread 身分用；樹上的列不用它）。
 * @returns 可以登記的工具。
 */
export function createAskUserTool(
  channelOf: (exec: ToolExec) => ApprovalChannel | undefined,
): NexusTool {
  return zodTool({
    name: ASK_USER_QUESTION_TOOL_NAME,
    replay: 'repeatable',
    description: ASK_USER_QUESTION_DESCRIPTION,
    schema: askSchema,
    repairArguments: repairAskArguments,
    run: async ({ questions }, exec): Promise<NexusToolResult> => {
      // **回 `ok: false`，不是 `throw`。** 兩者在模型那頭
      // 看起來一樣，在執行期不一樣：這個工具的四條錯誤出口有一條發生在 **resume
      // 之後**（人放棄整組），而那一輪的例外會從 LangGraph 的 stream mux 逸出成
      // unhandled rejection——實測整場 run 死掉，而不是模型收到一則錯誤。
      // 宿主把 `ok: false` 轉成 `toolRefusal`，與核准閘門的 `denial()` 同形，`Error: ` 前綴也由它加。
      // **沒人提供就是沒有答題者，不是「有人在」**：缺席時若退成 `{ kind: 'human' }`，一份不掛 host-services 的
      // 組裝會拿到一顆以為有人在答的工具，問了就停在一個沒人接的中斷上。
      const channel = channelOf(exec);
      if (channel === undefined) return refusal(NO_CHANNEL_MESSAGE);
      if (channel.kind !== 'human') return refusal(noAnswererMessage(channel));
      if (questions.length === 0) return refusal(EMPTY_QUESTIONS_MESSAGE);

      // `exec.interrupt` 在 `langgraph` 下用拋例外傳播，只接住「這裡沒有人可以回答」，其餘原樣往外拋；`langgraph` 恢復時
      // 本體重跑，上面幾格只讀不寫。
      const payload: QuestionInterruptPayload = {
        kind: QUESTION_INTERRUPT_KIND,
        questions: questions.map((question) => ({
          id: question.id,
          question: question.question,
          ...(question.header !== undefined && { header: question.header }),
          ...(question.options !== undefined && { options: question.options }),
          ...(question.multi_select !== undefined && {
            multiSelect: question.multi_select,
          }),
        })),
      };
      let answer: AskUserAnswer | undefined;
      try {
        answer = (await exec.interrupt(payload as unknown as JsonValue)) as
          AskUserAnswer | undefined;
      } catch (error) {
        if (isHumanInputUnavailable(error))
          return refusal(noAnswererMessage({ kind: 'no-channel', reason: 'unanswerable-call' }));
        throw error;
      }

      if (answer?.cancelled === true) return refusal(CANCELLED_MESSAGE, CANCELLED_ERROR);
      const answers = answer?.answers;
      if (!Array.isArray(answers)) {
        return refusal(
          `問答回覆看不懂：${JSON.stringify(answer)}。` +
            `這一格只收 { answers: [{ id, selected: string[], custom?: string }] }。`,
        );
      }
      return {
        ok: true,
        content: JSON.stringify({
          answers: answers.map((item) => ({
            id: item.id,
            selected: [...item.selected],
            ...(item.custom !== undefined && { custom: item.custom }),
          })),
        }),
      };
    },
  });
}

/**
 * 登記時帶的選項（#1458 Q3 (a)）：樹上的列與相容層外殼用同一份。
 *
 * - `outputSchema`：成功那一條的輸出形狀。
 * - `rootOnly`：**子代理不停下來問人**：fold 把每個子代理那一份換成拒絕樁，句與碼由這裡帶。
 */
export const ASK_USER_REGISTER_OPTIONS: ToolRegisterOptions = {
  outputSchema: ASK_USER_OUTPUT_SCHEMA,
  rootOnly: { message: DELEGATED_CALLER_MESSAGE, error: DELEGATED_CALLER_ERROR },
};

export type AskUserToolsHandle = Pick<ToolRegistry, 'register'>;

export type AskUserChannelHandle = Pick<ApprovalChannelService, 'current'>;

const tools = defineHandle<AskUserToolsHandle>()('tools', '^2.13.0');
const approvalChannel = defineHandle<AskUserChannelHandle>()('approvalChannel', '^1.0.0');

export const manifest = defineManifestV2({
  id: 'ask-user',
  version: '0.1.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [],
  consumes: [tools, approvalChannel],
  config: z.strictObject({}),
  // 換程式碼要重啟行程；沒有設定可改，所以 config 那一格只是照規範填（#1405、決議 §3-2 第 6 條）。
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

export const plugin = definePluginV2({
  manifest,
  apply(handles, _config, signal) {
    if (signal.aborted) return;
    const channel = handles.approvalChannel;
    handles.tools.register(
      createAskUserTool(() => channel.current()),
      ASK_USER_REGISTER_OPTIONS,
    );
  },
});

export const apply = plugin.apply;
