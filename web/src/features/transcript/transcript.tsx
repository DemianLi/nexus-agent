/**
 * 對話的呈現。
 *
 * 四種東西：使用者說的、模型說的、工具跑的、人在核准點上按的。**最後那一種只有
 * 本地記得**——下行不回聲決定。被拒的那顆呼叫線上有一張失敗的卡，但「是人按了拒絕」
 * 只有這一則說得出來，所以兩則並存（見 `@nexus/wire` 的 `DecisionEntry`）。
 *
 * 人答的問題也只有本地記得，但**不自成一則**：答案列在配到的那張提問卡上（`pairAnswers`，§4.3，#409）。
 *
 * 交付也不在原位畫：同一輪 `present` 成功交付的檔案收攏成一張卡，放在這一輪尾端（`transcriptItems`，#441）。
 *
 * 模型的推理畫在它那則回覆的泡泡上方，預設收合（`ReasoningRow`，#527）。
 *
 * 執行中與完成的工具畫成一列一句；連續完成的（連同夾在中間、只有思考的那幾步）收成一列，預設收合（`ToolRun`，#1309；
 * 收哪些見 `features/transcript/tool-runs.ts`）。
 *
 * 模型與工具都可能來自 subagent，
 * 而**歸屬是折疊器 join 出來的**——線上沒有 subagent 的名字，只有 namespace 樹
 * （見 `@nexus/wire` 的 `conversation.ts`）。join 不起來的時候它說「未歸屬」，
 * 這裡就照樣顯示未歸屬：**寧可說不知道，不要說錯**。
 *
 * 外殼是 shadcn `message-scroller`＋`message`／`bubble`（規格 §4.2 列 9–11）；助理回覆走自建 markdown
 * （`markdown-text.tsx`，#405），使用者說的照原文畫（人打的字不當 markdown 解）。
 */

import { Activity, ArrowDown, GitBranch, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { flushSync } from 'react-dom';

import type {
  AiEntry,
  AnswerEntry,
  ConversationEntry,
  ConversationState,
  SubagentMention,
  WireAttachmentRef,
  WireFeedbackItem,
  WireFeedbackRating,
} from '@nexus/wire';

import { DelegatedChip } from '@/shared/blocks/delegated-chip';
import { SentAttachments } from '@/features/attachments';
import { ReferencedText } from '@/features/transcript/session-reference';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { ChatBubble } from '@/shared/blocks/chat-bubble';
import { ChangesCard, type ChangesStores } from '@/features/changes';
import { CopyButton } from '@/shared/blocks/copy-button';
import { CompactionRow } from '@/shared/blocks/compaction-row';
import {
  DeliverablesCard,
  type DeliverableDownloader,
  transcriptItems,
} from '@/features/deliverable';
import {
  EarlierPager,
  earlierLoadedNotice,
  useEarlierAutoLoad,
} from '@/features/transcript/earlier-pager';
import type { EarlierHistory } from '@/features/transcript/earlier-pager';
import { MarkdownText } from '@/shared/markdown/text';
import { FigureCard, toolFigure } from '@/features/figure';
import { PlanToolCard } from '@/features/plan';
import { EXIT_PLAN_MODE } from '@/shared/connection/plan-document';
import { ReasoningIndicator, ReasoningRow } from '@/shared/blocks/reasoning-row';
import { ReasoningDisplayContext } from '@/features/transcript/reasoning-display';
import { useRightSidebar } from '@/shared/right-sidebar/context';
import {
  AttributionBadge,
  ToolCard,
  useStableNames,
  MAX_TOKENS_NOTICE,
  agentMessageCaption,
  subagentLabel,
} from '@/features/tool';
import { ToolRun } from '@/features/transcript/tool-run';
import { Button } from '@/components/ui/button';
import { Message, MessageContent, MessageFooter, MessageHeader } from '@/components/ui/message';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '@/components/ui/message-scroller';
import { mentionDisplayText } from '@/shared/lib/session-mention';
import { decisionText } from '@/features/approval';
import { groupToolRuns, isLineTool, toolRunOf } from '@/features/transcript/tool-runs';
import type { GroupedItem } from '@/features/transcript/tool-runs';
import { ReplayEndDivider, replayEndIndex } from '@/features/transcript/replay-end';
import type { ReplayEnd } from '@/features/transcript/replay-end';
import {
  markTranscriptItem,
  registerRunExpander,
  registerTranscriptScroller,
} from '@/features/transcript/locate';
import { FEEDBACK_COPY, isRatable } from '@/features/feedback';
import {
  FORK_LABEL,
  FORK_UNAVAILABLE_TEXT,
  forkUnavailable,
  hasForkButton,
  BLOCKED_HINT_TEXT,
} from '@/features/threads';
import { RetryNotice } from '@/features/transcript/retry-notice';
import { handOffFocus, useFocusHandoff } from '@/shared/lib/use-focus-handoff';
import { ScrollThumbGrip } from '@/features/transcript/scroll-thumb-grip';
import { useScrollButtonClearance } from '@/features/transcript/use-scroll-button-clearance';
import {
  STOPPED_FOOTER_TEXT,
  TIMED_OUT_FOOTER_TEXT,
  stoppedByTurnClock,
} from '@/shared/lib/stop-cause';
import {
  settledNoticeText,
  pendingAgentText,
  pendingSteers,
  pendingSteerText,
} from '@/features/queue';
import { pairAnswers } from '@/features/question';
import { cn } from '@/lib/utils';
import { reasoningRunning, reasoningMs, visibleReasoning } from '@/shared/blocks/reasoning-view';

/**
 * 評分按鈕要的東西（[#278](https://github.com/DemianLi/nexus-agent/issues/278)、
 * [#382](https://github.com/DemianLi/nexus-agent/issues/382)）。放哪幾則由折疊器的 `turnTail` 決定（見
 * `isRatable`），這裡只畫。
 */
export interface TranscriptFeedback {
  /** 訊息 id → 目前那一筆。 */
  readonly ratings: ReadonlyMap<string, WireFeedbackItem>;
  readonly busy: boolean;
  /** 讀回評分失敗了：按鈕旁邊講一句（dsh 的 `error.load`）。 */
  readonly loadFailed: boolean;
  /**
   * 這台伺服器不收評分：讚踩停用、旁邊講原因。**停用不藏**：讀回是第一次滑過才打的，藏起來的話按鈕會在指標底下消失。
   * 省略同 `false`。
   */
  readonly unsupported?: boolean;
  /** 第一次滑過或聚焦讚踩時讀回評分，照 dsh 的 `seed`。 */
  onSeed(): void;
  onRate(messageId: string, rating: WireFeedbackRating): void;
}

/** 讚踩鈕：停用時的外觀照 SG 按鈕的 `disabled:` 那組，改掛在 `data-disabled` 上（見 `RatingButtons`）。 */
const RATING_BUTTON_CLASS = 'size-7 data-disabled:pointer-events-none data-disabled:opacity-50';

const RATING_ACTIONS = [
  {
    value: 'positive',
    copy: FEEDBACK_COPY.like,
    activeCopy: FEEDBACK_COPY.likeActive,
    Icon: ThumbsUp,
  },
  {
    value: 'negative',
    copy: FEEDBACK_COPY.dislike,
    activeCopy: FEEDBACK_COPY.dislikeActive,
    Icon: ThumbsDown,
  },
] as const;

/**
 * 一則回覆底下的讚與踩。**已選的那顆實心、`aria-pressed`**，再點一次就是收回；另一顆開對話框
 * （照 dsh 的 `MessageFeedbackActions`）。
 *
 * 旁邊的「這一輪的過程」（#1031，#1017 Q3 ③）打開右側欄的觀測分頁、捲到這一則回覆所在的那一輪並標示（#1034，`revealReply`；
 * 那一輪不在軌跡窗口裡時分頁會講明白）。對每一則評得了的回覆都一樣，不只倒讚的。它跟著讚踩列
 * 一起出現，所以沒有評分外掛的部署、以及講到一半被停下來的那一輪（`isRatable` 為否）都看不到；沒有右側欄時不畫。
 */
function RatingButtons({
  messageId,
  feedback,
}: {
  messageId: string;
  feedback: TranscriptFeedback;
}) {
  const sidebar = useRightSidebar();
  const rating = feedback.ratings.get(messageId)?.rating;
  // 載入失敗那句掛在兩顆鈕的描述上（同 `plan/chip`），不開 live region：它是背景載入失敗，不是人剛做的事的結果。
  // 伺服器不收評分那句同一個做法，兩句不會同時出現。
  const noteId = useId();
  const unsupported = feedback.unsupported === true;
  const note = unsupported
    ? FEEDBACK_COPY.unsupported
    : feedback.loadFailed
      ? FEEDBACK_COPY.load
      : undefined;
  const describedBy = note === undefined ? undefined : noteId;
  // 停用用 `aria-disabled`（`focusableWhenDisabled`），不是原生 `disabled`：焦點停在鈕上時讀回才講不收，原生停用會把
  // 焦點丟回 body，掛在描述上的那句也唸不到（§8，同 composer 的 Pick）。SG 的停用外觀寫在 `disabled:` 上，對
  // `aria-disabled` 不生效，所以在這裡用 `data-disabled` 補同一組（vendor 不動）。
  const disabled = feedback.busy || unsupported;
  return (
    <div className="flex items-center gap-1" data-testid="rating-buttons">
      {RATING_ACTIONS.map(({ value, copy, activeCopy, Icon }) => {
        const label = rating === value ? activeCopy : copy;
        return (
          <Button
            key={value}
            type="button"
            variant="ghost"
            size="icon"
            className={RATING_BUTTON_CLASS}
            title={label}
            aria-label={label}
            aria-pressed={rating === value}
            aria-describedby={describedBy}
            disabled={disabled}
            focusableWhenDisabled
            onPointerEnter={feedback.onSeed}
            onFocus={feedback.onSeed}
            onClick={() => feedback.onRate(messageId, value)}
          >
            <Icon className={rating === value ? 'fill-current' : undefined} />
          </Button>
        );
      })}
      {sidebar !== undefined && (
        <Button
          type="button"
          variant="ghost"
          className="text-muted-foreground h-7 gap-1.5 px-2 text-ui"
          data-testid="turn-trace"
          onClick={(event) => sidebar.revealReply(messageId, event.currentTarget)}
        >
          <Activity aria-hidden className="size-3.5" />
          這一輪的過程
        </Button>
      )}
      {note !== undefined && (
        <span id={noteId} className="text-muted-foreground text-tip">
          {note}
        </span>
      )}
    </div>
  );
}

/**
 * 分支鈕要的東西（[#1581](https://github.com/DemianLi/nexus-agent/issues/1581)）。只有主對話給：背景子代理自己的對話也用
 * {@link Entry}，那邊不分叉。
 */
export interface TranscriptFork {
  /** 分叉送出去了、回應還沒到：所有分支鈕都按不了，免得連按分出兩條。 */
  readonly forking: boolean;
  onFork(messageId: string): void;
}

/**
 * 收尾那則回覆下面的「在新對話中分支」（dsh `MessageIconActions` 的 `onBranch`）。按不了照 dsh 用 `aria-disabled` 留著焦點，
 * 原因掛在描述上、tooltip 講同一句；這裡的停用寫法同 {@link RatingButtons}。
 */
function ForkButton({ entry, fork }: { entry: AiEntry; fork: TranscriptFork }) {
  const reasonId = useId();
  const unavailable = forkUnavailable(entry, {
    forking: fork.forking,
    failed: entry.turnFailed === true,
  });
  const reason = unavailable === undefined ? undefined : FORK_UNAVAILABLE_TEXT[unavailable];
  const messageId = entry.messageId;
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={RATING_BUTTON_CLASS}
        title={reason ?? FORK_LABEL}
        aria-label={FORK_LABEL}
        aria-describedby={reason === undefined ? undefined : reasonId}
        disabled={reason !== undefined}
        focusableWhenDisabled
        data-testid="fork-button"
        onClick={() => {
          if (reason === undefined && messageId !== undefined) fork.onFork(messageId);
        }}
      >
        <GitBranch />
      </Button>
      {reason !== undefined && (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
    </>
  );
}

/** 一則回覆的「複製回覆」：複製的是 markdown 原文，貼進信件或文件時格式還在。 */
function ReplyCopyButton({ text }: { text: string }) {
  return (
    <CopyButton
      text={text}
      label="複製回覆"
      copied={{ title: '已複製回覆' }}
      failed={{
        title: '沒辦法複製回覆',
        description: '瀏覽器不讓這個頁面寫剪貼簿，請手動選取文字。',
      }}
      className="size-7"
    />
  );
}

/** 決定紀錄（列 22）：置中的一顆 chip，不是對話的一則。 */
function Marker({ children, testId }: { children: string; testId: string }) {
  return (
    <div className="flex justify-center">
      <p
        className="text-muted-foreground bg-muted rounded-4xl px-3 py-1 text-tip"
        data-testid={testId}
      >
        {children}
      </p>
    </div>
  );
}

/** 單則項目的畫法。背景子代理自己的對話（`subagent-control.tsx`）也用它，所以兩邊長得一樣。 */
export function Entry({
  entry,
  feedback,
  fork,
  answer,
  subagentNames,
}: {
  entry: ConversationEntry;
  feedback?: TranscriptFeedback;
  /** 分支鈕；沒給就不畫。 */
  fork?: TranscriptFork;
  /** 配到這張提問卡的答案。 */
  answer?: AnswerEntry;
  /** 背景子代理的編號 → 名字（`features/tool/subagent-view.ts`）。 */
  subagentNames: ReadonlyMap<string, string>;
}) {
  const reasoningDisplay = useContext(ReasoningDisplayContext);
  if (entry.kind === 'human') {
    return (
      <Message align="end">
        <MessageContent>
          {/* 這一句帶的附件（#732）：標籤排在泡泡上方；只有附件、沒有字的那一句不畫空泡泡。模型已看不到的那幾件另有標記（#1270）。 */}
          <SentAttachments attachments={entry.attachments} omitted={entry.omittedAttachments} />
          {/* 這一句點名派的子代理（#328 第 2 項）：chip 在泡泡上方；`text` 不含點名字樣，標記從 `mention` 畫。 */}
          {entry.mention !== undefined && <DelegatedChip name={entry.mention.name} />}
          {entry.text.trim() !== '' && (
            <ChatBubble>
              <ReferencedText text={entry.text} references={entry.references} />
            </ChatBubble>
          )}
          {/* 被準入閘門擋下的那一句（封存的會話，#633）：泡泡照畫，底下一句中性的提示（不是錯誤、不畫紅）：話沒有送給模型。 */}
          {entry.blocked === true && (
            <MessageFooter className="px-0" data-testid="blocked-hint">
              {BLOCKED_HINT_TEXT}
            </MessageFooter>
          )}
        </MessageContent>
      </Message>
    );
  }

  if (entry.kind === 'decision') {
    return <Marker testId="decision-entry">{decisionText(entry)}</Marker>;
  }

  if (entry.kind === 'answer') {
    // 不自己畫：答案列在配到的那張提問卡上（`pairAnswers`，§4.3）。列表也不給它一格。
    return null;
  }

  if (entry.kind === 'deliverables' || entry.kind === 'workspace-changes') {
    // 不在原位畫：改動與交付收到這一輪尾端（`transcriptItems`，#441、#443）。
    return null;
  }

  if (entry.kind === 'notice') {
    // 折疊器長出來的「這一輪是被什麼叫醒的」：背景子代理結算的通知，不是人的話。id 跟排著時那一行同一個
    // （`inbox:<件 id>`），同一格換成正式的；歷史重播長出來的（`history-<seq>`）畫成同一個樣子。
    return <SettledNotice caption={settledNoticeText(entry.reason, entry.stopCause)} />;
  }

  if (entry.kind === 'agent-message') {
    // 背景子代理寫來的話：不是人的泡泡，也不是模型的回覆。寄件人從委派卡對回名字。
    return (
      <AgentMessageCard
        caption={agentMessageCaption(subagentLabel(subagentNames, entry.runId))}
        text={entry.text}
      />
    );
  }

  if (entry.kind === 'tool') {
    // 交出計劃的那一顆畫成計劃卡。
    if (entry.name === EXIT_PLAN_MODE) return <PlanToolCard entry={entry} />;
    const figure = toolFigure(entry);
    if (figure !== undefined) return <FigureCard figure={figure} />;
    return (
      <ToolCard
        entry={entry}
        line={isLineTool(entry)}
        subagentNames={subagentNames}
        {...(answer === undefined ? {} : { answer })}
      />
    );
  }

  if (entry.kind === 'compaction') {
    // 模型的歷史在這裡換成了摘要：落在觸發它的那則回覆之後，不取代被蓋掉的列。
    return <CompactionRow entry={entry} />;
  }

  // 到這裡只剩模型的回覆：線上的項目種類以後還會長，不認得的不畫，免得往下讀 `entry.text` 炸掉。
  if (entry.kind !== 'ai') return null;

  const reasoning = visibleReasoning(entry);
  // 正文只有空白也算空：模型呼叫工具前常先吐一段 `"\n\n"`，畫出來是一顆空泡泡（#527 驗收時量到）。
  const hasText = entry.text.trim() !== '';
  if (
    !hasText &&
    reasoning === undefined &&
    !entry.streaming &&
    entry.stopped !== true &&
    entry.maxTokens !== true &&
    entry.error === undefined
  ) {
    // 講完了、沒正文、沒推理、沒被打斷、沒出錯，沒有東西可畫；畫出來是一顆空泡泡。
    return null;
  }

  const indented = entry.attribution.kind !== 'root';
  // **有推理時，正文空就不畫泡泡**：只想、只呼叫工具的那幾步只剩推理列；串流中也一樣，推理列在長，
  // 就是模型在動的訊號，不必再疊一顆帶游標的空泡泡。沒有推理的照舊。
  // 撞到輸出上限而沒字的那則（只在寫工具參數時被切斷）只畫底下那行提示，不畫空泡泡。
  const bubble = hasText || (reasoning === undefined && entry.maxTokens !== true);
  // 複製鈕講完才有：串流中不畫，不是畫成透明——鍵盤會按得到。跟評分脫鉤，沒有評分外掛也在。
  const copyable = hasText && !entry.streaming;
  const ratable = feedback !== undefined && isRatable(entry);
  // 分支鈕跟評分脫鉤：沒有評分外掛的部署也有。
  const forkable = fork !== undefined && hasForkButton(entry);
  const reasoningNode =
    reasoning === undefined ? null : reasoningDisplay === 'full' ? (
      <ReasoningRow text={reasoning} running={reasoningRunning(entry)} ms={reasoningMs(entry)} />
    ) : reasoningRunning(entry) ? (
      <ReasoningIndicator />
    ) : null;
  const actions = copyable || ratable || forkable;
  const hasContent =
    reasoningNode !== null ||
    bubble ||
    actions ||
    entry.stopped === true ||
    entry.maxTokens === true ||
    entry.error !== undefined;
  if (!hasContent) return null;
  return (
    <Message
      align="start"
      className={indented ? 'border-border ml-4 border-l pl-3' : undefined}
      data-testid="ai-entry"
    >
      <MessageContent>
        {indented && (
          <MessageHeader className="px-0">
            <AttributionBadge attribution={entry.attribution} />
          </MessageHeader>
        )}
        {reasoningNode}
        {bubble && (
          <Bubble variant="ghost">
            <BubbleContent className="text-body">
              <MarkdownText
                text={entry.text}
                headingBase={1}
                streaming={entry.streaming}
                // 串流中只有游標在閃；狀態由狀態列講，這裡不唸（§8）。
                {...(entry.streaming
                  ? { caret: <span className="stream-caret" aria-hidden /> }
                  : {})}
              />
            </BubbleContent>
          </Bubble>
        )}
        {/* 講到一半被停下（#276）：人按的或時間到（#1631）。不是失敗，所以不用紅字。 */}
        {entry.stopped === true && (
          <MessageFooter className="px-0">
            {stoppedByTurnClock(entry.stopCause) ? TIMED_OUT_FOOTER_TEXT : STOPPED_FOOTER_TEXT}
          </MessageFooter>
        )}
        {/* 這一輪寫到輸出上限被切斷（#608）。同「已停止」：不是失敗，不用紅字。 */}
        {entry.maxTokens === true && (
          <MessageFooter className="px-0">{MAX_TOKENS_NOTICE}</MessageFooter>
        )}
        {entry.error !== undefined && <p className="text-destructive text-tip">{entry.error}</p>}
        {actions && (
          <div className="flex items-center gap-1">
            {copyable && <ReplyCopyButton text={entry.text} />}
            {forkable && <ForkButton entry={entry} fork={fork} />}
            {ratable && <RatingButtons messageId={entry.messageId} feedback={feedback} />}
          </div>
        )}
      </MessageContent>
    </Message>
  );
}

/**
 * 哪幾則（含等人處理的卡片）是**這一次看著它長出來的**：只有這些做進場動效（往上 8px，§7）、講完時唸一次（§8）。
 *
 * 不算的：第一次連上時已經在的（重播的歷史，而折疊器把歷史與 `connected` 在同一次 render 交出來，所以連上那一格
 * 看到的全算歷史）、連上前就在的、以及插在已知那幾則**前面**的（往回捲載入的更早歷史）。切換對話整個重掛，
 * 所以也不動。
 *
 * **要在常駐的元件裡呼叫**（`ConversationView`），不是在 `Transcript` 裡：對話還空著時畫的是 hero、`Transcript`
 * 還沒掛上，第一句話出現時它才掛——在它裡面判，第一句會被當成「連上時已經在的」。
 */
export function useFreshItems(ids: readonly string[], connected: boolean) {
  const fresh = useRef(new Map<string, boolean>());
  const settled = useRef(false);
  const live = connected && settled.current;
  let lastKnown = -1;
  ids.forEach((id, index) => {
    if (fresh.current.has(id)) lastKnown = index;
  });
  ids.forEach((id, index) => {
    if (!fresh.current.has(id)) fresh.current.set(id, live && index > lastKnown);
  });
  if (connected) settled.current = true;
  return (id: string) => fresh.current.get(id) === true;
}

/** 串流不逐字唸（`role="log"` 關掉 live），一則回覆講完時把全文丟進 polite 區唸一次（§8）。 */
function useFinishedReply(entries: readonly ConversationEntry[], isFresh: (id: string) => boolean) {
  const [announced, setAnnounced] = useState('');
  const done = useRef(new Set<string>());
  useEffect(() => {
    for (const entry of entries) {
      if (entry.kind !== 'ai' || entry.streaming || entry.text === '') continue;
      if (!isFresh(entry.id) || done.current.has(entry.id)) continue;
      done.current.add(entry.id);
      setAnnounced(entry.text);
    }
  }, [entries, isFresh]);
  return announced;
}

/**
 * 還沒被領走的插話：跟人的泡泡同一個樣子，淡一階，底下一句什麼時候送進模型（`pendingSteerText`）。被領走時
 * 同一格換成正式的泡泡，那一句跟著消失。
 */
function PendingSteerBubble({
  text,
  attachments,
  mention,
  caption,
}: {
  text: string;
  attachments: readonly WireAttachmentRef[] | undefined;
  mention: SubagentMention | undefined;
  caption: string;
}) {
  return (
    <Message align="end" data-pending-steer="">
      <MessageContent>
        {/* 帶的附件（#710）：跟領走後那則人的話同一個位置（泡泡上方），換成正式的時不跳位。 */}
        <SentAttachments attachments={attachments} />
        {mention !== undefined && <DelegatedChip name={mention.name} />}
        {text.trim() !== '' && (
          <ChatBubble className="opacity-70">{mentionDisplayText(text)}</ChatBubble>
        )}
        <MessageFooter className="px-0">{caption}</MessageFooter>
      </MessageContent>
    </Message>
  );
}

/**
 * 背景子代理結算通知那一行：**不是人的泡泡**（那是執行期的記帳，文字是給模型的英文），只有一行小字。
 * 排著的時候（`pending`）說什麼時候送進模型；被領走後折疊器長出 `notice`，同一格換成依原因（`reason`，#884）配的那一句，模型的回覆接在後面。
 */
function SettledNotice({ caption, pending }: { caption: string; pending?: boolean }) {
  return (
    <Message
      align="start"
      data-settled-notice=""
      {...(pending === true ? { 'data-pending-settled': '' } : {})}
    >
      <MessageContent>
        <MessageFooter className="px-0">{caption}</MessageFooter>
      </MessageContent>
    </Message>
  );
}

/**
 * 背景子代理寄來的話：一則引言式的小卡，上面一行「某某 說」，下面是它寫的話。**不是人的泡泡**（同一種泡泡但靠左，
 * 人的話靠右），也不是模型的回覆；文字是子代理寫的，原樣照畫，不解析。
 */
function AgentMessageCard({ caption, text }: { caption: string; text: string }) {
  return (
    <Message align="start" data-agent-message="">
      <MessageContent>
        <p className="text-muted-foreground px-1 pb-1 text-tip">{caption}</p>
        <ChatBubble align="start">{text}</ChatBubble>
      </MessageContent>
    </Message>
  );
}

/** JS 的捲動不看 CSS 的 reduced-motion，要自己讀（§7）。 */
function scrollBehavior(): ScrollBehavior {
  const reduce =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return reduce ? 'auto' : 'smooth';
}

/**
 * 把這個對話區的 `scrollToMessage` 登記給觀測分頁的「定位」（`features/transcript/locate.ts`）：右側欄不在
 * `MessageScrollerProvider` 裡，而串流中直接 `scrollIntoView` 靠近底部的目標，仍會被自動捲到底拉回去（`locate.ts` 檔頭）。
 * 不畫任何東西。
 */
function ScrollerRegistration() {
  const { scrollToMessage } = useMessageScroller();
  useEffect(
    () =>
      registerTranscriptScroller((id) =>
        scrollToMessage(id, { align: 'center', behavior: 'auto' }),
      ),
    [scrollToMessage],
  );
  return null;
}

/** 按了會捲動的鍵。 */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

/**
 * 指定的那一則第一次出現時捲過去並標示，不停在最新。不畫任何東西。
 *
 * 它可能晚一點才接上來（往前翻到一半失敗、再試一次）。那之前人已經自己捲過就不動，不搶他正在看的地方。
 */
function RevealWhenPresent({
  id,
  present,
  viewport,
}: {
  readonly id: string;
  readonly present: boolean;
  readonly viewport: RefObject<HTMLDivElement | null>;
}) {
  const { scrollToMessage } = useMessageScroller();
  const settled = useRef(false);
  useEffect(() => {
    const scroller = viewport.current?.parentElement;
    if (present || scroller === null || scroller === undefined) return;
    const listening = new AbortController();
    const scrolled = (): void => {
      settled.current = true;
      listening.abort();
    };
    const options = { signal: listening.signal, passive: true };
    scroller.addEventListener('wheel', scrolled, options);
    scroller.addEventListener('touchmove', scrolled, options);
    scroller.addEventListener('keydown', ({ key }) => SCROLL_KEYS.has(key) && scrolled(), options);
    // 捲軸、拖曳把手與「捲到最新」；點在訊息上不算。
    const pressed = ({ target }: Event) =>
      (target === viewport.current || !viewport.current?.contains(target as Node)) && scrolled();
    scroller.addEventListener('pointerdown', pressed, options);
    return () => listening.abort();
  }, [present, viewport]);
  useEffect(() => {
    if (!present || settled.current) return;
    settled.current = true;
    if (!scrollToMessage(id, { align: 'start', behavior: 'auto' })) return;
    const items = viewport.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [];
    const item = [...items].find((each) => each.dataset.messageId === id);
    if (item !== undefined) markTranscriptItem(item);
  }, [id, present, viewport, scrollToMessage]);
  return null;
}

const OUTLINE_WHEN_VIEWPORT_FOCUSED =
  'has-[>[data-slot=message-scroller-viewport]:focus-visible]:outline-2 has-[>[data-slot=message-scroller-viewport]:focus-visible]:-outline-offset-2 has-[>[data-slot=message-scroller-viewport]:focus-visible]:outline-ring has-[>[data-slot=message-scroller-viewport]:focus-visible]:outline-solid';

export function Transcript({
  state,
  isFresh,
  feedback,
  fork,
  earlier,
  changes,
  deliverableDownload,
  replay,
  head,
  reveal,
}: {
  state: ConversationState;
  /** 哪幾則是這一次看著它長出來的（`useFreshItems`，在常駐的元件裡算）。 */
  isFresh: (id: string) => boolean;
  feedback?: TranscriptFeedback;
  /** 分支鈕。沒給就不畫。 */
  fork?: TranscriptFork;
  /** 往前翻（`earlier-pager.tsx`）。沒給就沒有按鈕、也不自動載入。 */
  earlier?: EarlierHistory;
  /** 改動的摘要與比較從哪裡讀。沒給就不畫改動卡。 */
  changes?: ChangesStores;
  /**
   * 交付檔的下載（#452 第三刀）。沒給就不畫下載鈕——**但交付卡照畫**，它其餘的部分（檔名、說明、複製路徑）
   * 不需要讀檔。預覽鈕看有沒有右側欄。這一點跟改動卡相反：那一張沒有摘要就整張沒有內容。
   */
  deliverableDownload?: DeliverableDownloader;
  /** 重播結尾那條線（`replay-end.tsx`）：重播了哪幾則、畫哪一種。沒給就不畫。 */
  replay?: { readonly ids: ReadonlySet<string>; readonly end: ReplayEnd };
  /** 排在所有訊息前面的那一格（第一頁歷史拿不回來的那一句）。 */
  head?: ReactNode;
  /**
   * 停在這一則，不停在最新；晚一點才接上來的，出現時再捲過去。唯讀檢視用：它蓋在對話頁上面，兩個對話區同時掛著，所以給了這一格的不登記定位
   * （`features/transcript/locate.ts` 只認一個對話區）。
   */
  reveal?: string;
}) {
  const answers = useMemo(() => pairAnswers(state.entries), [state.entries]);
  // 串流中 `entries` 每一格都換；名字表內容沒變就回同一份，工具卡的 memo（`toStep` 裡的 diff、讀檔、搜尋）才擋得住。
  const names = useStableNames(state.entries);
  // 收起來的工具呼叫哪幾段打開了：預設收合、不跨重新整理。
  const [openRuns, setOpenRuns] = useState<ReadonlySet<string>>(new Set());
  const grouped = useMemo(() => groupToolRuns(transcriptItems(state.entries)), [state.entries]);
  // 定位時（使用者按下去的那一刻）要讀到最新的分組，登記一次就好，所以走 ref。
  const groupedRef = useRef(grouped);
  useEffect(() => {
    groupedRef.current = grouped;
  }, [grouped]);
  const locatable = reveal === undefined;
  useEffect(() => {
    if (!locatable) return;
    return registerRunExpander((entryId) => {
      const run = toolRunOf(groupedRef.current, entryId);
      if (run === undefined) return false;
      // 同步畫出來：定位接著就要找那一格、量它的位置。
      flushSync(() => setOpenRuns((current) => new Set(current).add(run)));
      return true;
    });
  }, [locatable]);
  const renderEntry = (entry: ConversationEntry) => {
    const answer = answers.get(entry.id);
    return (
      <Entry
        entry={entry}
        subagentNames={names}
        {...(feedback === undefined ? {} : { feedback })}
        {...(fork === undefined ? {} : { fork })}
        {...(answer === undefined ? {} : { answer })}
      />
    );
  };
  function transcriptNode(item: GroupedItem): { id: string; node: ReactNode }[] {
    if (item.kind === 'tool-run') {
      return [
        {
          id: item.id,
          node: (
            <ToolRun
              run={item}
              open={openRuns.has(item.id)}
              onOpenChange={(open) =>
                setOpenRuns((current) => {
                  const next = new Set(current);
                  if (open) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                })
              }
              renderEntry={renderEntry}
            />
          ),
        },
      ];
    }
    if (item.kind === 'changes') {
      return changes === undefined
        ? []
        : [{ id: item.id, node: <ChangesCard seq={item.seq} changes={changes} /> }];
    }
    if (item.kind === 'deliverables') {
      return [
        {
          id: item.id,
          node: <DeliverablesCard files={item.files} download={deliverableDownload} />,
        },
      ];
    }
    return [{ id: item.entry.id, node: renderEntry(item.entry) }];
  }
  const dividerAfter = replay === undefined ? undefined : replayEndIndex(grouped, replay.ids);
  const items: { id: string; node: ReactNode }[] =
    head === undefined ? [] : [{ id: 'transcript-head', node: head }];
  grouped.forEach((item, index) => {
    items.push(...transcriptNode(item));
    if (index === dividerAfter && replay !== undefined)
      items.push({ id: 'replay-end', node: <ReplayEndDivider end={replay.end} /> });
  });
  // 串流中段出錯、正在等著整次重打：接在這一輪的最後，下一則回覆一開始就收掉（折疊器清成 `null`）。
  if (state.retry !== null) {
    items.push({ id: 'llm-retry', node: <RetryNotice retry={state.retry} /> });
  }
  // 還沒被領走的插話接在最後：鍵跟領走後那則人的話同一個，換成正式的是同一格換內容。
  for (const steer of pendingSteers(state)) {
    items.push({
      id: steer.key,
      node:
        steer.agentText !== undefined ? (
          <SettledNotice pending caption={pendingAgentText(steer.agentText, state.status)} />
        ) : (
          <PendingSteerBubble
            text={steer.text}
            attachments={steer.attachments}
            mention={steer.mention}
            caption={pendingSteerText(state.status)}
          />
        ),
    });
  }
  const announced = useFinishedReply(state.entries, isFresh);
  const autoLoad = useEarlierAutoLoad(earlier);
  const viewport = useRef<HTMLDivElement>(null);
  useScrollButtonClearance(viewport);
  // 按往前翻讀完：最後一頁的鈕收掉、焦點掉了，就落在對話的 viewport（region「對話訊息」）；鈕還在就不動。
  const handoff = useFocusHandoff<true>();
  const loadingEarlier = earlier?.loading === true;
  useEffect(() => {
    if (!loadingEarlier && handoff.pending() !== undefined) handoff.land(viewport.current);
  }, [loadingEarlier, handoff]);

  return (
    <MessageScrollerProvider autoScroll={reveal === undefined}>
      {reveal === undefined ? (
        <ScrollerRegistration />
      ) : (
        <RevealWhenPresent
          id={reveal}
          present={items.some(({ id }) => id === reveal)}
          viewport={viewport}
        />
      )}
      <MessageScroller className={cn('min-h-0 flex-1', OUTLINE_WHEN_VIEWPORT_FOCUSED)}>
        <MessageScrollerViewport
          ref={viewport}
          aria-label="對話訊息"
          data-focus="custom"
          className="outline-none"
          preserveScrollOnPrepend
          {...autoLoad}
        >
          {/* 在 content 外面，prepend 保位才動得了手（見 `earlier-pager.tsx`）。 */}
          {earlier?.hasMore === true && (
            <EarlierPager earlier={earlier} onArm={(button) => handoff.arm(true, button)} />
          )}
          <MessageScrollerContent
            aria-live="off"
            className="mx-auto w-full max-w-2xl gap-4 px-6 pt-4 pb-10"
          >
            {items.map((item) => (
              <MessageScrollerItem
                key={item.id}
                messageId={item.id}
                // 卡片可能什麼都不畫（改動摘要 404，#443）：空的那一格不佔列表的間距。
                className={isFresh(item.id) ? 'motion-rise-in empty:hidden' : 'empty:hidden'}
              >
                {item.node}
              </MessageScrollerItem>
            ))}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <ScrollThumbGrip viewport={viewport} />
        {/* 壓到對話裡的輸入區（子代理面板）就藏起來（#1295，`use-scroll-button-clearance.ts`）。 */}
        <MessageScrollerButton
          className="size-11 data-[obscuring]:invisible lg:size-7"
          behavior={scrollBehavior()}
          // 按下後 primitive 把鈕 `blur()`、接著 `inert`：焦點本來會掉到 body，交給對話的捲動區。
          onClick={(event) => handOffFocus(event.currentTarget, viewport.current)}
        >
          <ArrowDown />
          <span className="sr-only">捲到最新的訊息</span>
        </MessageScrollerButton>
      </MessageScroller>
      <p aria-live="polite" className="sr-only">
        {announced}
      </p>
      {/* 另一格：跟「回覆完成」那一句分開，互不蓋掉。按鈕翻到底收掉之後這一格還在，最後一頁也唸得到。 */}
      <p aria-live="polite" className="sr-only" data-testid="earlier-notice">
        {earlierLoadedNotice(earlier?.loaded)}
      </p>
    </MessageScrollerProvider>
  );
}
