/**
 * 會話日誌**事件之間的關係**：逐顆餵入、不做 I/O、不拋錯的檢查，一份日誌一份狀態。
 *
 * 讀盤用它（`harness/apps/harness/src/session-log-validation.ts` 的 `assertStoredRelationships`，違規就拒開）。沒有執行期檢查：
 * 寫方寫出的日誌合不合這些規則由測試守（`harness/apps/harness/src/session-relationship-paths.test.ts`）。
 *
 * 違規以回傳值交出，不拋錯：要不要擋由呼叫方決定。讀盤讀到的事件只驗過信封，`data` 的形狀不保證合型別，所以欄位一律經
 * {@link field} 取，形狀不對的那一格當成沒有，不會在這裡拋 `TypeError`。
 *
 * 每一條規則的理由（為什麼在 `session/end-seed` 重設、哪些狀態跨過它留著）寫在 {@link createSessionRelationshipChecker} 裡。
 *
 * @module
 */

import { isRecord } from './attachment-ref.js';
import { EMPTY_INBOX, spliceInbox } from './inbox.js';
import type { InboxSplice, InboxState } from './inbox.js';
import type { SessionEvent } from './session-log.js';
import { TOOL_NOT_STARTED, TOOL_OUTCOME_UNKNOWN } from './tool-error-codes.js';
import { foldTurn, initialTurnFold, startsSegment, turnView } from './turn-fold.js';

/** 一條關係規則的名字，放進違規裡給呼叫方分辨。 */
export type SessionRelationshipRule =
  | 'turn-overlap'
  | 'turn-not-open'
  | 'interrupt-outside-turn'
  | 'approval-outside-turn'
  | 'model-end-without-start'
  | 'model-call-unknown'
  | 'tool-result-without-call'
  | 'retry-chain'
  | 'retry-started-unscheduled'
  | 'inbox-splice'
  | 'request-outside-turn'
  | 'request-without-model-start'
  | 'attempt-outside-turn'
  | 'attempt-before-failed-end';

/** 一筆違規。`message` 指認那一顆（型別與 `seq`），說哪一條關係錯了。 */
export interface SessionRelationshipViolation {
  readonly seq: number;
  readonly rule: SessionRelationshipRule;
  readonly message: string;
}

/** 從頭到尾依 `seq` 餵事件，每餵一顆回這一顆造成的違規（沒有就是空陣列）。不拋錯：`data` 形狀不對的欄位當成沒有。 */
export interface SessionRelationshipChecker {
  accept(event: SessionEvent): readonly SessionRelationshipViolation[];
}

/**
 * 建一份從空日誌開始的檢查狀態。
 *
 * - **turn 配對**：`turn/start` 來的時候上一輪不能還開著，`turn/end`／`turn/failed` 要關一個開著的輪，`interrupt/raised` 要落在輪內。
 *   兩個生產者（`harness/apps/harness/src/thread-pump.ts` 的 `#runOnce`、`harness/apps/harness/src/cli.ts` 的 `runTurn`）都是
 *   `turn/start` →（`interrupt/raised`）* → `turn/end` 或 `turn/failed`，而且 pump 的輪排隊跑、不交錯。
 * - **刻意不檢「日誌結尾還有一輪開著」**：那跟「跑到一半」或行程中途死掉長得一模一樣，不是違規。
 * - **同一個理由，turn 的狀態在 `session/end-seed` 重設**：seed 結尾
 *   那一輪開著是上一個行程跑到一半，不重設的話，續接之後第一顆 `turn/start` 必然報「上一輪還開著」。
 * - **例外：end-seed 落下時輪還開著，輪與待結狀態帶過去，不清。** 帶過去的那一輪由補結的
 *   `turn/end`（或 `turn/failed`）收掉，或由下一顆 `turn/start` 接手——那是新行程自己的一輪，待結狀態在那時清掉。見 fold 的 `carried`。
 * - **核准稽核**（`approval/asked`、`approval/decided`）要落在開著的輪內，只在出現過 `turn/start` 的日誌上判，見 fold 的 `start`。
 * - **模型呼叫**：`model/end` 前面要有開著的 `model/start`；事件上的 `modelCall` 要是前面某顆 `model/start` 的 `seq`。
 * - **工具**：`tool/result` 要配到一顆還沒配到的 `tool/call`，「還沒開始」的合成結果（`TOOL_NOT_STARTED`）沒有 `tool/call`，明文放行。
 *   **最近一則回覆用同一個 id 要了不只一次**時，那個 id 收得下的結果數是「要了幾次」與「之後記了幾行 `tool/call`」取小的。
 *   跨 `turn/start` 照算：核准後續跑在下一輪替同一支再記一行。一行 `tool/call` 接一個結果、依序來的，不受這個數限制。
 *   **`null` 的 id 分不出是哪一顆**：同時掛著兩顆以上時，只有續接補寫的結果（結果不明、還沒開始）配得上，本體回的結果算配不到。
 * - **重試**：同一個 `retryId` 的 `llm/retry` 從 1 連號；`llm/retry-started` 要配到前面一顆同 `retryId`、同 `retry` 的 `llm/retry`，
 *   同一對只能開跑一次。
 * - **送出佇列**（`inbox/spliced`，[#637](https://github.com/DemianLi/nexus-agent/issues/637)）**不重設**：佇列本來就跨行程活著，
 *   一顆合規與否要對著從檔頭折起的清單判，檢的是範圍超出與 id 重複。
 * - **請求快照**（`request/system`、`request/header`，格式 55，[#2416](https://github.com/DemianLi/nexus-agent/issues/2416)）：帶 `modelCall`
 *   的是 54 以前的形狀，只檢它指得到 `model/start`。不帶的是 55 的形狀，歸屬看位置，所以兩條：要落在開著的輪內；落在任何開著的
 *   呼叫之外的，這一輪收工之前要等到一顆 `model/start`，等不到就是寫丟了它那次呼叫。**被 `interrupted` 收掉的輪不檢第二條**：
 *   行程死在快照落盤之後、`model/start` 落盤之前（兩顆同一批排空，批寫到一半就斷），續接補結的就是那一輪（`interrupted-turn.ts`）。輪內那條同核准稽核，只在出現過
 *   `turn/start` 的日誌上判：子代理的日誌沒有 `turn/*`，第二條在那裡也就沒有收工點可檢。
 * - **作廢的嘗試**（`assistant/attempt`）要落在開著的輪內；帶 `modelCall` 的，那次呼叫要以 `error` 或 `aborted` 收尾，**兩種位置都收**：
 *   失敗收尾**之後**（`langgraph` 下 pump 在圖外收通知才寫），或那次呼叫的起訖**之內**、失敗收尾之前
 *   （native 下由模型呼叫的起訖紀錄器寫）。落在起訖之內的，那次呼叫之後必須以 `error` 或 `aborted` 收尾；正常收尾是違規，已經正常收尾了
 *   才來的也是；呼叫一直沒收尾（行程死在中途）不報，理由同 `openModelCalls`。檢查器分不出 native 寫在哪個位置，那由
 *   `harness/apps/harness/src/attempt-native-write.test.ts` 釘。跟下一次嘗試的 `model/start` 誰先誰後不檢：`langgraph` 下 pump 在圖外
 *   收通知，下一次嘗試在圖裡照跑。
 *   **撤除條件**：下一次因別的事升版時，舊位置的分支一起收。
 *
 * 不認得的事件種類不解讀，歸它們自己的擁有者。
 *
 * @returns 新的檢查狀態，一份日誌一份。
 */
export function createSessionRelationshipChecker(): SessionRelationshipChecker {
  /**
   * 輪的開、收、帶過來由 `./turn-fold.ts` 的 fold 回答，這裡不自己推導：`turn/end` 與 `turn/failed` 都是收工（兩者的差別是結果，不是結構）。
   *
   * 開著的那一輪可能是**從上一個行程帶過來的**（`session/end-seed` 落下時輪還開著）。
   *
   * 新檔的補結在 end-seed 之前，輪早已收；但 #934（格式 29）之前的寫入器續接過的檔，「開著的輪＋end-seed」的形狀照舊讀得到
   * （續接會把 header 的版本蓋成最新，不能拿版本號分辨）。續接它時補結接在 end-seed **後面**（`interrupted-turn.ts` 的掃描遇到 end-seed
   * 不重設）。補結要對得上那一輪，所以輪、待結的呼叫、開著的模型呼叫都得跨過這顆 end-seed 留著；帶過來這件事只管一件事——後面緊接著的
   * `turn/start` 是新行程自己的一輪，不是違規。
   *
   * 這份日誌出現過 `turn/start` 沒有，看 fold 的 `start`。**跨 `session/end-seed` 不重設**：
   * 續接時舊事件會重播、讀盤掃整份，都看得到上一個行程的輪。
   *
   * 前景子代理叫的工具走政策路徑時，稽核寫進子代理自己那份日誌（`registry.sessions.forCall` 挑的是呼叫者的日誌），而那份日誌從來沒有
   * `turn/*`，所以不判；前景子代理只在 parent 某顆工具執行期間跑，parent 那一輪一定開著。代價是一份全新的日誌在第一顆 `turn/start`
   * 之前寫的稽核抓不到。
   */
  let turn = initialTurnFold();
  /**
   * 記過 `tool/call`、還沒配到結果的 `callId`（存 {@link callKey}）。**同一個 `callId` 記兩次不是違規**：被中斷的呼叫 resume 後會再記一顆（見 `session-log.ts`
   * 的 `tool/call`），集合吃得下重複；一則回覆裡重複的 id 另由 `repeated` 補足。沒有 `step/*` 事件可以當清空的邊界，而一顆沒配到的呼叫就是被中斷或跑到一半的那次，留著不會讓
   * 後面的檢查誤判，所以只在輪已收的 end-seed 與接手帶過來那一輪的 `turn/start` 清。
   */
  const pendingCalls = new Set<string>();
  /**
   * 最近一則回覆要了不只一次的 id（存 {@link callKey}，不含 `null`）：要了幾次、之後記了幾行 `tool/call`、配掉幾個結果、有沒有用到多收的那一份。
   * 清的時機跟 `pendingCalls` 一樣，另外下一則回覆來時整份換掉。
   */
  const repeated = new Map<
    string,
    { asked: number; logged: number; answered: number; borrowed: boolean }
  >();
  /** 上一顆 `turn/start` 之後、還沒配到結果的 `null` id 呼叫有幾顆。`resume` 那一輪重記的同一顆因此只算一次。 */
  let pendingNullCalls = 0;
  /**
   * 開著的模型呼叫有幾個。**只檢結尾那一側**：`model/end` 前面沒有開著的
   * `model/start` 一定是寫錯了；反過來，`model/start` 沒配到結尾只有一種成因——行程在呼叫中途死了——一律報的話每個崩過的會話都會紅
   * （讀盤時就是打不開）。用計數不用布林，哪天有了並行的模型呼叫也不會誤報。
   */
  let openModelCalls = 0;
  /**
   * 記過的 `model/start` 的 `seq`。**跨 `session/end-seed` 不清**：上一個行程的呼叫仍可能被它之後補寫的事件指到
   * （量測、被切斷的半段回覆都在呼叫結束之後才寫）。
   */
  const startSeqs = new Set<number>();
  /** 每個 `retryId` 排到第幾次。跨 `session/end-seed` 不清：同一份檔裡 `retryId` 不重用。 */
  const retryChains = new Map<unknown, unknown>();
  /** 排定過、還沒開跑的重試，鍵是 `[retryId, retry]`。跨 `session/end-seed` 不清，理由同上。 */
  const scheduledRetries = new Set<string>();
  /** 從檔頭折起的送出佇列。**跨 `session/end-seed` 不重設**。 */
  let inbox: InboxState = EMPTY_INBOX;
  /** 以 `error` 或 `aborted` 收尾的呼叫（`model/end` 帶的 `modelCall`）。跨 `session/end-seed` 不清，理由同 `startSeqs`。 */
  const failedCalls = new Set<number>();
  /** 正常收尾的呼叫。跨 `session/end-seed` 不清，理由同 `startSeqs`。 */
  const completedCalls = new Set<number>();
  /** 落在起訖之內、等著那次呼叫收尾的作廢嘗試：`modelCall` → 那顆 attempt 的 `seq`。 */
  const attemptsInOpenCalls = new Map<number, number>();
  /**
   * 這一輪裡第一顆還沒等到 `model/start` 的 55 形狀快照的 `seq`。跟著輪走：帶過去的輪照帶，接手那一顆 `turn/start` 清。
   */
  let danglingSnapshot: number | undefined;

  const accept = (event: SessionEvent): readonly SessionRelationshipViolation[] => {
    const { seq } = event;
    const before = turn;
    turn = foldTurn(before, event);
    const open = turnView(turn, { scope: 'whole' }).phase === 'open';
    const hasTurns = turn.start >= 0;
    const violations: SessionRelationshipViolation[] = [];
    const report = (rule: SessionRelationshipRule, message: string): void => {
      violations.push({ seq, rule, message });
    };
    const checkModelCall = (): void => {
      const modelCall = field(event, 'modelCall');
      if (modelCall === undefined) return;
      if (typeof modelCall !== 'number' || !startSeqs.has(modelCall)) {
        report(
          'model-call-unknown',
          `${event.type}（seq ${seq}）的 modelCall ${String(modelCall)} 不是前面任何一顆 model/start 的 seq`,
        );
      }
    };

    if (turn.last.kind === 'open') {
      pendingNullCalls = 0;
      if (turn.last.supersedes) {
        report('turn-overlap', `turn/start（seq ${seq}）來的時候上一輪還開著`);
      }
      if (turnView(before, { scope: 'whole' }).phase === 'open' && before.carried) {
        // 上一個行程的那一輪帶來的待結狀態，不屬於這一輪。
        pendingCalls.clear();
        repeated.clear();
        openModelCalls = 0;
        danglingSnapshot = undefined;
      }
      return violations;
    }
    if (turn.closer !== null) {
      if (turn.last.kind !== 'close') {
        report('turn-not-open', `${event.type}（seq ${seq}）關了一個沒有開著的輪`);
      }
      const reason = field(event, 'reason');
      const interrupted = isRecord(reason) && reason['kind'] === 'interrupted';
      if (danglingSnapshot !== undefined && !(turn.closer === 'end' && interrupted)) {
        report(
          'request-without-model-start',
          `請求快照（seq ${danglingSnapshot}）之後到 ${event.type}（seq ${seq}）都沒有 model/start`,
        );
      }
      danglingSnapshot = undefined;
      return violations;
    }
    if (turn.last.kind === 'carry') return violations;
    if (startsSegment(event)) {
      // 輪已收：沒配到的呼叫屬於上一個行程，再也配不到。同一個行程裡被中斷的那次，resume 後 LangGraph 會重放那個沒跑完的 task、以同一個 callId 再記一顆
      // （`harness/apps/harness/src/tool-events.test.ts` 的中斷那一組量過）。**跨重啟沒有這條路**——續接重建的是日誌推出來的
      // 對話，不是 checkpointer（`MemorySaver` 住在行程內，讀碼推得，沒另外實測）。
      pendingCalls.clear();
      repeated.clear();
      pendingNullCalls = 0;
      // 上一個行程中途死掉的那次模型呼叫永遠等不到結尾。
      openModelCalls = 0;
      return violations;
    }

    switch (event.type) {
      case 'inbox/spliced': {
        try {
          inbox = spliceInbox(inbox, event.data as InboxSplice);
        } catch (error: unknown) {
          report(
            'inbox-splice',
            `inbox/spliced（seq ${seq}）不合規：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        break;
      }
      case 'model/start': {
        openModelCalls += 1;
        startSeqs.add(seq);
        danglingSnapshot = undefined;
        break;
      }
      case 'request/system':
      case 'request/header': {
        if (field(event, 'modelCall') !== undefined) {
          checkModelCall();
          break;
        }
        if (hasTurns && !open) {
          report('request-outside-turn', `${event.type}（seq ${seq}）落在任何開著的輪之外`);
        }
        if (openModelCalls === 0 && danglingSnapshot === undefined) danglingSnapshot = seq;
        break;
      }
      case 'assistant/attempt': {
        checkModelCall();
        if (!open) {
          report('attempt-outside-turn', `assistant/attempt（seq ${seq}）落在任何開著的輪之外`);
        }
        const modelCall = field(event, 'modelCall');
        if (
          typeof modelCall === 'number' &&
          startSeqs.has(modelCall) &&
          !failedCalls.has(modelCall)
        ) {
          if (completedCalls.has(modelCall)) {
            report(
              'attempt-before-failed-end',
              `assistant/attempt（seq ${seq}）指的那次呼叫（model/start seq ${modelCall}）已經正常收尾`,
            );
          } else {
            // 還開著：新位置。那次呼叫之後得以 error 或 aborted 收尾，在 `model/end` 判。
            attemptsInOpenCalls.set(modelCall, seq);
          }
        }
        break;
      }
      case 'assistant/message': {
        checkModelCall();
        repeated.clear();
        for (const [key, asked] of askedTimes(field(event, 'message'))) {
          if (asked > 1) repeated.set(key, { asked, logged: 0, answered: 0, borrowed: false });
        }
        break;
      }
      case 'model/usage':
      case 'model/first-token':
      case 'context/measure': {
        checkModelCall();
        break;
      }
      case 'llm/retry': {
        checkModelCall();
        const retryId = field(event, 'retryId');
        const retry = field(event, 'retry');
        const prior = retryChains.get(retryId) ?? 0;
        if (typeof prior !== 'number' || retry !== prior + 1) {
          report(
            'retry-chain',
            `llm/retry（seq ${seq}）的 retry ${String(retry)} 沒有接在同一個 retryId 的第 ${String(prior)} 次之後`,
          );
        }
        retryChains.set(retryId, retry);
        scheduledRetries.add(retryKey(event));
        break;
      }
      case 'llm/retry-started': {
        checkModelCall();
        if (!scheduledRetries.delete(retryKey(event))) {
          report(
            'retry-started-unscheduled',
            `llm/retry-started（seq ${seq}）前面沒有同 retryId、同 retry 還沒開跑的 llm/retry`,
          );
        }
        break;
      }
      case 'model/end': {
        checkModelCall();
        const ended = field(event, 'modelCall');
        const outcome = field(event, 'outcome');
        if (typeof ended === 'number') {
          const failed = outcome === 'error' || outcome === 'aborted';
          if (failed) failedCalls.add(ended);
          else completedCalls.add(ended);
          const attemptSeq = attemptsInOpenCalls.get(ended);
          if (attemptSeq !== undefined) {
            attemptsInOpenCalls.delete(ended);
            if (!failed) {
              report(
                'attempt-before-failed-end',
                `assistant/attempt（seq ${attemptSeq}）落在 model/start seq ${ended} 的起訖之內，那次呼叫卻正常收尾了`,
              );
            }
          }
        }
        if (openModelCalls === 0) {
          report('model-end-without-start', `model/end（seq ${seq}）前面沒有開著的 model/start`);
        } else {
          openModelCalls -= 1;
        }
        break;
      }
      case 'tool/call': {
        const callId = field(event, 'callId');
        const key = callKey(callId);
        if (key !== undefined) {
          pendingCalls.add(key);
          const repeat = repeated.get(key);
          if (repeat !== undefined) repeat.logged += 1;
        }
        if (callId === null) pendingNullCalls += 1;
        break;
      }
      case 'tool/result': {
        const callId = field(event, 'callId');
        // 「還沒開始」的合成結果沒有前面的 `tool/call`，明文放行。
        const error = field(event, 'error');
        const synthetic =
          field(event, 'isError') === true && isRecord(error) && error['code'] === TOOL_NOT_STARTED;
        const key = callKey(callId);
        const closer =
          isRecord(error) &&
          (error['code'] === TOOL_OUTCOME_UNKNOWN || error['code'] === TOOL_NOT_STARTED);
        const ambiguous = callId === null && pendingNullCalls > 1 && !closer;
        const repeat = key === undefined ? undefined : repeated.get(key);
        const pending = key !== undefined && !ambiguous && pendingCalls.delete(key);
        const within =
          repeat !== undefined && repeat.answered < Math.min(repeat.asked, repeat.logged);
        // 一旦靠「取小的」多收過一個，後面的結果就只照它算，不能再一來一回地往上加。「還沒開始」的合成結果本來就不必配到
        // `tool/call`，不算多收。
        const paired = within || (pending && repeat?.borrowed !== true);
        if (paired && repeat !== undefined) {
          repeat.answered += 1;
          repeat.borrowed ||= !pending && !synthetic;
        }
        if (paired && callId === null) pendingNullCalls = 0;
        if (!paired && !synthetic) {
          report(
            'tool-result-without-call',
            `tool/result（seq ${seq}）的 callId "${String(callId)}" 前面沒有還沒配到的 tool/call`,
          );
        }
        break;
      }
      case 'interrupt/raised': {
        if (!open) {
          report('interrupt-outside-turn', `interrupt/raised（seq ${seq}）落在任何開著的輪之外`);
        }
        break;
      }
      case 'approval/asked':
      case 'approval/decided': {
        // 人那條的 asked 與 decided 分在兩輪（提問那一輪、續接或收回那一輪的 `turn/start` 之後），各自都在輪內。
        if (hasTurns && !open) {
          report('approval-outside-turn', `${event.type}（seq ${seq}）落在任何開著的輪之外`);
        }
        break;
      }
      default:
        // 後來加的事件種類歸它們自己的擁有者。刻意不寫 exhaustive 的 assertNever：不認得的事件不該讓這條檢查變成阻礙
        // （協調器的 `severityOf` 同一條理由）。
        break;
    }
    return violations;
  };
  return { accept };
}

/**
 * `tool/call` 與 `tool/result` 配對用的鍵：呼叫 id 的 JSON 文字，型別不同的 id（`1` 與 `"1"`、`null` 與 `"null"`）因此配不到彼此。
 * 字串之外也收數字、布林與 `null`：已存的日誌裡有這幾型。物件、陣列與沒有 id 回 `undefined`，不配對。
 */
function callKey(callId: unknown): string | undefined {
  const comparable = callId === null || ['string', 'number', 'boolean'].includes(typeof callId);
  return comparable ? JSON.stringify(callId) : undefined;
}

/** 一則記下來的回覆裡，每個非 `null` 的呼叫 id（{@link callKey}）要了幾次；形狀不對的部分略過。 */
function askedTimes(message: unknown): Map<string, number> {
  const times = new Map<string, number>();
  const data = isRecord(message) ? message['data'] : undefined;
  const calls = isRecord(data) ? data['tool_calls'] : undefined;
  if (!Array.isArray(calls)) return times;
  for (const call of calls as unknown[]) {
    const id = isRecord(call) ? call['id'] : undefined;
    const key = id === null ? undefined : callKey(id);
    if (key !== undefined) times.set(key, (times.get(key) ?? 0) + 1);
  }
  return times;
}

/** `event.data[key]`；`data` 不是物件就是 `undefined`。 */
function field(event: SessionEvent, key: string): unknown {
  const data: unknown = event.data;
  return isRecord(data) ? data[key] : undefined;
}

function retryKey(event: SessionEvent): string {
  return JSON.stringify([field(event, 'retryId'), field(event, 'retry')]);
}
