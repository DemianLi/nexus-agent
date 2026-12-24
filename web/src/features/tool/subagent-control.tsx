/**
 * 對背景子代理說話、單獨停下它（[#869](https://github.com/DemianLi/nexus-agent/issues/869)，#737 卡 7 的 web 半邊 (c)(d)）。
 *
 * 子代理留在主對話裡，輸入框與停止鈕都放在**委派卡展開後**（不做進入子代理的獨立檢視）。送出走 wire 的
 * `subagentSend`，停止走 `subagentInterrupt`；兩個都**受理就回、不等那一輪跑完**，所以：
 *
 * - 送出之後沒有 frame 回來。畫面在卡內留一則「你：…」的本地回聲；重新整理後的回聲等歷史能讀
 *   子代理自己的日誌再接，這裡不另外存。
 * - **伺服器重開之後**：叫得醒的子代理在快照裡是閒著，送話就會把它從日誌接回來。接回期間快照算跑著（停止鈕按得到）；受理之後到快照翻成跑著之前，
 *   送出鈕維持「送出中…」；回「叫不醒」（`subagent_not_found`）就把這張卡當收線，回「叫醒失敗」（`unknown_error`）
 *   話留在輸入框裡可以再送。wire 沒有新欄位，全靠既有的快照與錯誤碼。
 * - 沒有提供者（單獨畫 Transcript 的測試）就不畫這一區。
 * - **按停後暫停著的話**：快照帶句數（`subagent/status` 的 `pending`）時寫一行，這個分頁送的最後那幾句回聲留著
 *   （留幾句看其中人說的 `pendingFromUser`）。重新整理後回聲沒了，那一行還在。
 * - **子代理自己的對話**：面板打開時用 `subagentHistory` 讀一次（只有歷史、沒有 live），折成獨立的對話畫在輸入框上方；
 *   狀態從跑著翻成閒著／收線時、送出之後各再讀一次，也可以手動重新讀。單則項目怎麼畫由外面給（`renderEntry`），這裡不 import
 *   對話列表，免得跟工具卡互相引用。
 *
 * 狀態與佔位字等文字判斷在 `features/tool/subagent-view.ts`。
 *
 * @module
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { FormEvent } from 'react';
import { RotateCw, Send, Square } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ConversationEntry, ConversationState, WireClient } from '@nexus/wire';

import { Surface } from '@/shared/blocks/surface';
import { Button } from '@/components/ui/button';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { StatusGlyph } from '@/components/ui/status-glyph';
import { disconnectedPlaceholder } from '@/shared/connection/stall';
import type { ConnectionStall } from '@/shared/connection/stall';
import {
  foldSubagentHistory,
  SUBAGENT_HISTORY_MAX_MESSAGES,
  unmatchedEchoes,
} from '@/features/tool/subagent-conversation';
import type { SubagentConversation } from '@/features/tool/subagent-conversation';
import {
  canSendToSubagent,
  canStopSubagent,
  SUBAGENT_STATE_LABEL,
  subagentPlaceholder,
  subagentRunState,
  subagentSendError,
} from '@/features/tool/subagent-view';
import type { SubagentRunState } from '@/features/tool/subagent-view';

type SubagentStatus = Readonly<Record<string, 'running' | 'idle'>> | null;

type PendingCounts = ConversationState['subagentPending'][string];

/** 送話的結果：成功，或一句講給人聽的失敗。 */
export type SubagentSendOutcome =
  { readonly ok: true } | { readonly ok: false; readonly message: string };

/** 讀回子代理自己的對話：成功，或一句話講為什麼讀不回來。 */
export type SubagentHistoryOutcome =
  | { readonly ok: true; readonly conversation: SubagentConversation }
  | { readonly ok: false; readonly message: string };

export interface SubagentControl {
  readonly connected: boolean;
  /** 沒連上、也不會自己接回的那兩種（`connectionStall`，#1876）：面板的灰字跟主對話送出框講同一句。 */
  readonly stall?: ConnectionStall | undefined;
  /** 單則項目怎麼畫（人話、回覆、工具卡）：跟主對話同一套，由外面給。 */
  readonly renderEntry: (entry: ConversationEntry) => ReactNode;
  history(runId: string): Promise<SubagentHistoryOutcome>;
  stateOf(runId: string): SubagentRunState;
  /** 暫停著還沒跑的句數；沒有是兩個 0。 */
  pendingOf(runId: string): PendingCounts;
  /** 這條對話裡人對它說過的話（本地回聲，依序）。 */
  echoesOf(runId: string): readonly string[];
  /** {@link echoesOf} 前面幾句已經寫進它的日誌。 */
  settledOf(runId: string): number;
  /** 主對話裡這個子代理還在執行中的那幾次工具呼叫，一次一個鑰匙。 */
  runningToolsOf(runId: string): readonly string[];
  send(runId: string, text: string): Promise<SubagentSendOutcome>;
  /** 回 `undefined` 是受理；失敗回一句話。 */
  interrupt(runId: string): Promise<string | undefined>;
}

export const SubagentControlContext = createContext<SubagentControl | null>(null);

const STOPPING_MAX_MS = 10_000;

/**
 * 對閒著的送話受理後，送出鈕「送出中…」最久撐多久。正常會在快照翻成跑著時就結束；沒翻（那一輪快到快照沒拍到、
 * 或卡住）就放手，不讓輸入框一直鎖著。
 */
const WAKING_MAX_MS = 10_000;

const NETWORK_FAILED = '沒送出去：連線出了問題，請再試一次。';

/**
 * 組出提供者要的東西。本地回聲放在這裡而不是卡片裡：卡片收合再展開會卸載，回聲不該跟著不見；換 thread 就清掉。
 */
export function useSubagentControl({
  client,
  threadId,
  status,
  pending,
  connected,
  stall,
  renderEntry,
  entries,
}: {
  readonly client: WireClient;
  readonly threadId: string;
  readonly status: SubagentStatus;
  readonly pending: ConversationState['subagentPending'];
  readonly connected: boolean;
  /** 必填：漏傳的話面板在停住、被拒時又會講「連線中…」。 */
  readonly stall: ConnectionStall | undefined;
  readonly renderEntry: (entry: ConversationEntry) => ReactNode;
  readonly entries: ConversationState['entries'];
}): SubagentControl {
  const [echoes, setEchoes] = useState<{
    readonly threadId: string;
    readonly byRun: ReadonlyMap<string, RunEchoes>;
  }>({ threadId, byRun: new Map() });
  const current = echoes.threadId === threadId ? echoes.byRun : EMPTY;
  const changeEchoes = useCallback(
    (runId: string, change: (run: RunEchoes) => RunEchoes) => {
      setEchoes((previous) => {
        const base = previous.threadId === threadId ? previous.byRun : EMPTY;
        return { threadId, byRun: new Map(base).set(runId, change(base.get(runId) ?? NO_ECHOES)) };
      });
    },
    [threadId],
  );
  // 送話回「叫不醒」（`subagent_not_found`）的編號：之後照收線畫。快照本來就不列它們，但「不在快照裡」跟
  // 「還沒收到快照」在快照遲到時分不開，所以記下來，跟回聲一樣換 thread 就清。
  const [gone, setGone] = useState<{
    readonly threadId: string;
    readonly runs: ReadonlySet<string>;
  }>({ threadId, runs: new Set() });
  const goneRuns = gone.threadId === threadId ? gone.runs : NO_RUNS;
  const running = useRunningSubagentTools(entries);

  // 回聲只管「還沒寫進日誌」的那幾句。子代理停下來時，除了快照說還暫停著的人話，送出的都領走、寫進日誌了；不收的話，
  // 對話長到它們掉出最近 40 則，回聲會永遠留在底下。放在這裡而不是面板：收合著的那段時間也要收。
  const seen = useRef({ status, pending, goneRuns });
  useEffect(() => {
    const before = seen.current;
    const now = { status, pending, goneRuns };
    seen.current = now;
    const stateIn = (at: typeof now, runId: string) =>
      at.goneRuns.has(runId) ? 'closed' : subagentRunState(at.status, runId);
    // 比值不比物件：別的子代理一變，整份快照就是新物件。
    const key = (at: typeof now, runId: string) =>
      `${stateIn(at, runId)} ${String(at.pending[runId]?.total)} ${String(at.pending[runId]?.fromUser)}`;
    setEchoes((previous) => {
      // 換了 thread：手上的回聲是另一條的，不拿這條的快照收。
      if (previous.threadId !== threadId) return previous;
      const settled = [...previous.byRun].flatMap(([runId, run]) => {
        if (canStopSubagent(stateIn(now, runId)) || key(before, runId) === key(now, runId))
          return [];
        const next = settle(run, now.pending[runId]?.fromUser ?? 0);
        return next === run ? [] : [[runId, next] as const];
      });
      return settled.length === 0
        ? previous
        : { ...previous, byRun: new Map([...previous.byRun, ...settled]) };
    });
  }, [threadId, status, pending, goneRuns]);

  const send = useCallback(
    async (runId: string, text: string): Promise<SubagentSendOutcome> => {
      // 送出時就佔好位置：「閒著、還有 1 句」可能比受理先到，那時要知道這一句排在最後。受理了才畫。
      const echo: Echo = { text, accepted: false };
      changeEchoes(runId, (run) => ({ ...run, sent: [...run.sent, echo] }));
      const drop = () =>
        changeEchoes(runId, (run) => ({ ...run, sent: run.sent.filter((one) => one !== echo) }));
      try {
        const result = await client.subagentSend(threadId, runId, text);
        if (result.type === 'error') {
          if (result.error === 'subagent_not_found') {
            setGone((previous) => ({
              threadId,
              runs: new Set([...(previous.threadId === threadId ? previous.runs : NO_RUNS), runId]),
            }));
          }
          drop();
          return { ok: false, message: subagentSendError(result.error, result.message) };
        }
      } catch {
        drop();
        return { ok: false, message: NETWORK_FAILED };
      }
      changeEchoes(runId, (run) => ({
        ...run,
        sent: run.sent.map((one) => (one === echo ? { text, accepted: true } : one)),
      }));
      return { ok: true };
    },
    [client, threadId, changeEchoes],
  );

  const interrupt = useCallback(
    async (runId: string): Promise<string | undefined> => {
      try {
        const result = await client.subagentInterrupt(threadId, runId);
        return result.type === 'error' ? `停止沒送出去：${result.message}` : undefined;
      } catch {
        return '停止沒送出去：連線出了問題，請再試一次。';
      }
    },
    [client, threadId],
  );

  const history = useCallback(
    async (runId: string): Promise<SubagentHistoryOutcome> => {
      try {
        const outcome = await client.subagentHistory(threadId, runId, {
          maxMessages: SUBAGENT_HISTORY_MAX_MESSAGES,
        });
        return outcome.kind === 'ok'
          ? { ok: true, conversation: foldSubagentHistory(outcome.result) }
          : { ok: false, message: outcome.message };
      } catch {
        return { ok: false, message: '連線出了問題' };
      }
    },
    [client, threadId],
  );

  return useMemo(
    () => ({
      connected,
      stall,
      renderEntry,
      history,
      stateOf: (runId) => (goneRuns.has(runId) ? 'closed' : subagentRunState(status, runId)),
      pendingOf: (runId) => (goneRuns.has(runId) ? NO_PENDING : (pending[runId] ?? NO_PENDING)),
      echoesOf: (runId) =>
        current.get(runId)?.sent.flatMap((echo) => (echo.accepted ? [echo.text] : [])) ?? NONE,
      settledOf: (runId) => current.get(runId)?.settled ?? 0,
      runningToolsOf: (runId) =>
        running.filter((tool) => tool.run === runId).map((tool) => tool.id),
      send,
      interrupt,
    }),
    [
      connected,
      stall,
      renderEntry,
      history,
      status,
      pending,
      goneRuns,
      current,
      send,
      interrupt,
      running,
    ],
  );
}

interface Echo {
  readonly text: string;
  readonly accepted: boolean;
}

/** 一個子代理的本地回聲：依送出順序的每一句，與前幾句已經寫進日誌（只增不減，收掉的不再冒出來）。 */
interface RunEchoes {
  readonly sent: readonly Echo[];
  readonly settled: number;
}

/** 收掉最後 `pausedFromUser` 句以外的；還沒受理的和它後面的不收。 */
function settle(run: RunEchoes, pausedFromUser: number): RunEchoes {
  const unaccepted = run.sent.findIndex((echo) => !echo.accepted);
  const settled = Math.max(
    run.settled,
    Math.min(unaccepted < 0 ? run.sent.length : unaccepted, run.sent.length - pausedFromUser),
  );
  return settled === run.settled ? run : { ...run, settled };
}

const EMPTY: ReadonlyMap<string, RunEchoes> = new Map();
const NO_ECHOES: RunEchoes = { sent: [], settled: 0 };
const NO_PENDING: PendingCounts = { total: 0, fromUser: 0 };
const NONE: readonly string[] = [];
const NO_RUNS: ReadonlySet<string> = new Set();

type RunningTool = { readonly id: string; readonly run: string };

function runningSubagentTools(entries: ConversationState['entries']): RunningTool[] {
  return entries.flatMap((entry) =>
    entry.kind === 'tool' && entry.status === 'running' && entry.runId !== undefined
      ? [{ id: `${entry.id}:${String(entry.reopenedAt ?? entry.startedAt)}`, run: entry.runId }]
      : [],
  );
}

function useRunningSubagentTools(entries: ConversationState['entries']): readonly RunningTool[] {
  const key = JSON.stringify(runningSubagentTools(entries));
  return useMemo(() => JSON.parse(key) as RunningTool[], [key]);
}

/** 委派卡標頭上的小狀態字（跑著／閒著／已收線）。沒有提供者或還不知道就不畫。 */
export function SubagentStateLabel({ runId }: { readonly runId: string }) {
  const label =
    SUBAGENT_STATE_LABEL[useContext(SubagentControlContext)?.stateOf(runId) ?? 'unknown'];
  if (label === undefined) return null;
  return (
    <span className="text-muted-foreground shrink-0 text-tip" data-subagent-state>
      {label}
    </span>
  );
}

export function SubagentPanel({ runId }: { readonly runId: string }) {
  const control = useContext(SubagentControlContext);
  if (control === null) return null;
  return <Panel key={runId} runId={runId} control={control} />;
}

function Panel({ runId, control }: { readonly runId: string; readonly control: SubagentControl }) {
  const state = control.stateOf(runId);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  // 對閒著的送話受理之後、快照翻成跑著之前鎖住送出。
  const [waking, setWaking] = useState(false);
  const [error, setError] = useState<string>();
  const [stopRequest, setStopRequest] = useState<{
    accepted: boolean;
    overdue: boolean;
    runningAtStop: readonly string[];
  }>();
  const stopping = stopRequest !== undefined && !stopRequest.overdue;
  // 冷的要接回來才受理：受理前按過停的那句不會起跑，受理後不必等它翻成跑著。
  const stoppedSinceSend = useRef(false);
  const stopAttempts = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!canStopSubagent(state)) {
      setStopRequest(undefined);
      return;
    }
    if (!stopping) return;
    const timer = setTimeout(
      () => setStopRequest((request) => request && { ...request, overdue: true }),
      STOPPING_MAX_MS,
    );
    return () => clearTimeout(timer);
  }, [stopping, state]);

  useEffect(() => {
    if (!waking) return;
    if (state === 'running' || state === 'closed') {
      setWaking(false);
      return;
    }
    const timer = setTimeout(() => setWaking(false), WAKING_MAX_MS);
    return () => clearTimeout(timer);
  }, [waking, state]);

  // 子代理自己的對話：打開讀一次；跑著翻成閒著或收線、送出之後各再讀一次（只有歷史，沒有 live）。
  const [tick, setTick] = useState(0);
  const history = useSubagentHistory(control.history, runId, tick);
  // 停下來就重讀：收掉的回聲（`useSubagentControl`）要在讀回來的歷史裡接得上。
  const paused = control.pendingOf(runId);
  const previous = useRef({ state, paused });
  useEffect(() => {
    const before = previous.current;
    previous.current = { state, paused };
    if (canStopSubagent(state)) return;
    // 句數變了也算停下來一次：跑一輪又停住的兩顆快照可能併成一次畫面更新，看不到中間的「跑著」。
    if (
      canStopSubagent(before.state) ||
      before.paused.total !== paused.total ||
      before.paused.fromUser !== paused.fromUser
    ) {
      setTick((value) => value + 1);
    }
  }, [state, paused.total, paused.fromUser]);
  const busy = sending || waking;

  const sendable = canSendToSubagent(state, control.connected);
  const placeholder = control.connected
    ? subagentPlaceholder(state)
    : disconnectedPlaceholder(control.stall);
  // 歷史已有的人話就不再畫回聲（重複）；還沒有的（送出到寫進日誌之間）留著。
  const settled = control.settledOf(runId);
  const echoes =
    history.conversation === undefined
      ? control.echoesOf(runId)
      : // 有暫停的人話時，收掉的那幾句也要先對掉歷史裡同字的，暫停的那句才不會被舊的消掉。沒有時不能這樣：舊的掉出最近那一頁後，
        // 會反過來吃掉新那一句的歷史，回聲跟歷史同時出現。
        paused.fromUser > 0
        ? unmatchedEchoes(control.echoesOf(runId), history.conversation.entries, settled)
        : unmatchedEchoes(control.echoesOf(runId).slice(settled), history.conversation.entries);

  const stopWaiting =
    stopRequest?.accepted === true &&
    stopRequest.overdue &&
    control.runningToolsOf(runId).some((id) => stopRequest.runningAtStop.includes(id));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const body = text.trim();
    if (body === '' || !sendable || busy) return;
    const wasIdle = state === 'idle';
    stoppedSinceSend.current = false;
    setSending(true);
    setError(undefined);
    void control.send(runId, body).then((outcome) => {
      if (!alive.current) return;
      setSending(false);
      if (outcome.ok) {
        setText('');
        setTick((value) => value + 1);
        if (wasIdle && !stoppedSinceSend.current) setWaking(true);
      } else setError(outcome.message);
    });
  };

  const stop = () => {
    stoppedSinceSend.current = true;
    const attempt = ++stopAttempts.current;
    setWaking(false);
    setStopRequest({
      accepted: false,
      overdue: false,
      runningAtStop: control.runningToolsOf(runId),
    });
    setError(undefined);
    void control.interrupt(runId).then((failure) => {
      if (!alive.current || attempt !== stopAttempts.current) return;
      if (failure === undefined) {
        setStopRequest((request) => request && { ...request, accepted: true });
        return;
      }
      setStopRequest(undefined);
      setError(failure);
    });
  };

  return (
    <div className="flex flex-col gap-2" data-subagent-panel={runId}>
      <div className="flex min-h-8 items-center gap-2">
        {/* 只在跑著時畫：glyph 講的是「這一輪正在跑」。wire 沒有子代理在做哪一類事，所以圖形固定。 */}
        {state === 'running' && <StatusGlyph activity="running" className="text-foreground/85" />}
        <span className="text-muted-foreground text-tip">子代理的對話</span>
        {history.loading && <span className="text-muted-foreground text-tip">讀取中…</span>}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="ml-auto max-lg:size-11 @max-xl/tool:size-11"
          aria-label="重新讀取子代理的對話"
          disabled={history.loading}
          onClick={() => setTick((value) => value + 1)}
        >
          <RotateCw aria-hidden />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="max-lg:h-11 @max-xl/tool:h-11"
          disabled={!canStopSubagent(state) || stopping}
          onClick={stop}
          aria-label="只停這個子代理"
        >
          <Square aria-hidden className="fill-current" />
          {stopping ? '停止中…' : '只停這個子代理'}
        </Button>
      </div>
      {/* 常駐、內容之後才填，報讀器才唸得到（`docs/web-ui.md` §8）。 */}
      <p
        aria-live="polite"
        className={stopWaiting ? 'text-muted-foreground text-right text-tip' : 'sr-only'}
        data-subagent-stop-wait
      >
        {stopWaiting ? '已要求停止，工具還在收尾' : null}
      </p>
      <Conversation
        history={history}
        closed={state === 'closed'}
        renderEntry={control.renderEntry}
        echoes={echoes}
      />
      {/* 常駐、內容之後才填，報讀器才唸得到（`docs/web-ui.md` §8）。 */}
      <p
        aria-live="polite"
        className={paused.total > 0 ? 'text-muted-foreground text-right text-tip' : 'sr-only'}
        data-subagent-pending
      >
        {paused.total > 0 ? `還有 ${paused.total} 句沒跑，下次送話時會先處理` : null}
      </p>
      {/* 「跳到最新」浮鈕會讓開這一列（#1295）。 */}
      <form onSubmit={submit} data-scroll-button-avoid="">
        <InputGroup className="h-auto lg:@xl/tool:h-9">
          <InputGroupInput
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              if (error !== undefined) setError(undefined);
            }}
            disabled={!sendable || busy}
            placeholder={placeholder}
            aria-label="對背景子代理說話"
            className="max-lg:h-11 @max-xl/tool:h-11"
          />
          <InputGroupAddon align="inline-end" className="max-lg:py-0 @max-xl/tool:py-0">
            <InputGroupButton
              type="submit"
              variant="default"
              className="max-lg:h-11 @max-xl/tool:h-11"
              disabled={!sendable || busy || text.trim() === ''}
              aria-label="送出給背景子代理"
            >
              <Send aria-hidden />
              {busy ? '送出中…' : '送出'}
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      </form>
      {error !== undefined && (
        <p role="alert" className="text-destructive text-tip" data-subagent-error>
          {error}
        </p>
      )}
    </div>
  );
}

interface HistoryView {
  /** 最近一次讀成功的；重讀失敗時還留著舊的。 */
  readonly conversation?: SubagentConversation;
  readonly loading: boolean;
  readonly error?: string;
}

/** 讀子代理的對話；`tick` 一變就重讀。後到的舊回應不覆蓋新的。 */
function useSubagentHistory(
  load: SubagentControl['history'],
  runId: string,
  tick: number,
): HistoryView {
  const [view, setView] = useState<HistoryView>({ loading: true });
  useEffect(() => {
    let live = true;
    setView((previous) => ({ ...previous, loading: true }));
    void load(runId).then((outcome) => {
      if (!live) return;
      setView((previous) =>
        outcome.ok
          ? { conversation: outcome.conversation, loading: false }
          : {
              ...(previous.conversation === undefined
                ? {}
                : { conversation: previous.conversation }),
              loading: false,
              error: outcome.message,
            },
      );
    });
    return () => {
      live = false;
    };
  }, [load, runId, tick]);
  return view;
}

const TASK_CAPTION = '派出的任務';

/** 子代理自己的對話與還沒寫進日誌的回聲，畫在 stage 底上；錯誤、項目、「更早的沒有載入」、回聲都沒有時不畫底。 */
function Conversation({
  history,
  closed,
  renderEntry,
  echoes,
}: {
  readonly history: HistoryView;
  readonly closed: boolean;
  readonly renderEntry: SubagentControl['renderEntry'];
  readonly echoes: readonly string[];
}) {
  const entries = history.conversation?.entries;
  // 只有讀到最開頭才知道第一則人話是派出的任務；前面還有更早的，第一則可能只是後來對它說的話。
  const fromStart = history.conversation?.hasMore === false;
  const scroller = useRef<HTMLDivElement>(null);
  // 新讀回來的接在尾巴：捲到底，看到最新的。
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
  }, [entries]);
  const hasEntries = entries !== undefined && entries.length > 0;
  const hasMore = history.conversation?.hasMore === true;
  const empty = history.error === undefined && !hasEntries && !hasMore && echoes.length === 0;
  return (
    <section aria-label="背景子代理的對話" data-subagent-conversation>
      {!empty && (
        <Surface tone="stage" className="flex flex-col gap-2 p-3">
          {history.error !== undefined && (
            <p
              className={closed ? 'text-muted-foreground text-tip' : 'text-destructive text-tip'}
              data-subagent-history-error
            >
              {closed ? '這個子代理的對話讀不到了。' : `子代理的對話讀不回來：${history.error}`}
            </p>
          )}
          {hasEntries && (
            <div ref={scroller} className="relative flex max-h-96 flex-col gap-3 overflow-y-auto">
              {entries.map((entry, index) => (
                <div key={entry.id} className="flex flex-col gap-1">
                  {fromStart && index === 0 && entry.kind === 'human' && (
                    <p className="text-muted-foreground text-right text-tip">{TASK_CAPTION}</p>
                  )}
                  {renderEntry(entry)}
                </div>
              ))}
            </div>
          )}
          {hasMore && (
            <p className="text-muted-foreground text-tip">
              只顯示最近 {SUBAGENT_HISTORY_MAX_MESSAGES} 則，更早的沒有載入。
            </p>
          )}
          {echoes.length > 0 && (
            <ul role="list" className="flex flex-col gap-1">
              {echoes.map((echo, index) => (
                <li
                  key={index}
                  data-subagent-echo
                  className="flex items-baseline gap-2 text-body [overflow-wrap:anywhere] whitespace-pre-wrap"
                >
                  <span className="text-muted-foreground shrink-0 text-tip">你：</span>
                  <span className="min-w-0 flex-1">{echo}</span>
                  <span className="text-muted-foreground shrink-0 text-tip">已送出</span>
                </li>
              ))}
            </ul>
          )}
        </Surface>
      )}
    </section>
  );
}
