/**
 * 同一步多顆工具呼叫的**獨佔屏障**：
 * 沒宣告「可以重疊」的工具呼叫單獨跑，同時也是順序屏障——前面的跑完它才開始，它跑完後面的才開始。
 *
 * ## 分類
 *
 * 每顆呼叫先分類：沒宣告可以重疊的就是 exclusive（fail-closed，宣告的值剛好是 `true` 才算 parallel）；
 * exclusive 單獨跑，也是順序屏障。基座工具裡，parallel 只有 `read_file` 與子代理委派（{@link DEFAULT_PARALLEL_SAFE_TOOLS}）；
 * `grep`、`glob`、`ls`、`write_file`、`edit_file`、`execute` 與沒有宣告的外掛工具都是 exclusive。
 *
 * ## 規則
 *
 * 同一步的呼叫依模型給的順序編號。呼叫 `i` 要等前面的 `j`（`j < i`）**落定**，當 `i` 或 `j` 至少一個是 exclusive；
 * 兩個都是 parallel 就不等，照 {@link https://github.com/DemianLi/nexus-agent/issues/936 | 第 1 步} 的上限重疊。
 *
 * ## 載體、位置與核准中斷
 *
 * - **宣告的載體是工具的 `metadata.concurrencySafe === true`**（{@link CONCURRENCY_SAFE_METADATA_KEY}），plugin 自己的工具在
 *   註冊時帶；基座的工具（`read_file`、`task`）我們改不到 metadata，退到一張名字表（{@link DEFAULT_PARALLEL_SAFE_TOOLS}）。
 * - **屏障是排在圍堵外面一格的工具步驟（`ToolCallStep`）**——這是本檔最重要的位置約束：等待的呼叫在通過屏障之前**什麼都不做**，
 *   不能先被圍堵記一顆 `tool/call`（resume 重跑會記第二顆）。它自己只會拋一種東西——不帶酬載的 `GraphInterrupt`，是控制流，
 *   不需要圍堵接。圍堵「必須是第 0 格」那條約束管的是工具失敗不能殺掉整場 run，屏障沒有失敗路徑。
 * - **核准中斷**：核准是工具呼叫裡的 `interrupt()`，LangGraph 的語意是那一顆拋出之後整個 superstep 等其他 task 收完才交出中斷。屏障上等待的呼叫若
 *   一直等前面那顆 exclusive「跑完」，superstep 收不完、中斷交不出去，死鎖；若等它「結束（含中斷）」就往下跑，順序被打破。
 *   所以前面那顆**中斷**時，等它的呼叫**一起退出**——拋一顆空的 `GraphInterrupt`。實測（`harness/apps/harness/src/tool-barrier.test.ts`）：它沒有寫 `INTERRUPT`
 *   也沒有任何寫入，resume 時被當成沒跑過的 task 重跑；沒有卡、不要求回答、不再次中斷、`tool/call` 只記真的開跑那一次。
 * - **接回時已經做完的呼叫**：頂層圖不重跑它（寫入已進存檔點）；子圖（前景子代理）會從本體再進一次——LangGraph 1.4.19 在子圖裡
 *   不跳過做完的 task。所以屏障記住做完時交回的東西，同一顆 task（`checkpoint_ns` 相同，接回時不變）再進來就原樣交回、不往下走：
 *   工具不執行，圍堵也不記第二顆。沒有 `checkpoint_ns` 的呼叫不記。
 *   **寫入也要再送一次**：工具跑的時候經 `__pregel_send` 送出的寫入（虛擬檔案系統的 `files`）不在回傳值裡，子圖接回時不採用上次
 *   存下的那一份；屏障連同結果記下來，交回時照原順序再送。
 *
 * ## 狀態與生命期
 *
 * 一個 agent 一份（{@link createToolBarrierMiddleware} 回的實例各自帶一張表）。一步一筆紀錄，鑰匙是子圖的命名空間加那則 AI 訊息的 id
 * （沒有 id 就用呼叫 id 串起來），兩個子代理各記各的。沒中斷過的步，呼叫都做完就刪。**中斷過的步留著**：等中斷那顆的呼叫得靠紀錄知道
 * 前面的「早就完成了」，子圖接回時還要拿做完的結果。一個 attempt 結束（沒有呼叫還在等或在跑）時，中斷的位置重置成待命，等下一個 attempt。
 * 行程重啟會丟掉紀錄，但存檔點也在記憶體裡，兩者同生共死。
 *
 * 紀錄最多 256 步，超過時先丟最舊的「全部做完」那一筆，沒有才丟最舊的。**一步的紀錄在接回之前被丟掉，它做完的呼叫在子圖裡接回時會
 * 再執行一次**；要同時有 256 步停在中斷上才會走到。
 *
 * @module
 */

import { isGraphBubbleUp, GraphInterrupt } from '@langchain/langgraph';
import { humanInputOf } from './human-input.js';
import { createToolCallStepMiddleware, wrappedRequestOf } from './tool-call-step.js';
import type { AgentMiddleware } from './base-types.js';
import type { ToolCallResult } from './tool-call-step.js';
import type { SessionLookup } from './registry.js';
import { toolCallOwner } from './tool-call-owner.js';
import type { ToolCallOwnerRequest } from './tool-call-owner.js';
import { turnCancelSignalOf } from './turn-cancel.js';

/** 工具 `metadata` 上宣告「同一步可以跟別顆重疊」的鍵。只有剛好是 `true` 才算（fail-closed）。 */
export const CONCURRENCY_SAFE_METADATA_KEY = 'concurrencySafe';

/**
 * 基座工具改不到 metadata，用名字宣告可以重疊的那幾顆：`read_file` 與子代理委派（`task`，以及選配的
 * `subagent`）。**其餘一律獨佔**，包含 `grep`、`glob`、`ls`、`write_file`、`edit_file`、`execute`。
 */
export const DEFAULT_PARALLEL_SAFE_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'task',
  'subagent',
]);

/** {@link createToolBarrierMiddleware} 的名字，診斷與索引用。 */
export const TOOL_BARRIER_MIDDLEWARE_NAME = 'nexusToolBarrier';

/**
 * 工具能不能跟別顆重疊。
 *
 * @param tool - 工具本體，任何值都收；不是物件、或 `metadata` 上的 {@link CONCURRENCY_SAFE_METADATA_KEY} 不剛好是 `true`，都當沒宣告。
 * @param name - 模型叫的名字，拿去對 `safeNames`。
 * @param safeNames - 用名字宣告可以重疊的工具；省略即 {@link DEFAULT_PARALLEL_SAFE_TOOLS}。
 * @returns 宣告了 `true`，或名字在 `safeNames` 裡。
 */
export function isConcurrencySafe(
  tool: unknown,
  name: string,
  safeNames: ReadonlySet<string> = DEFAULT_PARALLEL_SAFE_TOOLS,
): boolean {
  const metadata = (tool as { readonly metadata?: unknown } | null | undefined)?.metadata;
  const declared = (metadata as Record<string, unknown> | undefined)?.[
    CONCURRENCY_SAFE_METADATA_KEY
  ];
  return declared === true || safeNames.has(name);
}

type Outcome = 'complete' | 'interrupted';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 一步裡的一個位置。 */
interface Slot {
  /** `pending`：這個 attempt 還沒進來；`running`；`complete`：跑完（跨 attempt 保留）；`interrupted`：這個 attempt 退出了。 */
  status: 'pending' | 'running' | 'complete' | 'interrupted';
  /** 進來之後才知道是不是 parallel。 */
  safe: boolean | undefined;
  entered: Deferred<void>;
  settled: Deferred<Outcome>;
}

/** `__pregel_send`：這顆 task 送出寫入的口。 */
type PregelSend = (writes: unknown) => void;

/** 一顆做完的呼叫：交回了什麼，以及跑的時候經 {@link PregelSend} 照順序送出了什麼。 */
interface Done {
  readonly result: ToolCallResult;
  readonly writes: readonly unknown[];
}

interface StepRecord {
  readonly ids: readonly string[];
  readonly slots: Slot[];
  /** 做完的呼叫，鑰匙是那顆 task 的 `checkpoint_ns`。 */
  readonly done: Map<string, Done>;
  interrupted: boolean;
}

function freshSlot(): Slot {
  return { status: 'pending', safe: undefined, entered: deferred(), settled: deferred() };
}

/** 保留的步數上限：中斷過的步（含中斷之後沒人 resume 的）不會無限累積。 */
const MAX_RECORDS = 256;

/**
 * 跑 `run`，同時抄下它經 `__pregel_send` 送出的寫入。換的是這顆 task 自己那份 `configurable`（工具拿到的那份由它拷出來），
 * 跑完換回去。沒有這個口就只跑。
 */
async function recordWrites(
  configurable: { __pregel_send?: PregelSend } | undefined,
  run: () => Promise<ToolCallResult>,
): Promise<Done> {
  const writes: unknown[] = [];
  const send = configurable?.__pregel_send;
  if (configurable === undefined || send === undefined) return { result: await run(), writes };
  configurable.__pregel_send = (batch) => {
    writes.push(batch);
    send(batch);
  };
  try {
    return { result: await run(), writes };
  } finally {
    configurable.__pregel_send = send;
  }
}

/** 找出這顆呼叫屬於的那則 AI 訊息（{@link toolCallOwner}）：那一步的鍵與每一顆的 id。 */
function owningMessage(
  request: ToolCallOwnerRequest,
  sessions: { forCall(config: unknown): SessionLookup } | undefined,
): { readonly key: string; readonly ids: string[] } | undefined {
  const message = toolCallOwner(request, sessions);
  if (message === undefined) return undefined;
  const ids = message.tool_calls.map((call) => call.id ?? '');
  return { key: message.id ?? ids.join('|'), ids };
}

/**
 * 造屏障 middleware。**一個 agent 一份**：紀錄在閉包裡。
 *
 * @param safeNames - 用名字宣告可以重疊的工具；省略即 {@link DEFAULT_PARALLEL_SAFE_TOOLS}。
 * @param serial - 為真時**每一顆都當獨佔**（不看宣告），同一步的呼叫一顆一顆照模型給的順序跑。這是上限設 1 的實作：LangGraph 的 `maxConcurrency: 1` 會把第一顆之後的呼叫靜靜丟掉（見
 *   `settings/agent-loop.ts` 檔頭偏離 0），所以串行改由這道屏障承擔，`maxConcurrency` 另外墊在 2 以上。
 * @param sessions - 那條 thread 的 `registry.sessions`：`history-source=log` 時從日誌認這一步（{@link toolCallOwner}），找不到這次呼叫的日誌時這一步就拋。省略就只讀 state。
 * @returns 可以放進 middleware 陣列、排在圍堵外面的實例。
 */
export function createToolBarrierMiddleware(
  safeNames: ReadonlySet<string> = DEFAULT_PARALLEL_SAFE_TOOLS,
  serial = false,
  sessions?: { forCall(config: unknown): SessionLookup },
): AgentMiddleware {
  const steps = new Map<string, StepRecord>();

  const finished = (record: StepRecord): boolean =>
    record.slots.every((slot) => slot.status === 'complete');

  const recordOf = (key: string, ids: readonly string[]): StepRecord => {
    let record = steps.get(key);
    // 全部做完的紀錄又被一顆它沒記過的呼叫找到：鑰匙重複的另一步（訊息沒有 id），換一筆新的。
    if (record === undefined || finished(record)) {
      record = { ids, slots: ids.map(freshSlot), done: new Map(), interrupted: false };
      steps.delete(key);
      steps.set(key, record);
      if (steps.size > MAX_RECORDS) {
        const stale = [...steps].find(([, each]) => finished(each))?.[0];
        steps.delete(stale ?? steps.keys().next().value!);
      }
    }
    return record;
  };

  /** 一個 attempt 結束：沒有位置還在等或在跑，把退出的重置成待命；全跑完就刪紀錄。 */
  const afterExit = (key: string, record: StepRecord): void => {
    if (finished(record)) {
      if (!record.interrupted) steps.delete(key);
      return;
    }
    if (record.slots.some((slot) => slot.status === 'pending' || slot.status === 'running')) return;
    record.slots.forEach((slot, at) => {
      if (slot.status === 'interrupted') record.slots[at] = freshSlot();
    });
  };

  return createToolCallStepMiddleware(TOOL_BARRIER_MIDDLEWARE_NAME, async (call, next) => {
    const request = wrappedRequestOf(call);
    const owner = owningMessage(request, sessions);
    // 一步只有一顆，或認不出屬於哪一步：沒有屏障可言，原樣放行。
    if (owner === undefined || owner.ids.length < 2) return next();
    const at = owner.ids.indexOf(request.toolCall.id ?? '');
    if (at < 0) return next();

    // 一顆 task 一個 `checkpoint_ns`，去掉最後一段是它所在子圖的命名空間（頂層是空的）。
    const configurable = request.runtime.configurable as
      { checkpoint_ns?: string; __pregel_send?: PregelSend } | undefined;
    const ns = configurable?.checkpoint_ns;
    const key = `${ns?.slice(0, ns.lastIndexOf('|') + 1) ?? ''}${owner.key}`;
    const replayed = ns === undefined ? undefined : steps.get(key)?.done.get(ns);
    if (replayed !== undefined) {
      for (const batch of replayed.writes) configurable?.__pregel_send?.(batch);
      return replayed.result;
    }

    const record = recordOf(key, owner.ids);
    const slot = record.slots[at] as Slot;
    // 這個位置已經跑完，卻不是上面那顆 task（同一個呼叫 id 的再次呼叫）：不設屏障。
    if (slot.status === 'complete') return next();

    const safe = !serial && isConcurrencySafe(request.tool, request.toolCall.name, safeNames);
    slot.status = 'running';
    slot.safe = safe;
    slot.entered.resolve();

    const signal = turnCancelSignalOf({
      configurable: request.runtime.configurable,
    });
    // 等前面那顆的時候不算在跑：前面那顆停在問人上時，這一批才交得出中斷（`human-input.ts` 的 `idle`）。讀不到服務的 loop 直接等。
    const human = humanInputOf({ configurable: request.runtime.configurable });
    const wait = <T>(promise: Promise<T>): Promise<T> =>
      human === undefined ? raceAbort(promise, signal) : human.idle(raceAbort(promise, signal));
    const settle = (outcome: Outcome): void => {
      slot.status = outcome;
      slot.settled.resolve(outcome);
      if (outcome === 'interrupted') record.interrupted = true;
      afterExit(key, record);
    };

    try {
      for (let before = 0; before < at; before += 1) {
        const earlier = record.slots[before] as Slot;
        if (earlier.status === 'complete') continue;
        await wait(earlier.entered.promise);
        // 兩顆都是 parallel：不用等。
        if (safe && earlier.safe === true) continue;
        const outcome = await wait(earlier.settled.promise);
        if (outcome === 'interrupted') {
          // 前面那顆中斷了：一起退出，不留任何寫入，resume 時重跑（見檔頭）。
          settle('interrupted');
          throw new GraphInterrupt([]);
        }
      }
    } catch (error) {
      if (isGraphBubbleUp(error)) throw error;
      // 其他例外（只有中止會走到）：放行，讓內層照它自己的規則處理中止。
    }

    try {
      const done = await recordWrites(configurable, next);
      if (ns !== undefined) record.done.set(ns, done);
      settle('complete');
      return done.result;
    } catch (error) {
      settle(isGraphBubbleUp(error) ? 'interrupted' : 'complete');
      throw error;
    }
  });
}

/** 等一個 promise，但中止訊號舉起來就放棄等（拋出去，由呼叫端放行）。 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
