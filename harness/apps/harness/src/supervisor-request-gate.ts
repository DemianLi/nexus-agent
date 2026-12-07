/**
 * per-thread 的對話行程用的**模型請求並行閘**：名額的計數與隊伍在監督行程（`harness/native/sandbox-spawner/src/supervisor/gate.rs`），
 * 這裡只經控制面（`conversation-control.ts`）取、還、取消。single 用行程內的 `RequestGate`（`request-gate.ts`），語意照它：
 *
 * - **上限由監督行程給**：控制面收到監督行程的 `hello`，帶的 `modelRequests` 交給 {@link SupervisorRequestGate.attach}。0（出廠不設上限）
 *   或還沒收到 `hello` 時 `acquire` 當場給、不送任何框；對話行程自己那份 `live-model` 的 `maxConcurrentRequests` 不看，免得兩邊讀到不同的設定。
 * - **FIFO、名額直接交給隊首、等太久的判定**都在監督行程。逾時回 `timed-out`，這裡拋 `LocalCapacityError`（碼 `LOCAL_CAPACITY`，訊息同 single），請求沒有送出；
 *   同一句寫一行 serve 日誌（`warn`）。
 * - **排隊者聽中止訊號**：等待中被中止，送 `cancel`、立刻以訊號的原因拒絕。`granted` 已經在路上的，監督行程把 `cancel` 當成還，這裡晚到的 `granted` 不理。
 * - **還名額只有一條路**：拿到的那個函式，冪等，送一次 `release`。
 * - **控制通道斷了（stdin EOF，監督行程在收這個行程）**：之後監督行程不會再回答。排著的與之後新來的，有中止訊號的等訊號、被中止時不再送 `cancel`（停機收尾會中止進行中的一輪，
 *   跟 single 停機時排著的請求一樣以那顆訊號的原因結束）；沒有訊號的當場以 `LocalCapacityError` 拒絕，請求不送出、不卡住收尾。不在本地放行：
 *   放行就不再是全機的數。
 *
 * @module
 */

import type { ConversationCommand, ConversationReport } from './supervisor-protocol.js';
import { LocalCapacityError, localCapacityMessage } from './request-gate.js';
import type { ModelRequestGate, ReleaseSlot } from './request-gate.js';

/** 這個閘送給監督行程的那三種回報。 */
export type GateReport = Extract<ConversationReport, { type: 'acquire' | 'release' | 'cancel' }>;

/** 監督行程回這個閘的那兩種命令。 */
export type GateCommand = Extract<ConversationCommand, { type: 'granted' | 'timed-out' }>;

interface Waiter {
  readonly grant: () => void;
  readonly timeOut: (message: string) => void;
  /** 控制通道斷了：沒有中止訊號的當場拒絕。回 `true` 是已經拒絕了。 */
  readonly orphan: () => boolean;
}

const noop: ReleaseSlot = () => {};

/** 控制通道斷了之後還在排、又沒有中止訊號的請求拋的那一句。 */
const CLOSED_MESSAGE =
  '模型請求沒有送出：監督行程正在收這個對話行程，不再給模型請求名額（全機的並行上限由監督行程數）。';

export class SupervisorRequestGate implements ModelRequestGate {
  readonly #warn: ((line: string) => void) | undefined;
  #send: ((report: GateReport) => void) | undefined;
  #limit = 0;
  #next = 0;
  #closed = false;
  readonly #waiting = new Map<number, Waiter>();

  /** @param warn - 排隊逾時時寫一行去哪裡（serve 日誌），同 `RequestGate` 的 `warn`。 */
  constructor(warn?: (line: string) => void) {
    this.#warn = warn;
  }

  /** 監督行程給的上限；0 是不限（含還沒收到 `hello`）。 */
  get limit(): number {
    return this.#limit;
  }

  /** 控制面收到監督行程的 `hello` 時叫：之後的框經 `send` 送出（排在 `hello` 之後）。 */
  attach(send: (report: GateReport) => void, modelRequests: number): void {
    this.#send = send;
    this.#limit = modelRequests;
  }

  acquire(signal?: AbortSignal): Promise<ReleaseSlot> {
    if (signal?.aborted === true) return Promise.reject(abortReason(signal));
    const send = this.#send;
    if (send === undefined || this.#limit === 0) return Promise.resolve(noop);
    if (this.#closed && signal === undefined) {
      return Promise.reject(new LocalCapacityError(CLOSED_MESSAGE));
    }
    this.#next = (this.#next + 1) >>> 0;
    const request = this.#next;
    return new Promise<ReleaseSlot>((resolve, reject) => {
      const leave = (): void => {
        this.#waiting.delete(request);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        leave();
        if (!this.#closed) send({ type: 'cancel', request });
        reject(abortReason(signal));
      };
      this.#waiting.set(request, {
        grant: () => {
          leave();
          resolve(this.#slot(send, request));
        },
        timeOut: (message) => {
          leave();
          this.#warn?.(`[模型請求] ${message}`);
          reject(new LocalCapacityError(message));
        },
        orphan: () => {
          if (signal !== undefined) return false;
          leave();
          reject(new LocalCapacityError(CLOSED_MESSAGE));
          return true;
        },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (!this.#closed) send({ type: 'acquire', request });
    });
  }

  /** 監督行程回的 `granted`、`timed-out`。不認得的號（已經取消的）不理。 */
  onCommand(command: GateCommand): void {
    const waiter = this.#waiting.get(command.request);
    if (waiter === undefined) return;
    if (command.type === 'granted') {
      waiter.grant();
      return;
    }
    waiter.timeOut(
      localCapacityMessage(command.waitedMs, command.limit, command.active, command.waiting),
    );
  }

  /** 控制通道斷了（stdin EOF 或框壞了）。見檔頭。 */
  close(): void {
    this.#closed = true;
    for (const waiter of [...this.#waiting.values()]) waiter.orphan();
  }

  #slot(send: (report: GateReport) => void, request: number): ReleaseSlot {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      send({ type: 'release', request });
    };
  }
}

/** 訊號的原因；沒有原因（理論上不會）就拋標準的 AbortError。同 `request-gate.ts`。 */
function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException('This operation was aborted', 'AbortError');
}
