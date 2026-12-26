/**
 * 這一輪跑到哪了。
 *
 * **位置在輸入框（或待決面板）的上緣**（#3035 結論 D）：連線、拒絕、失敗、`/` 指令的話都在這一格。待決由面板名稱列講、
 * 就緒不必講，這兩種只給讀屏，`min-h-lh` 照樣佔一行：換狀態時這一格高度不變，它上面的待辦、佇列與對話捲動區不跟著跳。
 *
 * `awaiting-input` **不是結束**：基座在中斷時照樣發 `lifecycle completed / root`，
 * 折疊器因此不讓那顆把狀態翻回 idle。按鈕在換手層的面板上，這一行只說它在等人。
 *
 * **代理的現況只由它唸**（§8）：待決、串流、失敗都是這一格 `role="status"`。別處的 `role="status"` 只有 §8 例外清單上那兩格
 * （`styles/live-region.test.ts` 守著）。
 *
 * **執行中那一列是 SG 的 `TurnStatus`**（[#1684](https://github.com/DemianLi/nexus-agent/issues/1684)，地圖 #1497 第 ④ 步）：glyph 加
 * `.status-shimmer` 的字，外觀照 SG。live region 是包在外面的這一格 `<div role="status">`（vendor 的兩處
 * `role="status"` 由 patch `0023` 拿掉）。字固定「執行中…」，glyph 的樣子跟著這一刻在做什麼換（`features/status/turn-activity.ts`）：
 * 字在 live region 裡，跟著換就每換一次唸一次。glyph 是 `aria-hidden` 的裝飾；reduced-motion 下 glyph 停在起始姿勢、shimmer 停住，
 * 字照樣在。SG 的經過時間、token 數、可展開的 children 都不接（包裝層 `components/ui/turn-status.tsx` 型別上擋掉）。
 * 只換這一支：其他支的字級跟它不一樣（14px 對 12.5px），記在 #1688；高度由外層的 `min-h-lh` 對齊。
 *
 * **連線也由這一行講**（[#593](https://github.com/DemianLi/nexus-agent/issues/593)）：下行斷了寫在這裡，旁邊一顆
 * 「立刻重連」（停止自動重連時字由觸發點給，#2343）；接回來短暫寫「已重新連線」。
 * 按鈕放在 live region 外面，免得每次重唸都唸到它。
 *
 * **執行中帶經過時間**（[#1308](https://github.com/DemianLi/nexus-agent/issues/1308)）：從 server 記下的這一輪開始時刻起算
 * （`features/status/running-turn.ts`），用回應的 `Date` 標頭換算兩邊的時鐘差（`shared/connection/server-clock.ts`），所以重新整理不歸零。每秒跳，
 * **放在 live region 外面、而且 `aria-hidden`**：放裡面的話報讀器每秒重唸一次（所以不放進 TurnStatus 的 `trailing`：它也在
 * live region 裡）。只跟著「執行中」出現——停在核准點時這一格只給讀屏唸面板的 `aria-label`；核准後續接，時間從第一段接著算，含等人的那段
 * （同觀測分頁的牆鐘）。滿 1 秒才畫（照 SG）。
 */

import type { ConversationState } from '@nexus/wire';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { TurnStatus } from '@/components/ui/turn-status';
import { pendingAsker } from '@/features/approval';
import { pendingLabel } from '@/features/status/pending-label';
import { runningTurnStart } from '@/features/status/running-turn';
import { elapsedText } from '@/shared/lib/duration';
import { serverClock } from '@/shared/connection/server-clock';
import { RECONNECT_ACTION_LABEL } from '@/shared/connection/stream-halted';
import {
  STOPPED_STATUS_TEXT,
  TIMED_OUT_STATUS_TEXT,
  stoppedByTurnClock,
} from '@/shared/lib/stop-cause';
import { turnActivity } from '@/features/status/turn-activity';

/** 經過時間每隔多久重算一次。 */
export const ELAPSED_TICK_MS = 1000;

/** 這一輪跑了多久：起點與 server 現在的時刻都在 server 時鐘上；任一個答不出就不畫。 */
function RunningElapsed({ since }: { since: number | undefined }) {
  const [now, setNow] = useState(() => serverClock.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(serverClock.now()), ELAPSED_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  // 滿 1 秒才畫（照 SG `turn-status.tsx` 的 `elapsed >= 1`）：「0 秒」講的是一件還沒發生的事。
  if (since === undefined || now === undefined || now - since < 1000) return null;
  return (
    <span
      aria-hidden
      data-testid="running-elapsed"
      className="text-tip text-muted-foreground tabular-nums"
    >
      {elapsedText(now - since)}
    </span>
  );
}

/**
 * 連線一直等不到結果時那一句。分頁太多是推論（見 `shared/connection/livez-probe.ts`），所以寫「可能」，
 * 並講能做什麼。
 */
export const SLOW_CONNECT_TEXT =
  '連線比平常久。可能是這個瀏覽器開了太多 nexus-agent 分頁，關掉其他分頁試試。';

/**
 * 開線等了一下還沒好、又不在重接中時的狀態字。per-thread 行程模型下多半是伺服器在起這條對話的行程；
 * 字面不講行程，講使用者看得到的事。
 */
export const OPENING_TEXT = '正在開啟這條對話…';

/**
 * 斷線那一行怎麼講。`refusal` 是伺服器明說不收這條下行時給人看的話（thread 數滿了，[#1478](https://github.com/DemianLi/nexus-agent/issues/1478)），
 * 或停止自動重連時的那一句（看不懂的資料 [#1601](https://github.com/DemianLi/nexus-agent/issues/1601)、`StreamHaltedError` #2343）：
 * 不管之前連上過沒有都換成它，**不接 server 的原文**。前者背景的重試照舊；後者停了自動重連。兩種都留著按鈕。
 */
function lostText(
  reconnecting: { readonly wasConnected: boolean; readonly offline: boolean },
  connectionError: string | undefined,
  refusal: string | undefined,
  slowConnect: boolean,
): string {
  if (reconnecting.offline) return '網路離線：恢復之後會自動重新連線';
  if (refusal !== undefined) return refusal;
  if (slowConnect) return SLOW_CONNECT_TEXT;
  if (reconnecting.wasConnected) return '連線中斷，正在重新連線…';
  return `連不上 agent${connectionError === undefined ? '' : `：${connectionError}`}。正在重試…`;
}

export function StatusLine({
  state,
  connected,
  connectionError,
  refusal,
  commandError,
  slashError,
  slashNotice,
  reconnecting,
  slowConnect = false,
  opening = false,
  recovered = false,
  onReconnect,
}: {
  state: ConversationState;
  connected: boolean;
  connectionError?: string;
  /**
   * 下行被伺服器明說不收、或停止自動重連時給人看的話。斷著（thread 數滿了、看不懂的資料、`StreamHaltedError`）就取代斷線那一行（見 `lostText`）；
   * 不重試（子代理的會話，[#1708](https://github.com/DemianLi/nexus-agent/issues/1708)）就單獨一行，沒有「立刻重連」。
   */
  refusal?: string;
  /**
   * 下行斷了、等著重接：多半是自動重接，停止自動重連時只等人按（見 `useConversation` 的 `reconnecting`）。
   * `actionLabel` 是按鈕上的字，不在就是 {@link RECONNECT_ACTION_LABEL}。
   */
  reconnecting?: {
    readonly wasConnected: boolean;
    readonly offline: boolean;
    readonly actionLabel?: string;
  };
  /** 連線等太久、探測也逾時（#2250，見 `useConversation` 的 `slowConnect`）。 */
  slowConnect?: boolean;
  /**
   * 這次開線等了一下還沒好（見 `useConversation` 的 `opening`）。重接中不講，那時講的是斷線那一行；
   * 等太久（`slowConnect`）時講的是那一句。
   */
  opening?: boolean;
  /** 剛重新接上。 */
  recovered?: boolean;
  /** 按下斷線那一行旁邊的按鈕時叫（字見 `reconnecting.actionLabel`）。 */
  onReconnect?: () => void;
  commandError?: string;
  slashError?: string;
  slashNotice?: string;
}) {
  if (reconnecting !== undefined) {
    return (
      <div className="flex items-center gap-2">
        <p className="text-status-interrupted text-body" role="status">
          {lostText(reconnecting, connectionError, refusal, slowConnect)}
        </p>
        {onReconnect !== undefined && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-11 shrink-0 lg:h-8"
            onClick={onReconnect}
          >
            {reconnecting.actionLabel ?? RECONNECT_ACTION_LABEL}
          </Button>
        )}
      </div>
    );
  }
  if (refusal !== undefined) {
    return (
      <p className="text-status-interrupted text-body" role="status">
        {refusal}
      </p>
    );
  }
  if (connectionError !== undefined) {
    return (
      <p className="text-destructive text-body" role="status">
        連不上 agent：{connectionError}
      </p>
    );
  }
  if (!connected) {
    return (
      <p
        className={
          slowConnect ? 'text-status-interrupted text-body' : 'text-muted-foreground text-body'
        }
        role="status"
      >
        {slowConnect ? SLOW_CONNECT_TEXT : opening ? OPENING_TEXT : '連線中…'}
      </p>
    );
  }
  if (state.status === 'failed') {
    return (
      <p className="text-destructive text-body" role="status">
        這一輪失敗了：{state.error ?? '未指名的錯誤'}
      </p>
    );
  }
  if (commandError !== undefined) {
    // 上行拒絕是 200 ＋ error 封包。不說出來就等於把 server 端那幾道圍欄的理由吞掉。
    return (
      <p className="text-destructive text-body" role="status">
        這個動作沒送出去：{commandError}
      </p>
    );
  }
  if (slashError !== undefined) {
    // 命令自己失敗，或那一行不是認得的命令。**跟上面那條是兩件事**：那個是這條線
    // 拒絕發派，這個是發派成功之後命令講的話。
    return (
      <p className="text-destructive text-body" role="status">
        {slashError}
      </p>
    );
  }
  if (slashNotice !== undefined && state.status !== 'running') {
    // 命令的結果**由發派它的這一側直接呈現**，不進 transcript（命令不進模型）。
    // 下一輪一開跑就讓位——那時人要看的是那一輪。
    return (
      <p className="text-body" role="status">
        {slashNotice}
      </p>
    );
  }
  const pending = state.pendings[0];
  if (state.status === 'awaiting-input' && pending !== undefined) {
    // **唸的是換手層上那一個面板的 `aria-label`**（§8）：面板出現不另開 live region。看得到的由面板名稱列講，這裡只給讀屏；
    // 帶跨面板進度「（1／2）」——兩種中斷混著掛時，進度讓人知道後面還有幾個。
    return (
      <p className="text-body min-h-lh" role="status">
        <span className="sr-only">
          {pendingLabel(
            pending,
            { index: 0, total: state.pendings.length },
            pendingAsker(state, pending)?.label,
          )}
        </span>
      </p>
    );
  }
  if (state.status === 'running') {
    return (
      // `min-h-lh` 跟 `text-body` 放在同一層：1lh 就是 text-body 的行高（23px），跟其他支一樣高；不然 SG 那一列是 `h-5`（20px），
      // 就緒 → 執行中 → 等你回答時整條狀態列跳 3px（#1684 驗收 D5，PM 預先核准）。
      <div className="flex min-h-lh items-center gap-2 text-body">
        <div role="status">
          <TurnStatus activity={turnActivity(state)} label="執行中…" />
        </div>
        <RunningElapsed since={runningTurnStart(state)} />
      </div>
    );
  }
  if (recovered) {
    // 只蓋掉最後這一格（就緒／已停止）：接回來時要是正在跑、停在核准點或失敗了，人要看的是那個。
    return (
      <p className="text-muted-foreground text-body" role="status">
        已重新連線
      </p>
    );
  }
  return (
    <p className="text-muted-foreground text-body min-h-lh" role="status">
      {/* 已停止不是失敗（#276）：人按的、時間到停下的都不用紅字；兩種分開講（#1631）。就緒只給讀屏（#3035）。 */}
      {state.status === 'stopped' ? (
        stoppedByTurnClock(state.stopCause) ? (
          TIMED_OUT_STATUS_TEXT
        ) : (
          STOPPED_STATUS_TEXT
        )
      ) : (
        <span className="sr-only">就緒</span>
      )}
    </p>
  );
}
