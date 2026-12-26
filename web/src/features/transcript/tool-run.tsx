import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import type { ConversationEntry } from '@nexus/wire';

import { MessageScrollerItem } from '@/components/ui/message-scroller';
import { DiffStats, patchStats } from '@/components/ui/diff-view';
import { StepGroup, StepList, StepRow } from '@/components/ui/tool-steps';
import type { Step } from '@/components/ui/tool-steps';
import type { ToolRunItem } from '@/features/transcript/tool-runs';
import { toolRunSummary } from '@/features/transcript/tool-runs';
import { toolDiffView } from '@/shared/lib/tool-diff';
import { toolTitle } from '@/features/tool';

function useSameItems<T>(next: readonly T[]): readonly T[] {
  const [kept, setKept] = useState(next);
  if (kept.length !== next.length || kept.some((item, index) => item !== next[index]))
    setKept(next);
  return kept;
}

/**
 * 收起來的一段工具呼叫（[#1309](https://github.com/DemianLi/nexus-agent/issues/1309)）：SG 的 `StepGroup`（#1682，地圖 #1497 第 ④ 步）。
 * 收著是一列過去式的計數句「讀取了 7 個檔案、寫入了 1 個檔案」（[#3020](https://github.com/DemianLi/nexus-agent/issues/3020)），
 * 點開是每顆一列「已讀取 …」與夾在中間的思考，順序不變；再點一列才是那顆的參數、結果、diff。哪些收、哪些切開見
 * `features/transcript/tool-runs.ts`。
 *
 * - 收著那一列照 SG（按鈕帶 `aria-expanded`）。計數句後面接「活動用時」（#3926），是按鈕名稱的一部分，
 *   所以字面、報讀一致，不另給 `title`／`aria-label`；段收進來的都已完成，用時定了才畫，不會每秒變。
 *   不開 live region：段長大時列上的數字跟著變，不唸。
 * - **展開由呼叫端控制**（patch `0017`）：從觀測分頁「在對話裡定位」進來時要同步打開（`transcript.tsx` 的 `flushSync`）。
 *   SG 沒有展開動效，所以定位進來的那一次也不必另外關掉動畫。
 * - **打開後的列由這裡給**（patch `0018`，`StepList` 的 children 各包一格）：**每一則照樣是一格 `MessageScrollerItem`**
 *   （巢在這一格裡），捲動與「在對話裡定位」都用條目 id（`data-message-id`）找，收進來之後照樣找得到；思考列照樣夾在原位。
 * - `steps` 只給 SG 數顆數、判斷有沒有在跑、算合計：段裡只收完成的工具，所以一律 `done`；那一句由這裡給，不用 SG 的字。
 *   寫檔／改檔帶 `patch`（#1685 B），SG 把整段的 +N −M 加總畫在收著那一列。patch 是 `toolDiffView` 以條目為鍵記住的那一個，跟段裡那張工具卡同一個實例。
 * - **只有一顆的段不走 `StepGroup`**：SG 只有一步、沒在跑時退化成單獨一列，`children`、`trailing`、`open` 都不轉過去。
 *   這裡改用 `StepRow` 包 `StepList` 組出同一個樣子。
 * - 只有思考、沒有思考文字的那一步畫出空的 item，SG 包的那一格照樣有 padding：由覆寫檔第 66 條藏掉（vendor README 本地修改）。
 */
export function ToolRun({
  run,
  open,
  onOpenChange,
  renderEntry,
}: {
  run: ToolRunItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  renderEntry: (entry: ConversationEntry) => ReactNode;
}) {
  const tools = useSameItems(run.tools);
  const steps = useMemo(
    () =>
      tools.map((tool): Step => {
        const diff = toolDiffView(tool);
        return {
          id: tool.id,
          label: toolTitle(tool.name),
          status: 'done',
          ...(diff === undefined ? {} : { patch: diff.patch }),
        };
      }),
    [tools],
  );
  const summary = toolRunSummary(run);
  const items = run.entries.map((entry) => (
    <MessageScrollerItem key={entry.id} messageId={entry.id} className="empty:hidden">
      {renderEntry(entry)}
    </MessageScrollerItem>
  ));
  const only = steps.length === 1 ? steps[0] : undefined;
  return (
    <div data-testid="tool-run">
      {only === undefined ? (
        <StepGroup steps={steps} summary={summary} open={open} onOpenChange={onOpenChange}>
          {items}
        </StepGroup>
      ) : (
        <StepRow
          step={{ id: only.id, label: summary, status: 'done' }}
          open={open}
          onOpenChange={onOpenChange}
          trailing={only.patch !== undefined && <DiffStats {...patchStats(only.patch)} />}
        >
          <StepList steps={steps}>{items}</StepList>
        </StepRow>
      )}
    </div>
  );
}
