/**
 * 前台的 wire handler（設計 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/supervisor-1947-design-2026-11-03.md §三-3、§四）：
 * 包住前台自己那一支 `wire-handler.ts`，**指名一條 thread 的請求轉給那條的對話行程**，其餘在前台答。
 *
 * - **閘門在前台**：先過本地那支的 `admit`（信任圍欄、cookie），過了才 `ensure`、才轉送。驗出來的身分放進內部標頭往下傳
 *   （`forwarded-principal.ts`），客戶端帶來的同名標頭由轉送器刪掉。
 * - **嵌入版兩道檢查**：前台先用本地那支的 `embedRefusal` 擋（白名單、是不是嵌入版開的、是不是這個身分的，冷讀 header），
 *   對話行程收到之後照樣再核一次；那一道拒絕時帶回原因，`access` 稽核由前台記（對話行程沒有稽核檔）。
 * - **嵌入版的 thread 下行由前台登記**：開線先記 `opened`，每 {@link EmbedStreamGuard.intervalMs} 拿開線時的標頭重驗一次，
 *   驗不過就切掉往對話行程的那條、記 `cut`；收掉記 `closed`。對話行程收不到 cookie，重驗只能在這裡做。
 * - **核准先記再轉**（{@link FrontWireOptions.recordApprovals}）：`input.respond` 的回答是核准時，先經監督行程告訴那條 thread 的組合行程（{@link SupervisorClient.approve}），
 *   拿到回條才轉送；拿不到就回可重試的錯，不轉。拒絕與其他回答直接轉。
 * - **「結果不明」的回答先到先贏**（`response.kind` 是 `unknown_outcome`）：三種選擇都先經 {@link SupervisorClient.answer} 問收得怎樣。形狀不對在問之前就回 `invalid_argument`；
 *   第一份與重送的同一份才轉，別的答案先到了回 `interrupt_already_answered`，沒有那一題回 `no_such_interrupt`。沒開 {@link FrontWireOptions.recordApprovals} 一律當沒有那一題。
 *   這幾種前台自己回、不經對話行程，所以先過本地那支的 `commandRefusal`：不是自己的對話不管哪一種都先被拒，也不問組合行程。
 * - **前台自己答的**：列表、搜尋（搜之前請活著的對話行程排空，見 {@link flushLiveThreadsOverSocket}）、全域下行（不指名 thread）、`@` 的會話候選（冷讀磁碟，看不到還沒落盤的事件）；釘選與封存（整理檔只有前台一個寫的人）；`run.cancel` 在那條
 *   thread 沒有行程時（嵌入路由也一樣，本地答受理，同 single 取消一條沒在跑的）。評分一律轉送：它要寫那條 thread 的日誌，
 *   前台不載 thread，本地答只會是「還沒開過」。
 * - **打開方式**：開下行、讀歷史、附件、引用、變更的是 `read-only`，其餘（送指令、上傳）是 `run`。開著的下行讓對話行程不回報閒置；
 *   這條 thread 經前台的最後一條下行收掉時送 `release`（見 `countDownlink`）。只讀過歷史、沒開下行的照只讀的閒置時間收。
 *
 * @module
 */

import {
  answersUnknownOutcome,
  errorResponse,
  INTERRUPT_ALREADY_ANSWERED,
  isRunCancelMethod,
  isThreadManagementMethod,
  parseUnknownOutcomeParams,
  SERVER_CLOSING,
  SUBAGENT_SEND_METHOD,
  THREAD_AT_CAPACITY,
  THREAD_PROCESS_DOWN,
  type ThreadActivityKind,
  type UnknownOutcomeChoice,
} from '@nexus/wire';

import { randomUUID } from 'node:crypto';

import { errorMessage } from './error-message.js';
import { firstDecisionType } from './approval-reply.js';
import type { EmbedAccessRoute, StreamRecord } from './embed/audit.js';
import { IDENTITY_TABLE_STAT_INTERVAL_MS } from './embed/identities.js';
import { EMBED_ROUTE_KINDS, withoutEmbedPrefix } from './embed/profile.js';
import type { EmbedCookieRefusal } from './embed/session.js';
import {
  EMBED_REFUSED_HEADER,
  FRONT_CLOSING_HEADER,
  principalHeaders,
} from './forwarded-principal.js';
import { threadDeathCause, type FrontDownlinks } from './front-downlinks.js';
import type { FrontForwarder } from './front-forward.js';
import { isRecord } from './is-record.js';
import type { TurnStatsThreads } from './turn-stats/turn-stats.js';
import type { StoredThreadAccess } from './session-list.js';
import { StreamCutError } from './sse-response.js';
import {
  SupervisorGoneError,
  type EnsureOutcome,
  type SupervisorClient,
} from './supervisor-client.js';
import { encodeFrontRequest, MAX_FRAME } from './supervisor-protocol.js';
import type { Answer, OpenMode } from './supervisor-protocol.js';
import { parseCorrectResult, readBackfillResponse } from './turn-labels/turn-label-writer.js';
import type { TurnLabelWriter } from './turn-labels/turn-label-writer.js';
import {
  internalThreadPath,
  json,
  type EmbedStreamGuard,
  type IdleSweepingWireHandler,
  type WireAuth,
  type WireHandlerOptions,
} from './wire-handler.js';
import type { EmbedPrincipal, WirePrincipal } from './wire-principal.js';
import { parsePath } from './thread-route.js';
import { WriterExitLimit } from './writer-exit-limit.js';
import type { ThreadRoute as Route } from './thread-route.js';

/**
 * 交一筆更正給對話行程的時限。補貼不設，見 `turnLabels.backfill`。
 */
const LABEL_CORRECT_TIMEOUT_MS = 60_000;

/** 用 `read-only` 打開的路由：監督行程給它較短的閒置時間（`--read-only-idle-ms`），名額滿時先逐出（設計 §7-3）。 */
const READ_ONLY_KINDS: ReadonlySet<Route['kind']> = new Set([
  'stream',
  'history',
  'subagent-history',
  'trajectory-turn',
  'events',
  'file-references',
  'attachment',
  'changes-summary',
  'changes-diff',
]);

export interface FrontWireOptions {
  /** 前台自己那一支：閘門、列表、搜尋、全域下行、整理檔都在它身上。 */
  readonly local: IdleSweepingWireHandler;
  readonly supervisor: SupervisorClient;
  readonly forwarder: FrontForwarder;
  /** 轉送中的 thread 下行；監督行程的 `down` 要接到它（{@link FrontDownlinks.down}）。 */
  readonly downlinks: FrontDownlinks;
  /** 前台的驗證（會話 cookie 與嵌入 cookie）；`admit` 過了之後拿它取身分往下傳。 */
  readonly auth: WireAuth;
  /** 同本地那支的 `embedStreams`；缺席就是沒有嵌入方，嵌入身分不會出現。 */
  readonly embedStreams?: EmbedStreamGuard;
  /** 轉送給一條 thread 的請求拿到了對話行程的回應（不論狀態碼；那條 thread 不一定已組裝，看路由）。前台拿它去問 plugin 綁定（`front-plugins.ts`）。 */
  readonly onForwarded?: (threadId: string) => void;
  readonly warn?: (message: string) => void;
  /** 回答是核准或「結果不明」時先經監督行程告訴組合行程（{@link SupervisorClient.approve}、{@link SupervisorClient.answer}）。省略是不送：核准直接轉，「結果不明」的回 `no_such_interrupt`。 */
  readonly recordApprovals?: boolean;
  /** 這條 thread 的可寫根是不是 `--workspace`（舊 thread，`thread-roots.ts` 的 `createSharedRootLookup`）：要起它的行程時一併告訴監督行程。省略是都不是。 */
  readonly usesSharedRoot?: (threadId: string) => Promise<boolean>;
  /** 分叉出來的子 thread 的 id；省略用 `randomUUID`（測試給固定的）。 */
  readonly newThreadId?: () => string;
}

interface ForwardedEmbedStream {
  readonly headers: Headers;
  cut(reason: EmbedCookieRefusal): void;
  /** 前台關機：記 `closed`（`server`），客戶端那頭以錯誤結束，斷掉往對話行程的那條。 */
  close(): void;
}

/** 解開的指令本文。只活在 {@link readCommand} 裡。 */
type CommandBody = { id?: unknown; method?: unknown; params?: unknown } | null;

function approvedInterrupt(body: CommandBody, route: Route): string | undefined {
  if (route.kind !== 'command' || route.method !== 'input.respond') return undefined;
  const params = body?.params as
    { interrupt_id?: unknown; responses?: unknown; response?: unknown } | null | undefined;
  if (typeof params?.interrupt_id !== 'string' || 'responses' in params) return undefined;
  return firstDecisionType(params.response) === 'approve' ? params.interrupt_id : undefined;
}

interface UnknownOutcomeReply {
  readonly interruptId: string;
  readonly answer: Extract<Answer, { kind: 'unknown-outcome' }>;
}

/** JSON 裡一個字元最多寫成 `\u0000` 六個字元，在框裡最少一個位元組；一筆選擇的比例更低。 */
const JSON_CHARS_PER_FRAME_BYTE = 6;

/**
 * 驗形狀之前先擋一定放不進一框的：本文可以到幾百 MB，逐筆驗會佔住所有人共用的前台。
 * 筆數的上限是一框扣掉其餘欄位、除以最短的一筆，所以剛好裝滿的不會在這裡被擋。
 */
function cannotFit(text: string, params: unknown, threadId: string): boolean {
  if (text.length > MAX_FRAME * JSON_CHARS_PER_FRAME_BYTE) return true;
  const { interrupt_id: interruptId, response } = params as {
    interrupt_id?: unknown;
    response: { question?: unknown; answers?: unknown };
  };
  const { question, answers } = response;
  if (!Array.isArray(answers)) return false;
  const size = (list: Extract<Answer, { kind: 'unknown-outcome' }>['answers']): number =>
    encodeFrontRequest({
      type: 'approve',
      request: 0,
      threadId,
      interruptId: typeof interruptId === 'string' ? interruptId : '',
      answer: {
        kind: 'unknown-outcome',
        question: typeof question === 'string' ? question : '',
        answers: list,
      },
    }).length;
  const empty = size([]);
  const shortest = size([{ log: '', seq: 0, choice: 'done' }]) - empty;
  return empty + answers.length * shortest > MAX_FRAME;
}

/** 這個請求是不是在回答「結果不明」。不是就 `undefined`；是而形狀不對、信封不對或編出來超過一框（監督行程會殺掉前台）就是 `invalid`。 */
function unknownOutcomeReply(
  text: string,
  body: CommandBody,
  route: Route,
): UnknownOutcomeReply | 'invalid' | undefined {
  if (route.kind !== 'command' || route.method !== 'input.respond') return undefined;
  if (!answersUnknownOutcome(body?.params)) return undefined;
  if (cannotFit(text, body?.params, route.threadId)) return 'invalid';
  const params = parseUnknownOutcomeParams(body?.params);
  if (params === undefined || typeof body?.id !== 'number' || body.method !== route.method) {
    return 'invalid';
  }
  const { question } = params.response;
  // 逐筆抄出來：驗過的清單還是本文解開的那一份。
  const answers = params.response.answers.map(({ log, seq, choice }) => ({ log, seq, choice }));
  const answer = { kind: 'unknown-outcome', question, answers } as const;
  const interruptId = params.interrupt_id;
  const { threadId } = route;
  const framed = encodeFrontRequest({ type: 'approve', request: 0, threadId, interruptId, answer });
  return framed.length > MAX_FRAME ? 'invalid' : { interruptId, answer };
}

/** 前台處理一支指令要從本文知道的事。 */
interface CommandFacts {
  /** envelope id；讀不到是 `null`（錯誤回應照樣回得出去）。 */
  readonly id: number | null;
  readonly reply?: UnknownOutcomeReply | 'invalid' | undefined;
  /** 人核准的中斷；沒要算就沒有。 */
  readonly approved?: string | undefined;
}

/**
 * 讀指令的本文，只讀、只解析一次；讀的是複本，原本那份還要轉送。不是指令、讀不到或解不開，`id` 是 `null`、其餘沒有。
 * 本文可以到幾百 MB，而轉送要等別的行程：交回的東西不帶本文，也不帶解析結果的任何一塊，不然等多久就佔多久。
 */
export async function readCommand(
  request: Request,
  route: Route,
  recordApprovals = false,
): Promise<CommandFacts> {
  if (route.kind !== 'command') return { id: null };
  try {
    const text = await request.clone().text();
    const body = JSON.parse(text) as CommandBody;
    return {
      id: typeof body?.id === 'number' ? body.id : null,
      reply: unknownOutcomeReply(text, body, route),
      approved: recordApprovals ? approvedInterrupt(body, route) : undefined,
    };
  } catch {
    return { id: null };
  }
}

function alreadyAnswered(id: number | null, choices: readonly UnknownOutcomeChoice[]): Response {
  const message = '這個問題已經有人答了，以 choices 的選擇為準。';
  return json({ ...errorResponse(id, INTERRUPT_ALREADY_ANSWERED, message), choices });
}

function notRecorded(id: number | null, threadId: string, what: '核准' | '選擇'): Response {
  const message = `thread "${threadId}" 的${what}沒有記下，這個回答沒有送出去，請重試。`;
  return json(errorResponse(id, 'unknown_error', message));
}

function noSuchQuestion(id: number | null): Response {
  const message = '這條 thread 上沒有這個「結果不明」的問題，或它的清單變了。';
  return json(errorResponse(id, 'no_such_interrupt', message));
}

/** 對話行程回的是不是 `no_such_interrupt`。讀的是複本。 */
async function interruptGone(response: Response): Promise<boolean> {
  try {
    const body = (await response.clone().json()) as { error?: unknown } | null;
    return body?.error === 'no_such_interrupt';
  } catch {
    return false;
  }
}

/** 收尾中不收的那句；文案同本地那支（客戶端認碼，不認文案）。 */
function serverClosing(id: number | null): Response {
  return json(
    errorResponse(
      id,
      SERVER_CLOSING,
      'serve 正在收尾，這個請求沒有處理；等它重新起來再送一次（run.start 帶同一個 request_id）。',
    ),
  );
}

/** 轉送的錯是不是「socket 那頭沒有行程」：沒人在聽，或 socket 檔已經不在。 */
function processGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ECONNREFUSED' || code === 'ENOENT';
}

function outcomeFailure(
  outcome: Exclude<EnsureOutcome, { type: 'up' }>,
  id: number | null,
  threadId: string,
): Response {
  if (outcome.type === 'capacity') {
    return json(
      errorResponse(
        id,
        THREAD_AT_CAPACITY,
        `同時開著的 thread 已達上限（${outcome.current}／${outcome.limit}），"${threadId}" 這次沒開起來；關掉閒置的或稍後再試。`,
      ),
    );
  }
  const cause = threadDeathCause(outcome.cause);
  if (cause === undefined) return serverClosing(id);
  return json({
    ...errorResponse(
      id,
      THREAD_PROCESS_DOWN,
      `thread "${threadId}" 的對話行程沒起來（${cause}）。行程結束前印的錯誤在 serve 的日誌；監督行程的稽核檔記死因與結束碼。`,
    ),
    cause,
  });
}

/**
 * 包成前台的 handler。`admit` 與其餘欄位照本地那一支，換掉 `handle`、`close`（先收轉送中的嵌入下行、補記 `closed`，再收本地那一支）與 `stopAdmission`（停准入之後轉送的請求帶 `FRONT_CLOSING_HEADER`）；
 * 轉送器由入口收。
 */
export function createFrontWireHandler(options: FrontWireOptions): IdleSweepingWireHandler {
  const { local, supervisor, forwarder, downlinks: held, auth, embedStreams: guard } = options;
  const warn = options.warn ?? (() => {});
  const streams = new Set<ForwardedEmbedStream>();
  let scan: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let admissionStopped = false;
  /** 每條 thread 轉送中的下行有幾條；降到 0 就 `release`。 */
  const downlinks = new Map<string, number>();
  /**
   * 補貼開過行程的 thread。不只看開始時有沒有行程：上一份剛放掉的還沒收完，緊接著又開一份時行程還在，也要再放一次。
   * 不移除：監督行程只收只讀開的，多放一次最多是讓一個沒人在看的只讀行程早點收。
   */
  const openedForLabels = new Set<string>();

  /**
   * 數這條下行：本文讀完、被取消或出錯時減一，這條 thread 一條都不剩就告訴監督行程可以先收。監督行程只收只讀開的，
   * 已經轉成一般的（收到過 `ensure(run)` 或 `turn(begin)`）照一般的閒置時間收。讀歷史不 `release`：監督行程會把它記到行程閒置為止，
   * 送了的話，只讀過歷史的那條一閒置就收，不留只讀的閒置時間。
   */
  function countDownlink(threadId: string, response: Response): Response {
    const source = response.body;
    if (source === null || response.status !== 200) return response;
    downlinks.set(threadId, (downlinks.get(threadId) ?? 0) + 1);
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      const left = (downlinks.get(threadId) ?? 1) - 1;
      if (left > 0) {
        downlinks.set(threadId, left);
        return;
      }
      downlinks.delete(threadId);
      supervisor.release(threadId);
    };
    const reader = source.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            finish();
            controller.close();
            return;
          }
          controller.enqueue(chunk.value);
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      async cancel(reason) {
        finish();
        await reader.cancel(reason);
      },
    });
    return new Response(body, { status: response.status, headers: response.headers });
  }

  function scanStreams(active: EmbedStreamGuard): void {
    const verdicts = new Map<string, ReturnType<EmbedStreamGuard['recheck']>>();
    for (const entry of [...streams]) {
      const key = `${entry.headers.get('host') ?? ''}\n${entry.headers.get('cookie') ?? ''}`;
      let verdict = verdicts.get(key);
      if (verdict === undefined) {
        verdict = active.recheck(entry.headers);
        verdicts.set(key, verdict);
      }
      if (!verdict.ok) entry.cut(verdict.reason);
    }
  }

  function register(entry: ForwardedEmbedStream, active: EmbedStreamGuard): void {
    streams.add(entry);
    if (scan === undefined) {
      scan = setInterval(() => {
        scanStreams(active);
      }, active.intervalMs ?? IDENTITY_TABLE_STAT_INTERVAL_MS);
      scan.unref();
    }
  }

  function unregister(entry: ForwardedEmbedStream): void {
    streams.delete(entry);
    if (streams.size === 0 && scan !== undefined) {
      clearInterval(scan);
      scan = undefined;
    }
  }

  async function recordAccess(
    principal: EmbedPrincipal,
    threadId: string,
    route: Route,
    reason: string,
  ): Promise<void> {
    if (guard === undefined) return;
    if (reason !== 'thread_not_owned' && reason !== 'not_embedded') return;
    try {
      const audit = guard.audit();
      if (audit === undefined) throw new Error('稽核紀錄還沒打開');
      await audit.recordAccess({
        outcome: 'refused',
        ...identity(principal),
        threadId,
        route: route.kind as EmbedAccessRoute,
        reason,
      });
    } catch (error: unknown) {
      warn(`[嵌入下行] thread ${threadId} 拒絕 ${route.kind} 的稽核紀錄寫不進去：${String(error)}`);
    }
  }

  /**
   * 對話行程回的嵌入版下行：先記 `opened`、寫好才交出第一個位元組；登記給掃描，切掉時連往對話行程的那條一起斷。
   */
  async function guardStream(
    active: EmbedStreamGuard,
    response: Response,
    upstream: AbortController,
    request: Request,
    threadId: string,
    principal: EmbedPrincipal,
  ): Promise<Response> {
    const audit = active.audit();
    const base = { ...identity(principal), threadId, streamId: randomUUID() };
    try {
      if (audit === undefined) throw new Error('稽核紀錄還沒打開');
      await audit.recordStream({ outcome: 'opened', ...base });
    } catch (error: unknown) {
      upstream.abort();
      warn(`[嵌入下行] thread ${threadId} 的稽核紀錄寫不進去，這條下行不開：${String(error)}`);
      return new Response('audit unavailable', {
        status: 500,
        headers: { 'cache-control': 'no-store' },
      });
    }
    // 寫 `opened` 期間客戶端斷了（之後掛的 abort 監聽不會觸發），或前台已經在收（`close` 掃過 `streams` 了，之後登記的沒人收）：
    // 在這裡就收尾。
    if (request.signal.aborted || closed) {
      upstream.abort();
      audit
        .recordStream({
          outcome: 'closed',
          ...base,
          by: request.signal.aborted ? 'client' : 'server',
        })
        .catch((error: unknown) => {
          warn(`[嵌入下行] thread ${threadId} 收線的稽核紀錄寫不進去：${String(error)}`);
        });
      return new Response('stream not opened', {
        status: 503,
        headers: { 'cache-control': 'no-store' },
      });
    }
    const reader = response.body!.getReader();
    let ended = false;
    let fail: ((error: Error) => void) | undefined;
    const end = (record: StreamRecord): void => {
      if (ended) return;
      ended = true;
      unregister(entry);
      request.signal.removeEventListener('abort', onAbort);
      audit.recordStream(record).catch((error: unknown) => {
        warn(`[嵌入下行] thread ${threadId} 收線的稽核紀錄寫不進去：${String(error)}`);
      });
    };
    const entry: ForwardedEmbedStream = {
      headers: request.headers,
      cut: (reason) => {
        end({ outcome: 'cut', ...base, reason });
        fail?.(new StreamCutError(`嵌入版下行重驗沒過，已切掉（${reason}）`));
        upstream.abort();
      },
      close: () => {
        end({ outcome: 'closed', ...base, by: 'server' });
        fail?.(new Error('前台關機，下行收掉'));
        upstream.abort();
      },
    };
    const onAbort = (): void => end({ outcome: 'closed', ...base, by: 'client' });
    request.signal.addEventListener('abort', onAbort, { once: true });
    register(entry, active);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        fail = (error) => controller.error(error);
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (ended && !done) return;
          if (done) {
            end({ outcome: 'closed', ...base, by: 'server' });
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error: unknown) {
          if (ended) return;
          end({ outcome: 'closed', ...base, by: request.signal.aborted ? 'client' : 'server' });
          controller.error(error);
        }
      },
      cancel(reason) {
        end({ outcome: 'closed', ...base, by: 'client' });
        upstream.abort();
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: response.status, headers: response.headers });
  }

  const usesSharedRoot = options.usesSharedRoot ?? (() => Promise.resolve(false));

  /** 監督行程替這條 thread 開好行程，回它的 socket；開不了回要回給客戶端的那一份。 */
  async function socketFor(
    threadId: string,
    open: OpenMode,
    id: number | null,
    signal: AbortSignal,
    sharedRoot: boolean,
  ): Promise<string | Response> {
    let outcome: EnsureOutcome;
    try {
      outcome = await supervisor.ensure(threadId, open, signal, sharedRoot);
    } catch (error) {
      if (signal.aborted) throw error;
      return json(
        errorResponse(id, 'unknown_error', `監督行程不在，thread "${threadId}" 開不了。`),
      );
    }
    return outcome.type === 'up' ? outcome.socket : outcomeFailure(outcome, id, threadId);
  }

  /** 打一支對話行程的內部路由（不帶身分標頭，同 `turn-failures`）；連不上回 `undefined`。 */
  async function internalPost(
    threadId: string,
    socket: string,
    action: 'fork-seed' | 'fork-adopt' | 'label-correct' | 'label-backfill',
    body: string,
    signal: AbortSignal,
  ): Promise<Response | undefined> {
    try {
      return await forwarder.forward(
        new Request(`http://localhost${internalThreadPath(threadId, action)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal,
        }),
        socket,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      if (processGone(error)) forwarder.forget(socket);
      return undefined;
    }
  }

  /**
   * 分叉（設計 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/supervisor-1947-design-2026-11-03.md §4-3）：來源的對話行程照 `handleFork`（`wire-handler.ts`）的第 1 到 4 步算出子 thread 的 seed
   * （`fork-seed`；冷的來源用 `read-only` 開：照樣佔一格，名額滿時先被收），分得出去才替子 thread 開一個行程、交給它照第 5、6 步建（`fork-adopt`）。
   * 來源開不起來（名額滿）時回那一份，排在參數與切點的檢查之前；分不出去的、子 thread 建不起來的，原樣回對話行程的那一份；`fork-adopt` 回的不是 2xx（例如本文超過上限的 413）時回 `unknown_error`，
   * 已經開好的子行程照閒置時間收。
   */
  async function forkAcross(
    request: Request,
    route: Route,
    id: number,
    principal: WirePrincipal,
  ): Promise<Response> {
    const body = await request.text();
    const unreachable = (threadId: string): Response =>
      json(errorResponse(id, 'unknown_error', `thread "${threadId}" 的對話行程連不上，請重試。`));
    const sourceSharedRoot = await usesSharedRoot(route.threadId);
    const source = await socketFor(
      route.threadId,
      'read-only',
      id,
      request.signal,
      sourceSharedRoot,
    );
    if (source instanceof Response) return source;
    const seeded = await internalPost(route.threadId, source, 'fork-seed', body, request.signal);
    if (seeded === undefined) return unreachable(route.threadId);
    if (!seeded.ok) {
      await seeded.body?.cancel();
      return unreachable(route.threadId);
    }
    const result = (await seeded.json()) as { fork?: unknown; answer?: unknown };
    if (result.fork === undefined) return json(result.answer);
    const childId = options.newThreadId?.() ?? randomUUID();
    const child = await socketFor(childId, 'run', id, request.signal, sourceSharedRoot);
    if (child instanceof Response) return child;
    const adopted = await internalPost(
      childId,
      child,
      'fork-adopt',
      JSON.stringify({
        id,
        fork: result.fork,
        ...(principal.kind === 'account' && { accountId: principal.accountId }),
      }),
      request.signal,
    );
    if (adopted === undefined) return unreachable(childId);
    if (!adopted.ok) {
      await adopted.body?.cancel();
      return json(
        errorResponse(
          id,
          'unknown_error',
          `分叉出來的 thread 沒有建起來（對話行程回 ${String(adopted.status)}）。`,
        ),
      );
    }
    options.onForwarded?.(childId);
    return adopted;
  }

  async function forwardTo(
    request: Request,
    route: Route,
    open: OpenMode,
    principal: WirePrincipal,
    embedded: boolean,
  ): Promise<Response> {
    const { id, reply, approved } = await readCommand(
      request,
      route,
      options.recordApprovals === true,
    );
    const notYours = (): Promise<Response | undefined> =>
      local.commandRefusal(route.threadId, id, principal, embedded);
    if (reply === 'invalid') {
      const message = '「結果不明」的回答形狀不對或太大，沒有送出去。';
      return (await notYours()) ?? json(errorResponse(id, 'invalid_argument', message));
    }
    if (reply !== undefined && options.recordApprovals !== true) {
      return (await notYours()) ?? noSuchQuestion(id);
    }
    let outcome: EnsureOutcome;
    try {
      outcome = await supervisor.ensure(
        route.threadId,
        open,
        request.signal,
        await usesSharedRoot(route.threadId),
      );
    } catch (error) {
      if (request.signal.aborted) throw error;
      return json(
        errorResponse(id, 'unknown_error', `監督行程不在，thread "${route.threadId}" 開不了。`),
      );
    }
    if (outcome.type !== 'up') return outcomeFailure(outcome, id, route.threadId);
    /** 跟記下的那份一樣的重送：這一份的選擇。 */
    let repeated: readonly UnknownOutcomeChoice[] | undefined;
    if (reply !== undefined) {
      const refused = await notYours();
      if (refused !== undefined) return refused;
      const { interruptId, answer } = reply;
      try {
        const result = await supervisor.answer(route.threadId, interruptId, answer, request.signal);
        if (result.type === 'answered') return alreadyAnswered(id, result.choices);
        if (result.type === 'stale') return noSuchQuestion(id);
        if (result.type === 'repeated') repeated = answer.answers.map(({ choice }) => choice);
      } catch (error) {
        if (request.signal.aborted) throw error;
        return notRecorded(id, route.threadId, '選擇');
      }
    }
    if (approved !== undefined) {
      try {
        await supervisor.approve(route.threadId, approved, request.signal);
      } catch (error) {
        if (request.signal.aborted) throw error;
        return notRecorded(id, route.threadId, '核准');
      }
    }
    const guarded =
      embedded && route.kind === 'stream' && principal.kind === 'embed' && guard !== undefined;
    // 嵌入版下行要能從這一側切：另開一支 signal，客戶端斷線或掃描切掉都中止往對話行程的那條。
    const upstream = new AbortController();
    // 這條線收掉的訊號。下行登記要聽它本身，不能聽 `outgoing.signal`：Request 用弱參照轉來源的中止，回收之後就傳不到了。
    const severed = guarded ? AbortSignal.any([request.signal, upstream.signal]) : request.signal;
    const outgoing = guarded
      ? new Request(request, { signal: severed, duplex: 'half' } as RequestInit)
      : request;
    let response: Response;
    try {
      // 停准入之後轉的每一個都帶標頭，對話行程照它擋這一個請求（有行程的 `run.start`、會 steer 的 `slash.run`）：
      // 停准入只在前台，對話行程的那一支沒被叫過。
      response = await forwarder.forward(outgoing, outcome.socket, {
        ...principalHeaders(principal),
        ...(admissionStopped && { [FRONT_CLOSING_HEADER]: '1' }),
      });
    } catch (error) {
      if (request.signal.aborted) throw error;
      // 連不上（行程剛走、`down` 還沒到）才切掉整個 socket 的連線；其餘的錯只斷這一條，同一條 thread 開著的下行不跟著斷。
      // 都回暫時性的錯，客戶端重試會再 `ensure` 一次。
      if (processGone(error)) forwarder.forget(outcome.socket);
      return json(
        errorResponse(id, 'unknown_error', `thread "${route.threadId}" 的對話行程連不上，請重試。`),
      );
    }
    const eventStream =
      route.kind === 'stream' &&
      response.body !== null &&
      (response.headers.get('content-type') ?? '').startsWith('text/event-stream');
    // 緊接著轉送回來就包（中間沒有 `await`），嵌入版的那一層包在外面，稽核照常記 `closed`。
    if (eventStream) {
      response = held.wrap(route.threadId, outcome.socket, response, severed);
    }
    options.onForwarded?.(route.threadId);
    const refused = response.headers.get(EMBED_REFUSED_HEADER);
    if (refused !== null) {
      response.headers.delete(EMBED_REFUSED_HEADER);
      if (principal.kind === 'embed') await recordAccess(principal, route.threadId, route, refused);
    }
    if (repeated !== undefined && (await interruptGone(response))) {
      await response.body?.cancel();
      return alreadyAnswered(id, repeated);
    }
    if (!eventStream) return response;
    return countDownlink(
      route.threadId,
      guarded
        ? await guardStream(guard, response, upstream, request, route.threadId, principal)
        : response,
    );
  }

  /**
   * 人工更正與補貼（#3950、#4657）交給那條 thread 的對話行程：前台驗完權限、記完稽核才叫這裡。監督行程替它開好行程，
   * 打內部路由 `label-correct`／`label-backfill`；開不了、連不上、回的不是 2xx 都是 `undefined`。
   */
  async function viaThreadProcess(
    threadId: string,
    action: 'label-correct' | 'label-backfill',
    open: OpenMode,
    body: unknown,
    signal: AbortSignal,
  ): Promise<Response | undefined> {
    const socket = await socketFor(threadId, open, null, signal, await usesSharedRoot(threadId));
    if (socket instanceof Response) {
      await socket.body?.cancel();
      return undefined;
    }
    const response = await internalPost(threadId, socket, action, JSON.stringify(body), signal);
    if (response?.ok === true) return response;
    await response?.body?.cancel();
    return undefined;
  }

  const turnLabels: TurnLabelWriter = {
    correct: async (threadId, input) => {
      try {
        const signal = AbortSignal.timeout(LABEL_CORRECT_TIMEOUT_MS);
        const response = await viaThreadProcess(threadId, 'label-correct', 'run', input, signal);
        return parseCorrectResult(await response?.json());
      } catch {
        return parseCorrectResult(undefined);
      }
    },
    /**
     * 補貼一次走過很多條，不能每條都留一個行程到閒置時間到：本來沒有行程的用 `read-only` 開，做完就 `release`，監督行程等它閒了就收。
     * 期間有人講話，監督行程會把它轉成一般的，`release` 就沒有作用；有人只是在看（下行開著），等那條下行關掉才放。
     * 不設時限：對話行程那一側讓新題先走，等多久都有可能；行程死了連線會斷。
     */
    backfill: async (threadId, order, onTurn, signal) => {
      if (supervisor.socketOf(threadId) === undefined) openedForLabels.add(threadId);
      try {
        const response = await viaThreadProcess(
          threadId,
          'label-backfill',
          'read-only',
          order,
          signal,
        );
        if (response?.body == null) return { ok: false, error: 'unavailable' };
        return await readBackfillResponse(response.body, onTurn);
      } catch {
        return { ok: false, error: 'unavailable' };
      } finally {
        if (openedForLabels.has(threadId) && !downlinks.has(threadId)) {
          supervisor.release(threadId);
        }
      }
    },
  };

  return {
    ...local,
    turnLabels,
    stopAdmission: () => {
      admissionStopped = true;
      local.stopAdmission();
    },
    close: async () => {
      closed = true;
      held.close();
      for (const entry of [...streams]) entry.close();
      await local.close();
    },
    handle: async (request) => {
      const { pathname } = new URL(request.url);
      const embedded = withoutEmbedPrefix(pathname);
      const route = parsePath(embedded ?? pathname);
      if (route === undefined) return local.handle(request);
      const rejection = local.admit(request.headers, pathname);
      if (rejection !== undefined) return rejection;
      const principal = auth.authenticate(request.headers);
      if (principal === undefined) return local.handle(request);
      if (embedded !== undefined) {
        // 第一道：前台冷讀 header 就擋得下的先擋（拒絕的稽核由本地那支記）。
        const refusal = await local.embedRefusal(embedded, principal);
        if (refusal !== undefined) return refusal;
        if (!EMBED_ROUTE_KINDS.has(route.kind)) return new Response('not found', { status: 404 });
      }
      // 會話日誌下載：要查帳號簿、寫帳號稽核，兩樣都只在前台；權限跟打不打得開不同，所以排在下面那道之前，不轉給對話行程。
      if (route.kind === 'log') return local.handle(request);
      // 帳號：那條 thread 要是這個帳號的。在 `ensure` 之前擋，不為一條會被拒的 thread 起對話行程；對話行程收到之後照樣再核一次。
      if (principal.kind === 'account') {
        const notYours = await local.accountRefusal(pathname, principal);
        if (notYours !== undefined) return notYours;
      }
      // `@` 的會話候選是冷讀整個會話根，為一份清單起一個行程是反的；嵌入路由打不到它（`EMBED_ROUTE_KINDS`）。
      if (route.kind === 'session-references') return local.handle(request);
      if (route.kind === 'command') {
        if (
          embedded === undefined &&
          isThreadManagementMethod(route.method) &&
          route.method !== 'thread.rename' &&
          route.method !== 'thread.fork'
        ) {
          return local.handle(request);
        }
        if (isRunCancelMethod(route.method) && supervisor.socketOf(route.threadId) === undefined) {
          return local.handle(request);
        }
        // 收尾中不開新一輪，同本地那支：`subagent.send` 一律擋；`run.start` 只擋沒有行程的（有行程的轉過去，
        // 窗前收過的重送由對話行程照 request_id 去重、拿回原本的 run_id）。不為一句不會收的話起一個對話行程。
        // 嵌入路由的 `thread.fork` 與讀不出 id 的照一般轉送；後者封包的錯由對話行程照 single 回。
        const forkId =
          route.method === 'thread.fork' && embedded === undefined
            ? (await readCommand(request, route)).id
            : null;
        if (forkId !== null) {
          if (admissionStopped) return serverClosing(forkId);
          return forkAcross(request, route, forkId, principal);
        }
        if (admissionStopped) {
          if (route.method === SUBAGENT_SEND_METHOD) {
            return serverClosing((await readCommand(request, route)).id);
          }
          if (route.method === 'run.start' && supervisor.socketOf(route.threadId) === undefined) {
            return serverClosing((await readCommand(request, route)).id);
          }
        }
      }
      return forwardTo(
        request,
        route,
        READ_ONLY_KINDS.has(route.kind) ? 'read-only' : 'run',
        principal,
        embedded !== undefined,
      );
    },
  };
}

function isThreadAccess(value: unknown): value is StoredThreadAccess {
  if (!isRecord(value) || (value.profile !== 'full' && value.profile !== 'embed')) return false;
  const { owner } = value;
  if (owner === undefined) return true;
  if (!isRecord(owner) || typeof owner.userId !== 'string') return false;
  return (
    owner.kind === 'account' ||
    (owner.kind === undefined &&
      typeof owner.embedder === 'string' &&
      typeof owner.loginSessionSha256 === 'string')
  );
}

/**
 * 打一條 thread 的對話行程的內部路由。沒有行程回 `undefined`；非 2xx 照拋。
 *
 * 連線出錯時分不出行程是正在收還是只有連線斷，所以等監督行程的 `down`：收到了就當舊行程已經沒了，行程表上又有新的就再問新的那一個。
 * 到 `limit` 或控制通道斷了都拋，不當成行程沒了。
 *
 * `release` 碰到還在載入的行程（要了、還沒 `up`）先等它起來再請它放手。其餘的照沒有行程算。
 */
async function callConversation(
  supervisor: SupervisorClient,
  forwarder: FrontForwarder,
  threadId: string,
  action: 'activity' | 'access' | 'stop' | 'release',
  limit: WriterExitLimit,
): Promise<Response | undefined> {
  let response: Response | undefined;
  while (response === undefined) {
    const socket = supervisor.socketOf(threadId);
    if (socket === undefined) {
      if (supervisor.gone) throw new SupervisorGoneError();
      if (action !== 'release' || !supervisor.starting(threadId)) return undefined;
      limit.start();
      // 併進還沒回答的那一則，不另外要行程；`up` 就再問它，沒起來就是沒有行程。
      await supervisor.ensure(threadId, 'read-only', limit.signal);
      continue;
    }
    response = await askOrAwaitDown(supervisor, forwarder, threadId, action, socket, limit);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`thread "${threadId}" 的對話行程回 ${String(response.status)}（${action}）`);
  }
  return response;
}

/** 送一次。連線出錯就等到這條 thread 的 `down` 才回 `undefined`；等不到就拋。 */
async function askOrAwaitDown(
  supervisor: SupervisorClient,
  forwarder: FrontForwarder,
  threadId: string,
  action: 'activity' | 'access' | 'stop' | 'release',
  socket: string,
  limit: WriterExitLimit,
): Promise<Response | undefined> {
  const waiting = new AbortController();
  const expire = (): void => waiting.abort(limit.signal.reason);
  limit.signal.addEventListener('abort', expire, { once: true });
  const down = supervisor.nextDown(threadId, waiting.signal);
  // 問到了就沒有人等它。
  down.catch(() => {});
  try {
    return await forwarder.forward(
      new Request(`http://localhost${internalThreadPath(threadId, action)}`, {
        method: action === 'activity' || action === 'access' ? 'GET' : 'POST',
        signal: limit.signal,
      }),
      socket,
    );
  } catch (error) {
    limit.start();
    try {
      await down;
    } catch (why) {
      throw new Error(
        `thread "${threadId}" 的對話行程連不上（${action}），也沒等到它收完：${errorMessage(why)}`,
        { cause: error },
      );
    }
    return undefined;
  } finally {
    limit.signal.removeEventListener('abort', expire);
    waiting.abort();
  }
}

/**
 * 前台封存時問對話行程的那一組（{@link WireHandlerOptions.threadActivityElsewhere}）：沒有行程就是閒著、停無可停；
 * 連不上就等它收完，收完了也一樣（{@link callConversation}）。其餘的錯照拋：`activity` 拋了封存不寫，`stop` 拋了封存照舊、由封存那一側講一聲（`ArchiveDeps.stop`）。
 *
 * @param exitMs - 連不上時等行程收完的上限；省略照 {@link WriterExitLimit} 的預設。測試用它縮短。`release` 用呼叫端給的時限，不看它。
 */
export function threadActivityOverSocket(
  supervisor: SupervisorClient,
  forwarder: FrontForwarder,
  exitMs?: number,
): NonNullable<WireHandlerOptions['threadActivityElsewhere']> {
  const call = (
    threadId: string,
    action: 'activity' | 'stop' | 'release',
    limit = new WriterExitLimit(exitMs),
  ) => callConversation(supervisor, forwarder, threadId, action, limit);
  return {
    activity: async (threadId) => {
      const response = await call(threadId, 'activity');
      if (response === undefined) return [];
      const body = (await response.json()) as { activity?: unknown };
      if (!Array.isArray(body.activity)) {
        throw new Error(`thread "${threadId}" 的對話行程回的 activity 認不得`);
      }
      return body.activity as ThreadActivityKind[];
    },
    stop: async (threadId) => {
      const response = await call(threadId, 'stop');
      await response?.body?.cancel();
    },
    release: async (threadId, limit) => {
      const response = await call(threadId, 'release', limit);
      await response?.body?.cancel();
    },
  };
}

/** 前台問對話行程還沒落盤的 thread 的擁有者（{@link WireHandlerOptions.threadAccessElsewhere}）：沒有行程、對話行程答 `null` 都回 `undefined`，回的認不得照拋。 */
export function threadAccessOverSocket(
  supervisor: SupervisorClient,
  forwarder: FrontForwarder,
): NonNullable<WireHandlerOptions['threadAccessElsewhere']> {
  return async (threadId) => {
    const response = await callConversation(
      supervisor,
      forwarder,
      threadId,
      'access',
      new WriterExitLimit(),
    );
    if (response === undefined) return undefined;
    const body = (await response.json()) as { access?: unknown };
    if (body.access === null) return undefined;
    if (!isThreadAccess(body.access)) {
      throw new Error(`thread "${threadId}" 的對話行程回的 access 認不得`);
    }
    return body.access;
  };
}

/** 搜尋前排空整段最多等多久：到了就不等，照舊冷讀。 */
export const SEARCH_FLUSH_TIMEOUT_MS = 1_000;

/**
 * 請每條活著的對話行程把還沒落盤的事件寫出去。
 *
 * - **只問行程表上已經有的**（`liveThreads`、`socketOf`），不 `ensure`：不為了搜尋起行程，也不讓監督行程重新計時閒置。
 *   不經 `onForwarded`：搜尋不是這條 thread 的請求。
 * - 各條並行，整段最多等 {@link SEARCH_FLUSH_TIMEOUT_MS}；`signal` 中止就不等。
 * - **失敗不擴大**：拒絕、逾時、非 2xx、行程剛好走了，都只記一行，搜尋照舊冷讀（等於沒有排空）。`signal` 中止不記，由搜尋自己回中止。
 *   回的函式永不 reject。
 */
export function flushLiveThreadsOverSocket(
  supervisor: Pick<SupervisorClient, 'liveThreads' | 'socketOf'>,
  forwarder: Pick<FrontForwarder, 'forward'>,
  warn: (message: string) => void,
  timeoutMs = SEARCH_FLUSH_TIMEOUT_MS,
): (signal?: AbortSignal) => Promise<void> {
  return async (signal) => {
    const failed = await flushConversations(supervisor, forwarder, timeoutMs, signal);
    if (failed.length > 0 && signal?.aborted !== true) {
      warn(`[搜尋] ${String(failed.length)} 條對話行程排空失敗，照舊冷讀：${failed.join('；')}`);
    }
  };
}

/** {@link flushLiveThreadsOverSocket} 的本體。回沒寫完的那幾條與原因，永不 reject。 */
async function flushConversations(
  supervisor: Pick<SupervisorClient, 'liveThreads' | 'socketOf'>,
  forwarder: Pick<FrontForwarder, 'forward'>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const targets = supervisor.liveThreads().flatMap((threadId) => {
    const socket = supervisor.socketOf(threadId);
    return socket === undefined ? [] : [{ threadId, socket }];
  });
  if (targets.length === 0) return [];
  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
  const results = await Promise.allSettled(
    targets.map(async ({ threadId, socket }) => {
      const request = new Request(`http://localhost${internalThreadPath(threadId, 'flush')}`, {
        method: 'POST',
        signal: stop,
      });
      const response = await forwarder.forward(request, socket);
      await response.body?.cancel();
      if (!response.ok) throw new Error(`回 ${String(response.status)}`);
    }),
  );
  return results.flatMap((result, index) =>
    result.status === 'rejected'
      ? [
          `${targets[index]!.threadId}（${result.reason instanceof Error ? result.reason.message : String(result.reason)}）`,
        ]
      : [],
  );
}

/** 統計表（`turn-stats/`）要問對話行程的：落盤，與哪幾條可能在跑。在跑沒有還沒聽到的當在跑，不能說它中斷了。 */
export function statsThreadsOverSocket(
  supervisor: Pick<SupervisorClient, 'liveThreads' | 'socketOf'>,
  forwarder: Pick<FrontForwarder, 'forward'>,
  running: (threadId: string) => boolean | undefined,
): TurnStatsThreads {
  return {
    flush: async (timeoutMs) => (await flushConversations(supervisor, forwarder, timeoutMs)).length,
    running: () => supervisor.liveThreads().filter((threadId) => running(threadId) !== false),
  };
}

function identity(principal: EmbedPrincipal) {
  return {
    embedder: principal.embedder,
    subject: principal.subject,
    userId: principal.userId,
    sessionIdSha256: principal.sessionIdSha256,
  };
}
