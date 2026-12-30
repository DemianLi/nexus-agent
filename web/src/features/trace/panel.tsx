/**
 * 右側欄的「觀測」分頁（[#1033](https://github.com/DemianLi/nexus-agent/issues/1033)，殼與入口在 #1031、決定在
 * [#1017](https://github.com/DemianLi/nexus-agent/issues/1017)；第 1 版在 [#1034](https://github.com/DemianLi/nexus-agent/issues/1034)）：
 * 把對話一輪一組列出來：最新一輪在最上面展開，更早的每輪一列。
 *
 * **有軌跡投影時**（`features/trace/view.ts` 的結構化模式）輪界、模型呼叫段落、重試、重複呼叫提醒、時刻與耗時都讀它；**沒有時**
 * 退回第 0 版（只有順序）。兩種的限制清單不在畫面上，在 `docs/reference/usage-pages.md`；畫面只留結構
 * （沒有的值標「—」、更早的輪只剩摘要列）和必要的短句。投影的歸位在
 * `features/trace/view.ts`，這裡只畫。UI/UX 照 docs/development/web-ui.md §14.1：數值以 solid-glass 為準，
 * Libraries.dev 只當元件多樣性與交互模式的參考，不是照 dsh 的 `ui-trajectory` 畫時間線。
 *
 * - **畫面上的列數有上限**：只畫最新的 {@link TURN_PAGE} 組（由新到舊）、每組只畫最新的 `ROW_PAGE` 列（`groups.tsx`），更早的按「顯示更早的」再展開；窗口外的輪摘要（最多 200 列）收在
 *   一個摺起來的區塊、同樣分段。投影每顆事件整份換掉，所以列只放原始值（`features/trace/view.ts`），`memo` 才擋得住。
 * - **資料走可訂閱的 store**（`sources.conversation`），而且**只在看得見時訂閱**（`useVisibleSnapshot`）：分頁藏起來時
 *   不卸載（保住捲動位置與展開狀態），但串流的逐字片段不會讓它重算。
 * - **細節是展開的**：思考與壓縮本身就是一列可展開的元件（`ReasoningRow`、`CompactionRow`），直接當列用，不再包一層；
 *   工具列展開時才掛 `ToolCard`（沿用它的全部畫法，收著的列不付它的錢）。思考那列是 SG 的 `Reasoning`：點的地方
 *   只有字那麼寬、不撐滿整列，1024 以上是一行字高，1024 以下由覆寫檔第 63 條補到 44px。
 * - **375／768 單欄**：細節在列下面展開，不並排；觸控目標 44px（`min-h-11`）。串流中新增的列不做進場動效（spec §7）。
 * - **檔案分工**：這個檔只留「看這一輪」的定位、按需拉與分頁入口；畫面的零件各在自己的檔——`lines.tsx`（列的基本件）、
 *   `row.tsx`（一列）、`call.tsx`（模型呼叫列與請求快照）、`subagent.tsx`（子代理的呼叫結構）、`turn-head.tsx`（一輪的標頭）、
 *   `pull-control.tsx`（載入細節的鈕）、`groups.tsx`（一組與更早的摘要）、`overview-view.tsx`（下方「整條對話」那一行）、
 *   `timeline-view.tsx`（每組標頭下的執行時間線，段與泳道在 `timeline.ts`）。
 * - **「在對話中查看」**：能點開的列收在展開區、不能點開的列在右邊，捲到對話區那一則（`features/transcript/locate.ts`）；1024 以下由右側欄先收掉抽屜、
 *   再把焦點交給那一則（`right-sidebar.tsx`）。找不到時在那一列底下講原因。
 */

import { Activity } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, memo } from 'react';

import type { ConversationState } from '@nexus/wire';

import type { PanelBodyProps, TurnReveal } from '@/shared/right-sidebar/api';
import { Digests, TurnGroup, mainTurnSelector } from '@/features/trace/groups';
import { TRACE_PULL_FAILED_TEXT, TRACE_PULL_LOADING_TEXT } from '@/features/trace/pull-control';
import { SubagentSourceContext } from '@/features/trace/subagent';
import { Button } from '@/components/ui/button';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { focusLost, useFocusHandoff } from '@/shared/lib/use-focus-handoff';
import { useStableNames } from '@/features/tool';
import { useTrajectoryPull } from '@/features/trace/use-trajectory-pull';
import { useVisibleSnapshot } from '@/shared/lib/use-visible-snapshot';
import { TRACE_LOCATE_LOADING_TEXT } from '@/shared/right-sidebar/locate-text';
import {
  TRACE_TARGET_MISSING_TEXT,
  loadsThrough,
  traceModel,
  turnSeqOfMessage,
} from '@/features/trace/view';
import type { TraceRow } from '@/features/trace/view';
import { statusOf } from '@/features/trace/trajectory-pull';
import type { PullSnapshot, TrajectoryPuller } from '@/features/trace/trajectory-pull';
import { trajectoryOf } from '@/features/trace/trajectory-view';
import { EventsSection } from '@/features/trace/events';
import type { ThreadEventsSource } from '@/features/trace/events-source';
import { REVEAL_HIGHLIGHT_MS } from '@/features/trace/row-flash';
import { turnOpeners } from '@/features/trace/turn-prompts';
import { sessionOverviewOf } from '@/features/trace/overview';
import { OverviewView } from '@/features/trace/overview-view';

/** 面板還沒有資料可畫時的空狀態（SG `Empty`，#1690 T1）：只有標題。 */
export const TRACE_EMPTY_TEXT = '還沒有過程可看';

export const TRACE_LOCATED_TEXT = '已在對話裡定位';
/** 同一句要再唸一次時，清空到填回去之間隔多久（毫秒）。太短報讀器會當成沒變。 */
export const REANNOUNCE_MS = 100;
export const TRACE_REVEALED_TEXT = '已捲到那一輪';
export const TRACE_REVEAL_MISSING_TEXT = '觀測分頁已經沒有那一輪的資料';
/** 從回覆底下按「這一輪的過程」，那一則歸不進軌跡的輪（窗口之前、投影還沒跟上、或沒有軌跡投影）。 */
export const TRACE_REPLY_UNPLACED_TEXT = '這一則歸不到軌跡裡的輪';
/** 同上，但軌跡有更早輪的摘要：多半是那一輪太舊，只剩摘要，對不到是哪一輪。 */
export const TRACE_REPLY_OLDER_TEXT =
  '這一則回覆多半在軌跡窗口之前：更早的輪只剩摘要（下面「只有摘要」那一區），對不到是哪一輪。';
export { REVEAL_HIGHLIGHT_MS };

const noop = () => {};

/** 一次畫幾組；更早的按「顯示更早的」再展開。 */
export const TURN_PAGE = 12;

export const TRACE_MORE_TURNS_LABEL = '顯示更早的輪';

/** 焦點在面板裡就認那一格（上一輪的大標頭除外，它會換掉）；否則認視窗裡第一行。 */
function readingLine(pane: HTMLElement, previous: HTMLElement, key: string) {
  const focused = document.activeElement;
  const header = previous.querySelector('[data-testid="trace-turn-head"]');
  const inHeader = header?.contains(focused) === true;
  const top = pane.getBoundingClientRect().top;
  const line =
    focused instanceof HTMLElement && focused !== pane && pane.contains(focused) && !inHeader
      ? focused
      : ([
          ...pane.querySelectorAll<HTMLElement>(
            '[data-testid="trace-row"], [data-testid="trace-turn-head"], [data-testid="trace-digest"]',
          ),
        ].find((element) => element !== header && element.getBoundingClientRect().bottom > top) ??
        previous);
  return {
    line,
    top: line.getBoundingClientRect().top,
    ...(inHeader ? { heading: key } : {}),
  };
}

const Timeline = memo(function Timeline({
  state,
  locate,
  reveal,
  onRevealed,
  puller,
  pull,
  loadThrough,
  events,
}: {
  state: ConversationState;
  /** 原始事件與日誌下載；沒給就不畫事件區。 */
  events: ThreadEventsSource | undefined;
  locate: PanelBodyProps['locate'];
  /** 往前載到某一輪；沒給就是內文沒載入的呼叫不畫定位鈕。 */
  loadThrough: ((seq: number) => Promise<void>) | undefined;
  reveal: TurnReveal | undefined;
  onRevealed: (nonce: number) => void;
  /** 按需拉細節；沒給就只有推送的那幾輪。 */
  puller: TrajectoryPuller | undefined;
  pull: PullSnapshot | undefined;
}) {
  const pulled = pull?.turns;
  const view = useMemo(() => trajectoryOf(state), [state]);
  const model = useMemo(() => traceModel(state, pulled), [state, pulled]);
  const names = useStableNames(state.entries);
  const subagentSource = useMemo(() => ({ state, puller }), [state, puller]);
  const [missing, setMissing] = useState<string | undefined>(undefined);
  const [announced, setAnnounced] = useState('');
  // 找不到那一輪時，畫面上也要說（`announced` 只給讀屏）：不然看得見的人只看到側邊欄打開、什麼都沒標示。
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [shown, setShown] = useState(TURN_PAGE);
  const [revealedSeq, setRevealedSeq] = useState<number | undefined>(undefined);
  const [readyTurn, setReadyTurn] = useState<number | undefined>(undefined);
  // 「看這一輪」落在只有摘要的輪、或回覆歸不進軌跡時，先把那一輪的細節拉回來再定位：`loading` 期間不下結論，
  // `settled` 之後照拉不到的老辦法講；失敗的原因記在這裡，給標示用。
  const [pullNote, setPullNote] = useState<
    | {
        readonly nonce: number;
        readonly phase: 'loading' | 'settled';
        readonly failure?: string;
      }
    | undefined
  >(undefined);
  const section = useRef<HTMLElement>(null);
  const latestKey = model.turns.at(-1)?.key;
  const [seenLatest, setSeenLatest] = useState(latestKey);
  // 打開著的更早的組（鍵是組的 key）。最新一組永遠展開、不在這裡。
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const open = useCallback((key: string, next: boolean) => {
    setOpened((current) => {
      const updated = new Set(current);
      if (next) updated.add(key);
      else updated.delete(key);
      return updated;
    });
  }, []);
  // 讀者正在看的那一行在視窗裡的位置；新的一輪畫出來之後照它補回捲動量。瀏覽器的 scroll anchoring 在捲到最上面時
  // 不作用（Safari 沒有），所以自己補。`heading` 是焦點原本在上一輪大標頭上的那一組：標頭換掉了，焦點交給新的那一顆。
  const keep = useRef<
    { readonly line: HTMLElement; readonly top: number; readonly heading?: string } | undefined
  >(undefined);
  const spacer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const held = keep.current;
    const pane = section.current;
    keep.current = undefined;
    if (held === undefined || pane === null) return;
    const tail = spacer.current;
    if (held.line.isConnected && tail !== null) {
      const want = pane.scrollTop + held.line.getBoundingClientRect().top - held.top;
      // 內容比視窗短時捲不到那裡：尾端墊到夠長。
      const content = pane.scrollHeight - tail.offsetHeight;
      tail.style.height = `${Math.max(0, want + pane.clientHeight - content)}px`;
      pane.scrollTop = want;
    }
    if (held.heading !== undefined) {
      [...pane.querySelectorAll<HTMLElement>('[data-turn-key]')]
        .find((element) => element.dataset['turnKey'] === held.heading)
        ?.querySelector<HTMLElement>('[data-reveal-target]')
        ?.focus({ preventScroll: true });
    }
    requestAnimationFrame(() => {
      pane.style.overflowAnchor = '';
    });
  }, [latestKey]);
  // 新的一輪進來（在畫出來之前判斷，讀的是上一個畫面）：讀者停在最上面、焦點也不在上一輪裡，上一輪就收成一列；
  // 否則它維持展開。
  if (latestKey !== seenLatest) {
    setSeenLatest(latestKey);
    const before = model.turns.findIndex((turn) => turn.key === seenLatest);
    if (before >= 0 && seenLatest !== undefined) {
      const pane = section.current;
      const previous = [...(pane?.querySelectorAll<HTMLElement>('[data-turn-key]') ?? [])].find(
        (element) => element.dataset['turnKey'] === seenLatest,
      );
      const resting =
        (pane?.scrollTop ?? 0) <= 0 && previous?.contains(document.activeElement) !== true;
      if (!resting) open(seenLatest, true);
      if (!resting && pane !== null && previous !== undefined) {
        keep.current = readingLine(pane, previous, seenLatest);
        pane.style.overflowAnchor = 'none';
      }
      // 正在看的或自己打開的列，不能被新的一輪擠出畫面上限。
      if (!resting || opened.size > 0) {
        setShown((count) => count + model.turns.length - 1 - before);
      }
    }
  }
  // 回覆底下的「這一輪的過程」給的是訊息 id：先換成那一輪的 `seq`，換不出來（歸不進軌跡的輪）就講明白。
  const target = useMemo(() => {
    if (reveal === undefined) return undefined;
    if (reveal.seq !== undefined) return { nonce: reveal.nonce, seq: reveal.seq };
    const seq = turnSeqOfMessage(model, state.entries, reveal.messageId);
    return seq === undefined ? 'unplaced' : { nonce: reveal.nonce, seq };
  }, [reveal, model, state.entries]);
  const placed = target === undefined || target === 'unplaced' ? undefined : target;
  const revealIn =
    target === undefined
      ? undefined
      : target === 'unplaced'
        ? ('unplaced' as const)
        : model.turns.some((turn) => turn.seq === target.seq)
          ? ('turns' as const)
          : model.digests.some((digest) => digest.seq === target.seq)
            ? ('digests' as const)
            : ('missing' as const);
  const pullAnchor =
    puller === undefined || reveal === undefined || !model.structured
      ? undefined
      : (revealIn === 'digests' ||
            model.turns.some((turn) => turn.seq === placed?.seq && turn.summaryOnly)) &&
          placed !== undefined
        ? { seq: placed.seq }
        : revealIn === 'unplaced' && reveal.messageId !== undefined
          ? { messageId: reveal.messageId }
          : undefined;
  const pullHold =
    pullAnchor !== undefined &&
    reveal !== undefined &&
    !(pullNote?.nonce === reveal.nonce && pullNote.phase === 'settled');
  useEffect(() => {
    if (reveal === undefined || puller === undefined || pullAnchor === undefined) return;
    if (pullNote?.nonce === reveal.nonce) return;
    const { nonce } = reveal;
    setPullNote({ nonce, phase: 'loading' });
    void puller.pull(pullAnchor).then((outcome) => {
      setPullNote((current) =>
        current?.nonce === nonce
          ? {
              nonce,
              phase: 'settled',
              ...(outcome.ok || outcome.code === 'turn_not_found' || outcome.code === 'aborted'
                ? {}
                : { failure: outcome.message }),
            }
          : current,
      );
    });
  }, [reveal, puller, pullAnchor, pullNote]);
  // 「看這一輪」：第一段只動狀態——展開到那一組那一頁、或交給摘要區塊自己展開；第二段在畫出來之後才找元素、捲過去、
  // 把焦點放在標題。`readyTurn` 讓兩段落在同一個 commit。1024 以下兩個分頁在同一個抽屜裡，不收抽屜。
  useEffect(() => {
    if (reveal === undefined) return;
    if (pullHold) {
      setAnnounced(TRACE_PULL_LOADING_TEXT);
      setNotice(TRACE_PULL_LOADING_TEXT);
      return;
    }
    const failure = pullNote?.nonce === reveal.nonce ? pullNote.failure : undefined;
    if (revealIn === 'digests') {
      // 摘要列自己會捲過去、標示（`Digests`）；拉失敗就在上面講原因，不是靜靜退回摘要。
      const text = failure === undefined ? undefined : `${TRACE_PULL_FAILED_TEXT}${failure}`;
      setNotice(text);
      if (text !== undefined) setAnnounced(text);
    } else if (revealIn === 'turns' && placed !== undefined) {
      const text = failure === undefined ? undefined : `${TRACE_PULL_FAILED_TEXT}${failure}`;
      setNotice(text);
      if (text !== undefined) setAnnounced(text);
      const at = model.turns.findIndex((turn) => turn.seq === placed.seq);
      setShown((count) => Math.max(count, model.turns.length - at));
      const turn = model.turns[at];
      if (turn !== undefined && at < model.turns.length - 1) open(turn.key, true);
      setReadyTurn(reveal.nonce);
    } else if (revealIn === 'missing' || revealIn === 'unplaced') {
      const base =
        revealIn === 'missing'
          ? TRACE_REVEAL_MISSING_TEXT
          : model.structured && (model.digests.length > 0 || model.omitted > 0)
            ? TRACE_REPLY_OLDER_TEXT
            : TRACE_REPLY_UNPLACED_TEXT;
      const text = failure === undefined ? base : `${base}（${TRACE_PULL_FAILED_TEXT}${failure}）`;
      setAnnounced(text);
      setNotice(text);
      // 說明在最上面；面板可能停在很下面，捲回去才看得到。
      if (section.current !== null) section.current.scrollTop = 0;
      onRevealed(reveal.nonce);
    }
  }, [reveal, revealIn, placed, model, onRevealed, pullHold, pullNote, open]);
  useEffect(() => {
    if (placed === undefined || readyTurn !== placed.nonce) return;
    const group = section.current?.querySelector<HTMLElement>(mainTurnSelector(placed.seq));
    if (group === null || group === undefined) return;
    group.scrollIntoView({ block: 'start' });
    group.querySelector<HTMLElement>('[data-reveal-target]')?.focus({ preventScroll: true });
    setRevealedSeq(placed.seq);
    setAnnounced(TRACE_REVEALED_TEXT);
    onRevealed(placed.nonce);
  }, [placed, readyTurn, shown, opened, onRevealed]);
  const onDigestRevealed = useCallback(
    (nonce: number) => {
      if (placed !== undefined) setRevealedSeq(placed.seq);
      setAnnounced(TRACE_REVEALED_TEXT);
      onRevealed(nonce);
    },
    [placed, onRevealed],
  );
  // 標示只亮一下。
  useEffect(() => {
    if (revealedSeq === undefined) return;
    const timer = setTimeout(() => setRevealedSeq(undefined), REVEAL_HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [revealedSeq]);
  // 定位的結果也由下面那一格唸（#1290：列底下那句「不在目前載入的對話裡」只是畫面上的字，不再自己開一格 live region）。
  // 連按兩次同一個結果時句子沒變、DOM 沒變，報讀器不會再唸：先清空，隔一下再填回去。
  const relocate = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(relocate.current), []);
  const finishLocate = useCallback(
    (key: string, target: string | undefined) => {
      const found = target !== undefined && locate(target);
      setMissing(found ? undefined : key);
      clearTimeout(relocate.current);
      setAnnounced('');
      const text = found ? TRACE_LOCATED_TEXT : TRACE_TARGET_MISSING_TEXT;
      relocate.current = setTimeout(() => setAnnounced(text), REANNOUNCE_MS);
    },
    [locate],
  );
  // 目標還沒載入：先往前載到那一輪，**載完、畫出來之後**才定位。`await` 回來時對話區還沒重畫，當場找格子找不到，
  // 所以只記下要找哪一列，等模型重算過、那一列有了 `target` 再交給下面的 effect。同時只記一筆，後按的取代先按的。
  const [pending, setPending] = useState<
    { readonly key: string; readonly settled: boolean } | undefined
  >(undefined);
  // 按下去那一刻才查這一列在哪一輪：模型每一格串流都換，放進 `onLocate` 的依賴會讓每一列的 `memo` 擋不住。
  const modelRef = useRef(model);
  modelRef.current = model;
  const onLocate = useCallback(
    (row: TraceRow) => {
      if (row.target !== undefined) {
        setPending(undefined);
        finishLocate(row.key, row.target);
        return;
      }
      const seq = modelRef.current.turns.find((turn) =>
        turn.rows.some((candidate) => candidate.key === row.key),
      )?.seq;
      if (loadThrough === undefined || seq === undefined || !loadsThrough(row)) return;
      const { key } = row;
      setMissing(undefined);
      setPending({ key, settled: false });
      clearTimeout(relocate.current);
      setAnnounced(TRACE_LOCATE_LOADING_TEXT);
      void loadThrough(seq).then(() =>
        setPending((current) => (current?.key === key ? { key, settled: true } : current)),
      );
    },
    [finishLocate, loadThrough],
  );
  useEffect(() => {
    if (pending === undefined || !pending.settled) return;
    setPending(undefined);
    let target: string | undefined;
    for (const turn of model.turns) {
      const row = turn.rows.find((candidate) => candidate.key === pending.key);
      if (row !== undefined) {
        target = row.target;
        break;
      }
    }
    finishLocate(pending.key, target);
  }, [pending, model, finishLocate]);
  // 「載入這一輪的細節」拉完：焦點在鈕上、鈕跟著摘要收掉，就落在那一輪的標題（同「看這一輪」）。拉回來的輪排在較前面
  // （從摘要列拉的在最前面），可能在「顯示更早的輪」後面：先展開到那一組，畫出來之後再交。
  const handoff = useFocusHandoff<number>();
  const onPull = useMemo(
    () =>
      puller === undefined
        ? undefined
        : (seq: number) => {
            void puller.pull({ seq });
          },
    [puller],
  );
  const onArm = useCallback(
    (seq: number, button: HTMLElement) => handoff.arm(seq, button),
    [handoff],
  );
  useEffect(() => {
    const seq = handoff.pending();
    if (seq === undefined || pull === undefined || statusOf(pull, seq).kind === 'loading') return;
    const at = model.turns.findIndex((turn) => turn.seq === seq);
    const key = at >= 0 && at < model.turns.length - 1 ? model.turns[at]?.key : undefined;
    const closed = key !== undefined && !opened.has(key);
    if (at >= 0 && (model.turns.length - at > shown || closed) && focusLost()) {
      setShown((count) => Math.max(count, model.turns.length - at));
      if (key !== undefined) open(key, true);
      return;
    }
    const group = section.current?.querySelector<HTMLElement>(mainTurnSelector(seq));
    handoff.land(group?.querySelector<HTMLElement>('[data-reveal-target]') ?? section.current, {
      scroll: true,
    });
  }, [pull, model, shown, opened, open, handoff]);
  const statusFor = useMemo(
    () =>
      pull === undefined || puller === undefined ? undefined : (seq: number) => statusOf(pull, seq),
    [pull, puller],
  );
  const overview = useMemo(() => sessionOverviewOf(state.projections), [state.projections]);
  const hiddenTurns = Math.max(0, model.turns.length - shown);
  const turns = model.turns.slice(hiddenTurns).reverse();
  const openers = useMemo(() => turnOpeners(state), [state]);
  return (
    <SubagentSourceContext.Provider value={subagentSource}>
      <section
        ref={section}
        aria-label="對話的過程"
        className="relative min-h-0 flex-1 overflow-y-auto px-3 py-3"
        data-testid="right-sidebar-panel-trace"
        // 可捲動的區塊要能用鍵盤捲：進 Tab 順序（同計劃分頁，§8）。
        tabIndex={0}
      >
        {notice !== undefined && (
          <p
            // 讀屏已經從下面的 `role=status` 聽到同一句，這裡只給看得見的人。
            aria-hidden
            className="bg-muted mb-3 rounded-md px-3 py-2 text-tip"
            data-testid="trace-reveal-notice"
          >
            {notice}
          </p>
        )}
        {turns.map((turn, index) => {
          const opener = turn.seq === undefined ? undefined : openers.get(turn.seq);
          return (
            <TurnGroup
              key={turn.key}
              turn={turn}
              latest={index === 0}
              open={opened.has(turn.key)}
              firstOlder={index === 1}
              prompt={opener}
              onToggle={open}
              names={names}
              missing={missing}
              revealed={turn.seq !== undefined && turn.seq === revealedSeq}
              onLocate={onLocate}
              canLoadThrough={loadThrough !== undefined}
              pullStatus={
                turn.summaryOnly === true && turn.seq !== undefined
                  ? statusFor?.(turn.seq)
                  : undefined
              }
              onPull={onPull}
              onArm={onArm}
            />
          );
        })}
        {hiddenTurns > 0 && (
          <Button
            type="button"
            variant="ghost"
            className="mb-3 min-h-11 w-full text-ui lg:min-h-9"
            data-testid="trace-more-turns"
            onClick={() => setShown((count) => count + TURN_PAGE)}
          >
            {TRACE_MORE_TURNS_LABEL}（還有 {hiddenTurns} 組）
          </Button>
        )}
        {model.structured && (model.digests.length > 0 || model.omitted > 0) && (
          <Digests
            digests={model.digests}
            omitted={model.omitted}
            reveal={revealIn === 'digests' && !pullHold ? placed : undefined}
            statusOf={statusFor}
            onPull={onPull}
            onArm={onArm}
            revealedSeq={revealedSeq}
            onRevealed={onDigestRevealed}
          />
        )}
        {overview !== undefined && <OverviewView overview={overview} />}
        {events !== undefined && <EventsSection view={view} source={events} />}
        <div ref={spacer} aria-hidden />
        <p role="status" className="sr-only">
          {announced}
        </p>
      </section>
    </SubagentSourceContext.Provider>
  );
});

export function TraceBody({ visible, sources, locate, reveal, onRevealed }: PanelBodyProps) {
  const state = useVisibleSnapshot(sources.conversation, visible);
  const pull = useVisibleSnapshot(sources.trajectoryPull, visible);
  useTrajectoryPull(sources.trajectoryPull, state, visible);
  // 條目是空的、但軌跡投影已經有輪（內文沒載入）時照樣畫結構，不畫空狀態。
  const empty =
    state === undefined ||
    (state.entries.length === 0 &&
      (trajectoryOf(state)?.turns.length ?? 0) + (trajectoryOf(state)?.digests.length ?? 0) === 0);
  if (empty) {
    return (
      <Empty className="flex-1" data-testid="right-sidebar-panel-trace">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Activity aria-hidden />
          </EmptyMedia>
          <EmptyTitle>{TRACE_EMPTY_TEXT}</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <Timeline
      state={state}
      locate={locate}
      // 看不見時不消費：分頁選中之後才會有最新的快照可找。
      reveal={visible ? reveal : undefined}
      onRevealed={onRevealed ?? noop}
      puller={sources.trajectoryPull}
      pull={pull}
      loadThrough={sources.loadThrough}
      events={sources.threadEvents}
    />
  );
}
