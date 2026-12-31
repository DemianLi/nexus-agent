/**
 * 使用統計那一頁在前台的路由：檢索與分批載入（`CONVERSATION_SEARCH_PATH`）、展開命中的題目（`CONVERSATION_TURNS_PATH`）、
 * 唯讀歷史（`CONVERSATION_HISTORY_PATH`），形狀見 `@nexus/wire` 的 `conversation-search.ts`；統計的數字（`USAGE_STATS_PATH`）見 `usage-stats.ts`。
 *
 * **全部在前台答**：題數與列來自 `../turn-stats/turn-stats-query.ts`，歷史直接讀日誌。不轉給對話行程，也不會因此起一個。
 *
 * ## 誰看得到
 *
 * 只給兩種管理員（`route-roles.ts`）。統計的數字算全部的人，兩種看到的一樣，不記稽核。其餘三支：看得到哪些對話同 `mayCorrectThread`（ADR 0004〈對話〉）。每一批、每一次展開、每一頁都拿當下的
 * 擁有者與角色重判，不沿用查詢開始時的。看不到與不存在回同一個 `thread_not_found`。
 *
 * ## 查詢固定在開始的那一刻
 *
 * 第一批回完就記住是哪幾段、哪幾題、什麼順序，後面的批次照它載；中途有新題目、標籤變了都不影響。記在這個行程的記憶體，
 * 每個帳號留最近 {@link MAX_SEARCHES_PER_ACCOUNT} 次，沒了就回 `search_expired`。條件也記在這裡，稽核寫的是真的查的那一份，
 * 不是後面的請求自己報的。
 *
 * ## 稽核
 *
 * 要送出去的有別人的對話就記一筆，**先記再回**：記不進去就不回內容（`audit_unavailable`）。全部是自己的、或一段都沒有，不記。
 *
 * @module
 */

import { randomUUID } from 'node:crypto';

import {
  CONVERSATION_BATCH_SIZE,
  CONVERSATION_HISTORY_PATH,
  CONVERSATION_SEARCH_PATH,
  CONVERSATION_TURNS_PATH,
  ConversationSearchRequestSchema,
  ConversationTurnsRequestSchema,
  HISTORY_PAGE_MESSAGES,
  USAGE_STATS_PATH,
} from '@nexus/wire';
import type {
  AccountRole,
  ConversationFilter,
  ConversationHistoryQuery,
  ConversationHistoryResponse,
  ConversationHit,
  ConversationOwner,
  ConversationRouteError,
  ConversationSearchBatch,
  ConversationSearchResponse,
  ConversationSearchSettings,
  ConversationTurn,
  ConversationTurnsResponse,
  ThreadHistoryResult,
  TurnTopic,
} from '@nexus/wire';

import type { AccountAudit, ConversationReadRecord } from '../accounts/account-audit.js';
import { HistoryQueryError, historyPage, messagesFrom } from '../conversation-history.js';
import { json, plain, readJsonObject } from '../embed/http.js';
import { ownerOfHeader } from '../embed/thread-owner.js';
import { isTrustedWireRequest } from '../request-trust.js';
import { roleMayReach } from '../route-roles.js';
import { scanPrompts } from '../session-list.js';
import type { ThreadTitleLimits } from '../session-title.js';
import type { ToolTextConfig } from '../settings/tool-text.js';
import { mayCorrectThread } from '../turn-labels/turn-label-routes.js';
import { TurnStatsQueryError } from '../turn-stats/turn-stats-query.js';
import type {
  MatchedConversation,
  TurnOwnerMatch,
  TurnRow,
  TurnStats,
} from '../turn-stats/turn-stats-query.js';
import type { AccountPrincipal } from '../wire-principal.js';
import { ConversationUnreadableError } from './conversation-log-reader.js';
import type { OpenConversation } from './conversation-log-reader.js';
import { usageStats } from './usage-stats.js';

const MAX_BODY_BYTES = 64 * 1024;

/** 每個帳號留最近幾次查詢。 */
export const MAX_SEARCHES_PER_ACCOUNT = 8;

export interface ConversationSearchRoutesOptions {
  readonly authenticate: (headers: Headers) => AccountPrincipal | undefined;
  readonly stats: TurnStats;
  /** 日期照哪個時區切。 */
  readonly timeZone: string;
  /** 沒開落盤就沒有日誌可讀，省略。 */
  readonly open?: OpenConversation;
  /** 目前的主題清單。 */
  readonly topics: () => Promise<readonly TurnTopic[]>;
  /** 這台會不會替新的題目貼標籤。 */
  readonly labeling: boolean;
  /** 現在可能有一輪在跑的對話。 */
  readonly running: () => readonly string[];
  readonly accounts: () => readonly { readonly id: string; readonly role: AccountRole }[];
  /** 一個帳號的角色；沒有這個帳號回 `undefined`。 */
  readonly roleOf: (accountId: string) => AccountRole | undefined;
  readonly audit: AccountAudit;
  readonly title: ThreadTitleLimits;
  readonly toolText: ToolTextConfig;
  readonly trustedHosts?: readonly string[];
  readonly bindHost?: string;
  readonly scheme?: 'http:' | 'https:';
  readonly warn?: (line: string) => void;
}

export interface ConversationSearchRoutes {
  handle(request: Request): Promise<Response>;
}

/** 這一頁的路徑。 */
export function isConversationSearchPath(pathname: string): boolean {
  return (
    pathname === CONVERSATION_SEARCH_PATH ||
    pathname === CONVERSATION_TURNS_PATH ||
    pathname === CONVERSATION_HISTORY_PATH ||
    pathname === USAGE_STATS_PATH
  );
}

/** 一次查詢記住的，見檔頭。 */
interface Search {
  readonly id: string;
  readonly accountId: string;
  readonly filter: ConversationFilter;
  readonly conversations: readonly MatchedConversation[];
}

function routeError(status: number, body: ConversationRouteError): Response {
  return json(status, body);
}

const invalid = (message: string): Response => routeError(400, { error: 'invalid', message });
const notJson = (): Response => plain(415, 'content type must be application/json');
const expired = (): Response => routeError(410, { error: 'search_expired' });
const notFound = (): Response => routeError(404, { error: 'thread_not_found' });
const auditUnavailable = (): Response => routeError(503, { error: 'audit_unavailable' });

function isJson(request: Request): boolean {
  const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

export function createConversationSearchRoutes(
  options: ConversationSearchRoutesOptions,
): ConversationSearchRoutes {
  const { stats, audit, roleOf } = options;
  const warn = options.warn ?? (() => undefined);
  /** 照用到的先後，最久沒用的在前。 */
  const searches = new Map<string, Search>();

  function mayRead(actor: AccountPrincipal, owner: ConversationOwner): boolean {
    return owner.kind === 'account'
      ? mayCorrectThread(actor, owner, roleOf(owner.userId))
      : mayCorrectThread(actor, undefined, undefined);
  }

  /** 查詢的範圍；看得到全部的回 `undefined`。 */
  function scopeOf(actor: AccountPrincipal): readonly TurnOwnerMatch[] | undefined {
    if (mayRead(actor, { kind: 'none' })) return undefined;
    return options
      .accounts()
      .map(({ id }) => ({ kind: 'account' as const, userId: id }))
      .filter((owner) => mayRead(actor, owner));
  }

  /** 先記再回；`owners` 全是自己的就不記。 */
  async function answer(
    actor: AccountPrincipal,
    owners: readonly ConversationOwner[],
    record: ConversationReadRecord,
    body: unknown,
  ): Promise<Response> {
    const others = owners.some(
      (owner) => owner.kind !== 'account' || owner.userId !== actor.accountId,
    );
    if (others) {
      try {
        await audit.record(record);
      } catch (error) {
        warn(`[對話檢索] 稽核紀錄寫不進去：${String(error)}`);
        return auditUnavailable();
      }
    }
    return json(200, body);
  }

  function remember(search: Search): void {
    searches.set(search.id, search);
    const own = [...searches.values()].filter((each) => each.accountId === search.accountId);
    for (const old of own.slice(0, -MAX_SEARCHES_PER_ACCOUNT)) searches.delete(old.id);
  }

  function recall(actor: AccountPrincipal, searchId: string): Search | undefined {
    const search = searches.get(searchId);
    if (search === undefined || search.accountId !== actor.accountId) return undefined;
    searches.delete(searchId);
    searches.set(searchId, search);
    return search;
  }

  function answerBatch(
    actor: AccountPrincipal,
    search: Search,
    offset: number,
    rows: readonly TurnRow[],
    extra: Pick<ConversationSearchBatch, 'summary'> = {},
  ): Promise<Response> {
    const end = offset + CONVERSATION_BATCH_SIZE;
    const visible = new Map<string, TurnRow[]>();
    for (const row of rows) {
      if (!mayRead(actor, row.owner)) continue;
      const own = visible.get(row.threadId);
      if (own === undefined) visible.set(row.threadId, [row]);
      else own.push(row);
    }
    const items = search.conversations.slice(offset, end).flatMap(({ threadId }) => {
      const own = visible.get(threadId);
      return own === undefined ? [] : [hitOf(own)];
    });
    const body: ConversationSearchResponse = {
      state: 'ready',
      searchId: search.id,
      items,
      nextOffset: end < search.conversations.length ? end : null,
      ...extra,
    };
    return answer(
      actor,
      items.map((item) => item.owner),
      {
        event: 'conversation_search',
        searchId: search.id,
        filter: search.filter,
        offset,
        threadIds: items.map((item) => item.threadId),
        by: actor.accountId,
        byLoginId: actor.loginId,
      },
      body,
    );
  }

  async function start(actor: AccountPrincipal, filter: ConversationFilter): Promise<Response> {
    const scope = scopeOf(actor);
    const result = await stats.query({
      filter: filter as Parameters<TurnStats['query']>[0]['filter'],
      ...(scope !== undefined && { scope }),
      firstConversations: CONVERSATION_BATCH_SIZE,
    });
    if (result.state !== 'ready') return json(200, result satisfies ConversationSearchResponse);
    const search: Search = {
      id: randomUUID(),
      accountId: actor.accountId,
      filter,
      conversations: result.conversations,
    };
    remember(search);
    return answerBatch(actor, search, 0, result.rows, {
      summary: {
        turns: result.totals.turns,
        conversations: result.totals.conversations,
        restricted: scope !== undefined,
        ...(result.outOfScopeTurns !== undefined && { outOfScopeTurns: result.outOfScopeTurns }),
        asOf: result.asOf,
        timeZone: result.timeZone,
        unreadable: result.unreadable.length,
        unflushed: result.unflushed,
      },
    });
  }

  async function more(
    actor: AccountPrincipal,
    searchId: string,
    offset: number,
  ): Promise<Response> {
    const search = recall(actor, searchId);
    if (search === undefined) return expired();
    const wanted = search.conversations.slice(offset, offset + CONVERSATION_BATCH_SIZE);
    const result = await stats.rows(refsOf(wanted), search.filter.keyword);
    if (result.state !== 'ready') return json(200, result satisfies ConversationSearchResponse);
    return answerBatch(actor, search, offset, result.rows);
  }

  async function turns(
    actor: AccountPrincipal,
    searchId: string,
    threadId: string,
  ): Promise<Response> {
    const search = recall(actor, searchId);
    if (search === undefined) return expired();
    const wanted = search.conversations.find((each) => each.threadId === threadId);
    if (wanted === undefined) return notFound();
    const result = await stats.rows(refsOf([wanted]), search.filter.keyword);
    if (result.state !== 'ready') return json(200, result satisfies ConversationSearchResponse);
    const rows = result.rows.filter((row) => mayRead(actor, row.owner));
    if (rows.length === 0) return notFound();
    const body: ConversationTurnsResponse = { state: 'ready', turns: rows.map(turnOf) };
    return answer(
      actor,
      rows.map((row) => row.owner),
      {
        event: 'conversation_turns',
        searchId,
        threadId,
        turnSeqs: rows.map((row) => row.turnSeq),
        by: actor.accountId,
        byLoginId: actor.loginId,
      },
      body,
    );
  }

  async function history(actor: AccountPrincipal, search: URLSearchParams): Promise<Response> {
    const query = historyQueryOf(search);
    if (typeof query === 'string') return invalid(query);
    const { threadId, turnSeq, beforeSeq, throughSeq } = query;
    const opened = await options.open?.(threadId).catch((error: unknown) => {
      // header 讀不懂就不知道是誰的：只有看得到全部的人才說得出它在、只是讀不了。
      if (error instanceof ConversationUnreadableError && !mayRead(actor, { kind: 'none' })) {
        return undefined;
      }
      throw error;
    });
    if (opened === undefined) return notFound();
    const recorded = ownerOfHeader(opened.header);
    const owner: ConversationOwner =
      recorded === undefined
        ? { kind: 'none' }
        : recorded.kind === 'account'
          ? recorded
          : { kind: 'embed', embedder: recorded.embedder, userId: recorded.userId };
    if (!mayRead(actor, owner)) return notFound();
    const events = await opened.read(options.running().includes(threadId));
    let page: ThreadHistoryResult;
    try {
      page = historyPage(
        events,
        {
          ...(beforeSeq !== undefined && { beforeSeq }),
          ...(throughSeq !== undefined && { throughSeq }),
          ...(turnSeq !== undefined && {
            maxMessages: Math.max(HISTORY_PAGE_MESSAGES, messagesFrom(events, turnSeq)),
          }),
        },
        undefined,
        undefined,
        options.toolText,
        options.title,
      );
    } catch (error) {
      if (error instanceof HistoryQueryError) return invalid(error.message);
      throw error;
    }
    const { title } = scanPrompts(events, options.title);
    const body: ConversationHistoryResponse = {
      ...(title !== undefined && { title }),
      owner,
      deleted: opened.deleted,
      page,
    };
    return answer(
      actor,
      [owner],
      {
        event: 'conversation_view',
        threadId,
        ...(turnSeq !== undefined && { turnSeq }),
        ...(beforeSeq !== undefined && { beforeSeq }),
        by: actor.accountId,
        byLoginId: actor.loginId,
      },
      body,
    );
  }

  async function post(
    request: Request,
    act: (body: Readonly<Record<string, unknown>>) => Promise<Response>,
  ): Promise<Response> {
    if (request.method !== 'POST') return plain(405, 'method not allowed', { allow: 'POST' });
    const body = await readJsonObject(request, MAX_BODY_BYTES);
    if (body.ok) return act(body.record);
    return body.reason === 'content_type' ? notJson() : invalid(`本文讀不了：${body.reason}`);
  }

  async function route(request: Request, actor: AccountPrincipal, url: URL): Promise<Response> {
    switch (url.pathname) {
      case CONVERSATION_SEARCH_PATH:
        if (request.method === 'GET') {
          return isJson(request)
            ? json(200, { timeZone: options.timeZone } satisfies ConversationSearchSettings)
            : notJson();
        }
        return post(request, async (body) => {
          const parsed = ConversationSearchRequestSchema.safeParse(body);
          if (!parsed.success) return invalid('本文不合宣告');
          return 'filter' in parsed.data
            ? start(actor, parsed.data.filter)
            : more(actor, parsed.data.searchId, parsed.data.offset);
        });
      case CONVERSATION_TURNS_PATH:
        return post(request, async (body) => {
          const parsed = ConversationTurnsRequestSchema.safeParse(body);
          if (!parsed.success) return invalid('本文不合宣告');
          return turns(actor, parsed.data.searchId, parsed.data.threadId);
        });
      case CONVERSATION_HISTORY_PATH:
        if (request.method !== 'GET') return plain(405, 'method not allowed', { allow: 'GET' });
        if (!isJson(request)) return notJson();
        return history(actor, url.searchParams);
      case USAGE_STATS_PATH: {
        if (request.method !== 'GET') return plain(405, 'method not allowed', { allow: 'GET' });
        if (!isJson(request)) return notJson();
        const answer = await usageStats(options, url.searchParams);
        return typeof answer === 'string' ? invalid(answer) : json(200, answer);
      }
      default:
        return plain(404, 'not found');
    }
  }

  return {
    async handle(request) {
      if (
        !isTrustedWireRequest(
          request.headers,
          options.trustedHosts,
          options.bindHost,
          options.scheme,
        )
      ) {
        return plain(403, 'untrusted host or origin');
      }
      const url = new URL(request.url);
      const actor = options.authenticate(request.headers);
      if (actor === undefined) return plain(401, 'unauthorized');
      if (!roleMayReach(actor.role, url.pathname)) return json(403, { error: 'forbidden' });
      try {
        return await route(request, actor, url);
      } catch (error) {
        if (error instanceof TurnStatsQueryError) return invalid(error.message);
        if (error instanceof ConversationUnreadableError) {
          warn(`[對話檢索] 日誌讀不了：${error.message}`);
          return routeError(503, { error: 'unreadable' });
        }
        throw error;
      }
    },
  };
}

function refsOf(conversations: readonly MatchedConversation[]) {
  return conversations.flatMap(({ threadId, turnSeqs }) =>
    turnSeqs.map((turnSeq) => ({ threadId, turnSeq })),
  );
}

/** 一段對話命中的那幾題（由舊到新）收成一列。 */
function hitOf(rows: readonly TurnRow[]): ConversationHit {
  const latest = rows.at(-1)!;
  return {
    threadId: latest.threadId,
    ...(latest.title !== undefined && { title: latest.title }),
    owner: latest.owner,
    deleted: latest.deleted,
    turnSeq: latest.turnSeq,
    askedAt: latest.askedAt,
    topics: [...new Set(rows.toReversed().flatMap((row) => row.label?.topics ?? []))],
    snippet: latest.match?.snippet ?? latest.question,
    matched: rows.length,
  };
}

function turnOf(row: TurnRow): ConversationTurn {
  return {
    turnSeq: row.turnSeq,
    askedAt: row.askedAt,
    question: row.question,
    ...(row.match !== undefined && { match: row.match }),
    outcome: row.outcome,
    ...(row.label !== undefined && {
      label: { topics: row.label.topics, status: row.label.status, source: row.label.source },
    }),
    ...(row.rating !== undefined && { rating: row.rating }),
  };
}

/** 讀不懂就回說哪裡不對的那一句。 */
function historyQueryOf(search: URLSearchParams): ConversationHistoryQuery | string {
  const threadId = search.get('threadId') ?? '';
  if (threadId === '') return '要給 threadId';
  const numbers: Partial<Record<'turnSeq' | 'beforeSeq' | 'throughSeq', number>> = {};
  for (const key of ['turnSeq', 'beforeSeq', 'throughSeq'] as const) {
    const raw = search.get(key);
    if (raw === null) continue;
    if (!/^\d{1,15}$/u.test(raw)) return `${key} 要是 0 以上的整數`;
    numbers[key] = Number(raw);
  }
  return { threadId, ...numbers };
}
