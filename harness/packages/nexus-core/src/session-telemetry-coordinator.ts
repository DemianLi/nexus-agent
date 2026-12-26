/**
 * 遙測的**捕獲協調器**：把一份 {@link ./session-log.ts | SessionLog} 投影成
 * {@link ./session-telemetry.ts | SessionTelemetryRecord}，跑過脫敏折疊，交給後端。
 *
 * 形狀照 dsh 的 `SessionTelemetryCoordinator`
 * （`references/deepseek-harness/packages/session/session-telemetry/src/coordinator.ts`）：
 * 兩條捕獲路徑（live 跟著日誌走、on-demand 只在被要求時讀）、一個交付游標、
 * 每一步各自圍堵。
 *
 * **與 dsh 的差異：即時送刻意不轉送 agent 失敗。** dsh 的協調器在即時送模式下，除了跟著會話紀錄走，還多聽一個
 * agent 失敗事件並轉成一筆維運告警（`coordinator.ts:116-120`、`:218-237`）；這裡只跟著會話紀錄走，沒有那個監聽。
 * 理由：dsh 唯一出廠的遙測後端只用「回饋時才補送」，任何出廠組合都不送這一筆。重開條件見
 * [#435](https://github.com/DemianLi/nexus-agent/issues/435)。
 *
 * **每一步都圍堵，是因為捕獲跑在 agent loop 的熱路徑上。** 遙測是盡力而為的旁路，
 * 後端壞掉、脫敏規則拋錯，都只能換來一行 warn——**不能有能力扳倒 loop**。
 *
 * @see [#89](https://github.com/DemianLi/nexus-agent/issues/89)
 */

import { formatOrigin } from './plugin.js';
import { snapshotJsonValue } from './session-log.js';
import { SESSION_LOG_FORMAT_VERSION } from './session-store.js';
import type { StoredSessionHeader } from './session-store.js';
import type { SessionEvent, SessionLog } from './session-log.js';
import { isMirroredEvent } from './session-telemetry.js';
import { isTurnCloser } from './turn-fold.js';
import type {
  SessionTelemetryRecord,
  SessionTelemetryRedactRule,
  SessionTelemetrySeverity,
  SessionTelemetrySink,
} from './session-telemetry.js';
import type { NamedEntry } from './entries.js';

/** 捕獲是跟著日誌走，還是只在被要求時讀。 */
export type SessionTelemetryCapture = 'live' | 'on-demand';

/**
 * 這份日誌的 header 裡要當識別屬性送出去的兩格。**呼叫端建協調器時交進來，不在送的時候去問落盤**：遙測接得比落盤早，
 * 落盤也可以整個關掉。值要跟有落盤時 header 寫的一樣。
 */
export type SessionTelemetryHeader = Pick<StoredSessionHeader, 'cwd' | 'parentSession'>;

export interface SessionTelemetryCoordinatorOptions {
  /** 要鏡像的日誌。 */
  readonly log: SessionLog;
  /** 這一份的 header 事實。省略或缺格就不送那個屬性。 */
  readonly header?: SessionTelemetryHeader;
  /** 收記錄的後端。**這裡不擁有它**，除了關機時轉發 `shutdown()`。 */
  readonly sink: SessionTelemetrySink;
  /**
   * 目前掛著的脫敏規則，**每次捕獲時現讀**。
   *
   * 是 getter 而不是一份陣列，因為 dsh 的 waterfall 就是「用捕獲當下掛著的規則」——
   * on-demand 補送歷史時套的是**現在**的策略，不是事件發生當時的。省略即無規則，
   * 記錄原樣送出：**匯出的資料有多乾淨，取決於部署掛了什麼**，這一層自己不帶規則。
   */
  readonly rules?: () => readonly NamedEntry<SessionTelemetryRedactRule>[];
  /** 圍堵下來的失敗往哪裡講。省略即 `console.warn`。 */
  readonly warn?: (message: string) => void;
  /** 省略即 `live`。 */
  readonly capture?: SessionTelemetryCapture;
  /**
   * 從頭（`seq` 0）捕獲，連分叉繼承來的前綴一起。省略即從這一份自己的第一顆起：分叉來的從繼承標記那一顆起，
   * 其餘從頭。照 dsh 的 `includeHistory`（`packages/session/session-telemetry/src/coordinator.ts:150-155`，`687f282e`）；
   * dsh 出廠的 OTel 後端在 `feedback-only` 給 `true`（`session-telemetry-otel/src/index.ts:219-222`），我們的組裝點同樣。
   */
  readonly includeHistory?: boolean;
}

/**
 * 一份日誌一個。
 *
 * `live` 會在建構當下**補送日誌裡已經有的東西**再訂閱後續——協調器晚於日誌成立是常態
 * （日誌在 pump / CLI 起來時就建了），少補這一段就等於開頭那幾筆永遠不會出去。分叉來的日誌只補送
 * 繼承標記之後的（{@link SessionTelemetryCoordinatorOptions.includeHistory}）。
 */
export class SessionTelemetryCoordinator {
  readonly #log: SessionLog;
  readonly #header: SessionTelemetryHeader;
  readonly #sink: SessionTelemetrySink;
  readonly #rules: () => readonly NamedEntry<SessionTelemetryRedactRule>[];
  readonly #warn: (message: string) => void;
  readonly #capture: SessionTelemetryCapture;
  /**
   * 交付游標：**交出去過的最高 `seq`**。起點見建構子：從頭捕獲時是 `-1`，分叉來的是繼承標記的前一顆。
   *
   * 「交出去過」不是「送達了」——`emit()` 回來就算數，送達是後端 SDK 的事。被扣住的
   * 記錄（脫敏拋錯、後端拋錯）**不推進游標**，所以下一次 {@link captureNow} 會再試一遍。
   */
  #cursor: number;
  #unsubscribe: (() => void) | undefined;
  #disposed = false;

  constructor(options: SessionTelemetryCoordinatorOptions) {
    this.#log = options.log;
    this.#header = options.header ?? {};
    this.#sink = options.sink;
    this.#rules = options.rules ?? (() => []);
    this.#warn =
      options.warn ??
      ((message) => {
        console.warn(message);
      });
    this.#capture = options.capture ?? 'live';
    // 分叉來的從繼承標記那一顆起——前綴是來源會話的，標記是子會話自己的。續接回來的從這個起點重送一次：交付進度
    // 不落盤，上一個行程可能還沒送完就結束，從頭重送不會漏，重複的由收端依 `(session.id, event.seq)` 去重。
    const start = this.#log.inheritedEventCount;
    this.#cursor = options.includeHistory === true || start === 0 ? -1 : start - 1;
    if (this.#capture === 'live') {
      this.captureNow();
      this.#unsubscribe = this.#log.subscribe((event) => {
        this.#contain(() => {
          this.#captureEvent(event);
        });
      });
    }
  }

  /**
   * 把游標之後的日誌後綴補送出去，送到日誌尾。live 在建構時自己叫一次；on-demand 的呼叫端自己叫。
   *
   * **圍堵是逐筆的**：一筆被扣住不影響同一次補送裡的其他筆。
   */
  captureNow(): void {
    for (const event of this.#log.events) {
      if (event.seq <= this.#cursor) continue;
      this.#contain(() => {
        this.#captureEvent(event);
      });
    }
  }

  /**
   * 收掉：退訂、發一筆 `shutdown` 的 ops 記錄、轉發後端的 `shutdown()`。
   *
   * **on-demand 不發那筆 ops 記錄**，照 dsh（「on-demand capture creates no ops records」，
   * `packages/session/session-telemetry/src/index.ts` 的 `shutdown`）。`feedback-only` 就是跑在
   * on-demand 上的：發了的話，人一次回饋都沒送過，後端照樣每個會話收到一筆。
   *
   * 呼叫第二次是 no-op。後端 reject 只換來一行 warn——**盡力而為的旁路不該有讓應用程式
   * 關機失敗的權力**（dsh 同一條）。
   *
   * @returns 後端靜止（或關機失敗已被記下）之後 resolve。
   */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    // 先發 shutdown 標記再叫後端關機：這一筆必須排在後端排空之前進到隊列裡。
    if (this.#capture === 'live') {
      this.#contain(() => {
        this.#deliver(this.#redact(this.#shutdownRecord()));
      });
    }
    try {
      await this.#sink.shutdown();
    } catch (error: unknown) {
      this.#warn(`遙測：後端關機失敗——${String(error)}`);
    }
  }

  /** 投影一筆事件、脫敏、交出去，然後推進游標。 */
  #captureEvent(event: SessionEvent): void {
    // 不放行的種類（`isMirroredEvent`）：游標照推，不然下一次補送會一直回頭撈它。
    if (!isMirroredEvent(event)) {
      this.#cursor = event.seq;
      return;
    }
    const record = this.#redact({
      channel: 'ledger',
      time: event.time,
      severity: severityOf(event),
      attributes: {
        'session.id': this.#log.sessionId,
        // 正在跑的這一版，不是舊檔上寫的那個：續接舊格式會把它搬進目前版本的檔。只供收端辨認，不進去重鍵。
        'session.format_version': SESSION_LOG_FORMAT_VERSION,
        ...(this.#header.cwd !== undefined && { 'session.cwd': this.#header.cwd }),
        ...(this.#header.parentSession !== undefined && {
          'session.parent_id': this.#header.parentSession,
        }),
        'event.type': event.type,
        'event.seq': event.seq,
        // 分叉的切點：收端據此認出開頭那幾顆是繼承來的（dsh `identityOf`，`coordinator.ts:303`）。dsh 看 header 的
        // `isSeeded`；這裡看切點大於 0，兩者等價——切點是一顆 `turn/end` 之後的標記，至少是 1，落盤也核過帶標記的
        // 日誌必須標 `isSeeded`（`session-persistence.ts` 的 rootLineage）。
        ...(this.#log.inheritedEventCount > 0 && {
          'session.seed_length': this.#log.inheritedEventCount,
        }),
      },
      // **拷一份，不借用。** 借的話送出去的 body 就是正典日誌裡那個物件，脫敏規則或
      // 後端就地一改等於改寫歷史。今天那還會被 `deepFreeze` 擋成一個看不懂的失敗
      // （sloppy 模式無聲失效、strict 模式拋錯然後被記成「規則扣住了記錄」），明天多
      // 一種沒凍過的 body 就是真的共享可變交接。append 當下驗過純 JSON，所以這裡拷得動——
      // 拷法用日誌自己那支迭代快照，不用 `structuredClone`：後者是遞迴的，日誌收得下的深巢狀它兩千層上下就
      // `RangeError`，那一筆就被扣住。
      body: snapshotJsonValue(event.data, `遙測 ${event.type} 的 data`),
    });
    this.#deliver(record);
    this.#cursor = event.seq;
    // turn 的終結事件兼任 dsh 的 `session/flush`：語意一樣（turn 邊界），來源不同
    // （日誌事件本身，因為當時我們沒有事件匯流排可以另發一條；#1217 之後匯流排在了，事件表上也有了工具四事件，但沒有 turn 邊界的事件——那是 S3——這裡照舊）。
    //
    // **自己一格圍堵**：這一筆已經交出去、游標也推進了，flush 只是提示。跟捕獲共用同
    // 一格的話，一個會拋的 `flush()` 會讓 warn 說「捕獲步驟失敗」——而那筆其實成功了，
    // 訊息是這裡唯一的診斷，不能說謊。
    if (isTurnCloser(event)) {
      this.#contain(() => this.#sink.flush?.());
    }
  }

  /**
   * 依註冊順序折疊脫敏規則。沒有規則時原樣通過。
   *
   * 呼叫端都在 {@link #contain} 裡面，所以**一條規則拋錯 = 那一筆被扣住**（fail-closed），
   * 而不是外洩到 loop。錯誤訊息指名是哪一次掛載拋的——扣住一筆卻講不出是誰扣的，
   * 等於沒辦法 debug。
   */
  #redact(record: SessionTelemetryRecord): SessionTelemetryRecord {
    let current = record;
    for (const entry of this.#rules()) {
      try {
        current = entry.value(current);
      } catch (error: unknown) {
        throw new Error(
          `${formatOrigin(entry.origin)} 掛的脫敏規則拋了，這一筆記錄被扣住：${String(error)}`,
          { cause: error },
        );
      }
    }
    return current;
  }

  /** 交一筆給後端。 */
  #deliver(record: SessionTelemetryRecord): void {
    this.#sink.emit(record);
  }

  /** 這個會話的乾淨結束標記。ops channel，**沒有 `event.seq`**。 */
  #shutdownRecord(): SessionTelemetryRecord {
    return {
      channel: 'ops',
      time: Date.now(),
      severity: 'info',
      attributes: { 'telemetry.op': 'shutdown', 'session.id': this.#log.sessionId },
      body: { op: 'shutdown' },
    };
  }

  /** 跑一步捕獲，例外不外洩。 */
  #contain(step: () => void): void {
    try {
      step();
    } catch (error: unknown) {
      this.#warn(`遙測：捕獲步驟失敗——${String(error)}`);
    }
  }
}

/**
 * 事件自己的結果決定告警等級。
 *
 * 這裡刻意**不寫 exhaustive 的 assertNever**：後來加的事件種類預設是 `info`，它們的
 * 結果語意歸它們自己的擁有者，不歸這裡。dsh 同一條理由。
 */
function severityOf(event: SessionEvent): SessionTelemetrySeverity {
  // `tool/result` 那一格照 dsh 的 `severityOf`（`packages/session/session-telemetry/src/coordinator.ts:270`）。
  if (event.type === 'tool/result') return event.data.isError ? 'error' : 'info';
  return event.type === 'turn/failed' ? 'error' : 'info';
}
