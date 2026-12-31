/**
 * 前台的補貼標籤路由（[#4657](https://github.com/DemianLi/nexus-agent/issues/4657)）：預覽、開始、停止、進度。形狀見 `@nexus/wire` 的
 * `label-backfill.ts`，工作本身見 `./label-backfill-job.ts`。
 *
 * 只給兩種管理員（`route-roles.ts`），兩種看到的一樣，含買方管理員讀不到的對話：範圍跟統計的總數一致。所以**回應裡只有題數**，
 * 沒有對話的 id，也沒有哪一條為什麼打不開；那些在伺服器日誌與命令列。
 *
 * @module
 */

import {
  LABEL_BACKFILL_PATH,
  LABEL_BACKFILL_PREVIEW_PATH,
  LabelBackfillCommandSchema,
} from '@nexus/wire';
import type {
  LabelBackfillCommand,
  LabelBackfillPreviewResponse,
  LabelBackfillRouteError,
} from '@nexus/wire';

import { addDays, isCalendarDate, ZonedCalendar } from '../calendar-day.js';
import { json, plain, readJsonObject } from '../embed/http.js';
import { isTrustedWireRequest } from '../request-trust.js';
import { roleMayReach } from '../route-roles.js';
import type { AccountPrincipal } from '../wire-principal.js';
import type { BackfillRange, LabelBackfill } from './label-backfill-job.js';

const MAX_BODY_BYTES = 4 * 1024;

export interface LabelBackfillRoutesOptions {
  readonly authenticate: (headers: Headers) => AccountPrincipal | undefined;
  readonly backfill: LabelBackfill;
  /** 日期照哪個時區切，同統計。 */
  readonly timeZone: string;
  readonly trustedHosts?: readonly string[];
  readonly bindHost?: string;
  readonly scheme?: 'http:' | 'https:';
}

export interface LabelBackfillRoutes {
  handle(request: Request): Promise<Response>;
}

/** 這兩支的路徑。 */
export function isLabelBackfillPath(pathname: string): boolean {
  return pathname === LABEL_BACKFILL_PATH || pathname === LABEL_BACKFILL_PREVIEW_PATH;
}

function routeError(status: number, body: LabelBackfillRouteError): Response {
  return json(status, body);
}

const invalid = (message: string): Response => routeError(400, { error: 'invalid', message });
const notJson = (): Response => plain(415, 'content type must be application/json');

export function createLabelBackfillRoutes(
  options: LabelBackfillRoutesOptions,
): LabelBackfillRoutes {
  const { backfill } = options;
  const calendar = new ZonedCalendar(options.timeZone);

  /** 頭尾都含的日期換成時刻；日期不對時是說哪裡不對的那一句。 */
  function rangeOf(dates: {
    readonly from?: string | undefined;
    readonly to?: string | undefined;
  }): BackfillRange | string {
    const { from, to } = dates;
    for (const date of [from, to]) {
      if (date !== undefined && !isCalendarDate(date)) {
        return `日期要寫成 YYYY-MM-DD，而且真的有那一天：${date}`;
      }
    }
    if (from !== undefined && to !== undefined && from > to) {
      return `開始的日期 ${from} 晚於結束的 ${to}。`;
    }
    return {
      ...(from !== undefined && { from: calendar.startOf(from) }),
      ...(to !== undefined && { to: calendar.startOf(addDays(to, 1)) }),
    };
  }

  async function preview(search: URLSearchParams): Promise<Response> {
    const extra = [...search.keys()].find((key) => !['from', 'to', 'askedBefore'].includes(key));
    if (extra !== undefined) return invalid(`只收 from、to、askedBefore，不收 ${extra}`);
    const askedBefore = search.get('askedBefore') ?? '';
    if (!/^\d{1,15}$/u.test(askedBefore)) return invalid('askedBefore 要是毫秒的整數');
    const range = rangeOf({
      from: search.get('from') ?? undefined,
      to: search.get('to') ?? undefined,
    });
    if (typeof range === 'string') return invalid(range);
    const plan = await backfill.plan(range, Number(askedBefore));
    if (plan.state !== 'ready') return json(200, plan satisfies LabelBackfillPreviewResponse);
    const { state, unlabeled, relabel, deleted, open, unreadable } = plan;
    return json(200, {
      state,
      unlabeled,
      relabel,
      deleted,
      open,
      unreadable,
    } satisfies LabelBackfillPreviewResponse);
  }

  async function start(
    actor: AccountPrincipal,
    command: Extract<LabelBackfillCommand, { action: 'start' }>,
  ): Promise<Response> {
    const range = rangeOf(command);
    if (typeof range === 'string') return invalid(range);
    const { askedBefore, expected } = command;
    const result = await backfill.start({ range, askedBefore, expected, actor });
    if (result.ok) return json(200, backfill.status());
    switch (result.error) {
      case 'busy':
        return routeError(409, { error: 'busy', status: backfill.status() });
      case 'not_ready':
      case 'unavailable':
        return routeError(503, { error: result.error });
      default:
        return routeError(409, { error: result.error });
    }
  }

  async function command(request: Request, actor: AccountPrincipal): Promise<Response> {
    const body = await readJsonObject(request, MAX_BODY_BYTES);
    if (!body.ok) {
      return body.reason === 'content_type' ? notJson() : invalid(`本文讀不了：${body.reason}`);
    }
    const parsed = LabelBackfillCommandSchema.safeParse(body.record);
    if (!parsed.success) return invalid('本文不合宣告');
    if (parsed.data.action === 'start') return start(actor, parsed.data);
    return (await backfill.stop(parsed.data.id, actor))
      ? json(200, backfill.status())
      : routeError(409, { error: 'not_running', status: backfill.status() });
  }

  return {
    async handle(request) {
      const { trustedHosts, bindHost, scheme } = options;
      if (!isTrustedWireRequest(request.headers, trustedHosts, bindHost, scheme)) {
        return plain(403, 'untrusted host or origin');
      }
      const { pathname, searchParams } = new URL(request.url);
      const actor = options.authenticate(request.headers);
      if (actor === undefined) return plain(401, 'unauthorized');
      if (!roleMayReach(actor.role, pathname)) return json(403, { error: 'forbidden' });
      const previewing = pathname === LABEL_BACKFILL_PREVIEW_PATH;
      if (request.method === 'POST' && !previewing) return command(request, actor);
      if (request.method !== 'GET') {
        return plain(405, 'method not allowed', { allow: previewing ? 'GET' : 'GET, POST' });
      }
      const type = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
      if (type !== 'application/json') return notJson();
      return previewing ? preview(searchParams) : json(200, backfill.status());
    },
  };
}
