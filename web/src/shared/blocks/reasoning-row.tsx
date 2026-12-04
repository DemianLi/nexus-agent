import { MarkdownText } from '@/shared/markdown/text';
import { Reasoning, REASONING_LABELS } from '@/components/ui/reasoning';

export function ReasoningIndicator() {
  return (
    <p className="text-muted-foreground text-tip" data-testid="reasoning-indicator">
      <span className="status-shimmer">{REASONING_LABELS.thinkingLabel}</span>
    </p>
  );
}

/**
 * 一則回覆的推理（[#527](https://github.com/DemianLi/nexus-agent/issues/527)），畫在泡泡上方、跟工具卡分開
 * （同 dsh 的 `ReasoningRow`）。**預設收合**：推理是旁白不是回覆，展開會把工具卡擠出畫面。
 *
 * 轉接層（#1683，地圖 #1497 第 ④ 步）：畫成 SG 的 `Reasoning`（原生 `<details>`／`<summary>`），外觀照 SG（#1468 Q8）。
 *
 * - 收合時只有標題，不摘要思考內容（[#3020](https://github.com/DemianLi/nexus-agent/issues/3020)）：「思考中」「思考了 N 秒」；
 *   算不出秒數的（`reasoningSeconds`）寫「思考過程」。
 * - 內文用正文的 `MarkdownText`（patch `0020` 讓 SG 收節點）。SG 的內文框是 `whitespace-pre-wrap`、會往下繼承，把 markdown 的軟換行
 *   變成硬換行，所以包一層 `whitespace-normal` 擋掉。內文照 SG 一直掛載，收著時也在 DOM 裡（#1683 PM 決定題 1；成本由驗收 E 量）。
 * - 名稱就是標題，展開與否由原生 `<summary>` 報。推理不進 polite 區唸（狀態列已經唸「執行中」）。
 * - 沒有展開動效，只有箭頭轉（同工具卡，規格 §7）；思考中的字用 SG 的 `.status-shimmer`。
 * - SG 的 `Reasoning` 不轉傳其他屬性，`data-testid` 只能放在外面那層。
 */
export function ReasoningRow({
  text,
  running,
  seconds,
}: {
  text: string;
  running: boolean;
  /** 想了幾秒（`reasoningSeconds`）；沒給就寫預設的「思考過程」。 */
  seconds?: number | undefined;
}) {
  return (
    <div data-testid="reasoning-row">
      <Reasoning
        thinking={running}
        {...(seconds === undefined ? {} : { label: `思考了 ${seconds} 秒` })}
      >
        <div className="whitespace-normal">
          <MarkdownText text={text} streaming={running} />
        </div>
      </Reasoning>
    </div>
  );
}
