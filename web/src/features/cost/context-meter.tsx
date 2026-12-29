import type { WireContextPressure } from '@nexus/wire';

import { ContextRing } from '@/components/ui/context-ring';
import { PopoverTitle } from '@/components/ui/popover';
import { CONTEXT_PART_TINT, ContextBar } from '@/features/cost/context-bar';
import {
  NOTE_NONE_ACTIVE,
  contextMeterLabel,
  contextMeterView,
} from '@/shared/lib/context-meter-view';

/**
 * 輸入框底列右邊的用量環（[#528](https://github.com/DemianLi/nexus-agent/issues/528) 的 Q3、Q5、Q6；#1591 換成 SG 的
 * `ContextRing`）：這條對話離自動摘要還有多遠。算法在 `shared/lib/context-meter-view.ts`。
 *
 * - **收著只剩一個環**（SG 的樣子），量的是最近的那道門檻。弧長只用來畫：`used = percent`、`window = 100`，所以弧長照
 *   nexus 無條件捨去的百分比走，SG 的 `Math.round` 不會出現在任何字或報讀裡。
 * - **色階照 SG**：70% 琥珀、90% destructive。SG 寫死的顏色在覆寫檔壓回 status token（README 本地修改第 37 條）。
 *   弧長的 500ms transition 在減少動態時直接跳到新值（第 38 條）。
 * - **點開是 popover**：手機上沒有 hover。明細整段是 nexus 的（patch `0008` 的 `children`），由上到下：「已使用」、主數字、
 *   比例條、組成三行、最近那道門檻。只列最近的那一道。沒有會觸發的門檻時主數字是「—」（收著的名稱仍是「約 0%」），
 *   最後一行改說不會自動壓縮對話。
 * - **報讀**：按鈕名稱是「對話用量：約 N%，點開看明細」（`0008` 的 `label`）。不掛 `role="status"`：代理的現況只由狀態列唸
 *   （§8），每次模型呼叫都唸一次太吵。比例條對報讀器隱藏，三行文字講同一件事。明細的名稱是欄位名那一行
 *   （Base UI 的 `Popover.Title` 自己接上 `aria-labelledby`）。
 * - **`hidden` 時不畫**：輸入框被核准或提問面板換掉時只是藏起來、不卸載，而明細 portal 在 body 上；SG 的 Popover 不受控，
 *   不畫就順便關掉了，不必再加 patch。
 */
export function ContextMeter({
  pressure,
  hidden = false,
}: {
  readonly pressure: WireContextPressure | null;
  /** 輸入框現在被換掉了。 */
  readonly hidden?: boolean;
}) {
  const view = contextMeterView(pressure);
  if (view === null || hidden) return null;
  const nearest = view.rows.find((row) => row.nearest);
  return (
    <span data-slot="context-meter" data-testid="context-meter">
      <ContextRing used={view.percent} window={100} label={contextMeterLabel(view)}>
        <div>
          <PopoverTitle className="text-muted-foreground text-tip font-normal">已使用</PopoverTitle>
          <p className="text-stat tabular-nums" data-testid="context-meter-percent">
            {nearest === undefined ? (
              '—'
            ) : (
              <>
                約 {view.percent}
                <span className="text-ui">%</span>
              </>
            )}
          </p>
        </div>
        {view.breakdown !== undefined && (
          <div className="flex flex-col gap-2" data-testid="context-meter-breakdown">
            {view.free !== undefined && (
              <ContextBar
                segments={[
                  ...view.breakdown.map((row) => ({
                    key: row.part,
                    tokens: row.tokens,
                    tint: CONTEXT_PART_TINT[row.part],
                  })),
                  { key: 'free', tokens: view.free, tint: 'bg-muted' },
                ]}
              />
            )}
            <ul role="list" className="text-ui">
              {view.breakdown.map((row) => (
                <li
                  key={row.part}
                  data-testid="context-meter-part"
                  data-part={row.part}
                  className="flex items-center gap-2 tabular-nums"
                >
                  {view.free !== undefined && (
                    <span
                      aria-hidden="true"
                      className={`size-2 shrink-0 rounded-xs ${CONTEXT_PART_TINT[row.part]}`}
                    />
                  )}
                  <span className="mr-auto">{row.label}</span>
                  <span>{row.text}</span>
                </li>
              ))}
            </ul>
            {view.breakdownNote !== undefined && (
              <p
                className="text-muted-foreground text-tip leading-relaxed"
                data-testid="context-meter-breakdown-note"
              >
                {view.breakdownNote}
              </p>
            )}
          </div>
        )}
        <p
          className="text-muted-foreground border-border flex flex-wrap justify-between gap-x-3 border-t pt-2 text-tip"
          data-testid="context-meter-limit"
        >
          {nearest === undefined ? (
            NOTE_NONE_ACTIVE
          ) : (
            <>
              <span>自動壓縮對話</span>
              {/* 單位留給成本分頁那一列；這裡一行放不下。 */}
              <span className="ml-auto tabular-nums">{nearest.text.replace(/ token$/, '')}</span>
            </>
          )}
        </p>
      </ContextRing>
    </span>
  );
}
