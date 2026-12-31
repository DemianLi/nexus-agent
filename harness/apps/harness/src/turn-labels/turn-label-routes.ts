/**
 * 前台的每輪標籤管理路由（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）：主題清單的讀、整份換掉與一次一個動作（`TURN_TOPICS_PATH`），人工更正（`TURN_LABEL_CORRECTIONS_PATH`）。
 *
 * **為什麼在前台、不在 thread 的 RPC 裡**：RPC 那一族（`/threads/:id/commands/:method`）的閘門只讓擁有者進，更正卻是管理員改別人的對話；
 * 主題清單也不屬於任何一條 thread。帳號、稽核檔、主題清單都只在前台，所以這兩支跟帳號管理路由一樣掛在前台，寫日誌的那一步交給持有寫租約的行程
 * （`./turn-label-writer.ts`）。
 *
 * ## 誰能做什麼
 *
 * 兩支都只給兩種管理員（`route-roles.ts` 的 `ADMINS`）。更正照 ADR 0004〈對話〉的讀取權限，讀得到才改得到：
 *
 * - 開發者管理員：任何一條（帳號的、嵌入的、沒記擁有者的舊對話）。
 * - 買方管理員：擁有者是一般使用者帳號的，與自己的。開發者管理員或別的買方管理員的、嵌入的、沒記擁有者的一律拒。
 *
 * 讀不到與不存在回同一個 `thread_not_found`，免得拿更正探別人的 thread 在不在。
 *
 * ## 稽核
 *
 * 每一次改都**先記再寫**（記進 `account-audit.jsonl`）：記不進去就不寫、回 503。記了而後面的寫沒成（版本衝突、那一題不在、交不過去）時紀錄留著，回應講沒寫成。
 *
 * @module
 */

import {
  isActiveTopic,
  OTHER_TOPIC_ID,
  TURN_LABEL_CORRECTIONS_PATH,
  TURN_TOPICS_PATH,
  TurnLabelCorrectSchema,
  TurnTopicActionSchema,
  TurnTopicsPutSchema,
} from '@nexus/wire';
import type {
  AccountRole,
  TurnLabelCorrectionResponse,
  TurnLabelRouteError,
  TurnTopic,
} from '@nexus/wire';
import type { z } from 'zod';

import type { AccountAudit, AccountAuditRecord } from '../accounts/account-audit.js';
import { json, plain, readJsonObject } from '../embed/http.js';
import type { ThreadOwner } from '../embed/thread-owner.js';
import { isTrustedWireRequest } from '../request-trust.js';
import { roleMayReach } from '../route-roles.js';
import type { ThreadProfile } from '../embed/profile.js';
import type { AccountPrincipal } from '../wire-principal.js';
import { changedLabelTaken } from './topic-actions.js';
import type { TurnTopicStore } from './topic-list.js';
import type { TurnLabelWriteError, TurnLabelWriter } from './turn-label-writer.js';

const MAX_BODY_BYTES = 64 * 1024;
/** 清單 `PUT` 的本文上限：1,000 個主題、名稱每個字元都寫成 `\uXXXX` 也放得下。 */
const MAX_TOPICS_BODY_BYTES = 1024 * 1024;

export interface TurnLabelRoutesOptions {
  readonly authenticate: (headers: Headers) => AccountPrincipal | undefined;
  readonly topics: TurnTopicStore;
  readonly writer: TurnLabelWriter;
  /** 一條 thread 的設定檔與擁有者；沒有這條回 `undefined`。 */
  readonly access: (
    threadId: string,
  ) => Promise<{ readonly profile: ThreadProfile; readonly owner?: ThreadOwner } | undefined>;
  /** 一個帳號的角色；沒有這個帳號回 `undefined`。 */
  readonly roleOf: (accountId: string) => AccountRole | undefined;
  readonly audit: AccountAudit;
  readonly trustedHosts?: readonly string[];
  readonly bindHost?: string;
  readonly scheme?: 'http:' | 'https:';
  readonly warn?: (line: string) => void;
}

export interface TurnLabelRoutes {
  handle(request: Request): Promise<Response>;
}

/** 這兩支的路徑。 */
export function isTurnLabelPath(pathname: string): boolean {
  return pathname === TURN_TOPICS_PATH || pathname === TURN_LABEL_CORRECTIONS_PATH;
}

/**
 * 這個管理員讀不讀得到（所以改不改得到）這條 thread。規則見檔頭〈誰能做什麼〉。
 *
 * @param ownerRole - 擁有者是帳號時那個帳號的角色；帳號已經不在時是 `undefined`（買方管理員不能改）。
 */
export function mayCorrectThread(
  actor: AccountPrincipal,
  owner: ThreadOwner | undefined,
  ownerRole: AccountRole | undefined,
): boolean {
  if (actor.role === 'developer-admin') return true;
  if (actor.role !== 'buyer-admin') return false;
  if (owner?.kind !== 'account') return false;
  return owner.userId === actor.accountId || ownerRole === 'user';
}

const WRITE_ERROR_STATUS: Readonly<Record<TurnLabelWriteError, number>> = {
  thread_not_found: 404,
  turn_not_found: 404,
  label_missing: 409,
  unavailable: 503,
};

function routeError(status: number, body: TurnLabelRouteError): Response {
  return json(status, body);
}

function invalid(message: string): Response {
  return routeError(400, { error: 'invalid', message });
}

function zodMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return '本文不合宣告';
  const at = issue.path.length === 0 ? '' : `${issue.path.join('.')}：`;
  return `${at}${issue.message}`;
}

export function createTurnLabelRoutes(options: TurnLabelRoutesOptions): TurnLabelRoutes {
  const warn = options.warn ?? (() => undefined);

  async function record(entry: AccountAuditRecord): Promise<boolean> {
    try {
      await options.audit.record(entry);
      return true;
    } catch (error) {
      warn(`[每輪標籤] 稽核紀錄寫不進去：${String(error)}`);
      return false;
    }
  }

  function auditUnavailable(): Response {
    return routeError(503, { error: 'unavailable', message: '稽核紀錄寫不進去，沒有改' });
  }

  async function readBody(
    request: Request,
    maxBytes = MAX_BODY_BYTES,
  ): Promise<Readonly<Record<string, unknown>> | Response> {
    const body = await readJsonObject(request, maxBytes);
    if (!body.ok) {
      return body.reason === 'content_type'
        ? plain(415, 'content type must be application/json')
        : invalid(`本文讀不了：${body.reason}`);
    }
    return body.record;
  }

  async function getTopics(request: Request): Promise<Response> {
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json')
      return plain(415, 'content type must be application/json');
    return json(200, await options.topics.read());
  }

  async function putTopics(request: Request, actor: AccountPrincipal): Promise<Response> {
    const body = await readBody(request, MAX_TOPICS_BODY_BYTES);
    if (body instanceof Response) return body;
    const parsed = TurnTopicsPutSchema.safeParse(body);
    if (!parsed.success) return invalid(zodMessage(parsed.error));
    const { ifVersion, topics } = parsed.data;
    const current = await options.topics.read();
    if (current.version !== ifVersion) {
      return routeError(409, { error: 'version_conflict', current });
    }
    const sent = new Set(topics.map((topic) => topic.id));
    const missing = current.topics.find((topic) => !sent.has(topic.id));
    if (missing !== undefined) {
      return invalid(`少了現有的主題 "${missing.id}"：主題不能刪除，只能停用（disabled: true）`);
    }
    const taken = changedLabelTaken(current.topics, topics);
    if (taken !== undefined) {
      return routeError(409, { error: 'label_taken', message: taken, current });
    }
    if (!(await recordTopics(actor, ifVersion, topics))) return auditUnavailable();
    const written = await options.topics.write(ifVersion, topics);
    if (!written.ok)
      return routeError(409, { error: 'version_conflict', current: written.current });
    return json(200, written.list);
  }

  const recordTopics = (
    actor: AccountPrincipal,
    ifVersion: number,
    topics: readonly TurnTopic[],
  ): Promise<boolean> =>
    record({
      event: 'turn_topics_update',
      ifVersion,
      topics,
      by: actor.accountId,
      byLoginId: actor.loginId,
    });

  async function changeTopic(request: Request, actor: AccountPrincipal): Promise<Response> {
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const parsed = TurnTopicActionSchema.safeParse(body);
    if (!parsed.success) return invalid(zodMessage(parsed.error));
    const result = await options.topics.apply(parsed.data, (ifVersion, topics) =>
      recordTopics(actor, ifVersion, topics),
    );
    if (result.ok) return json(200, result.list);
    switch (result.error) {
      case 'refused':
        return auditUnavailable();
      case 'invalid':
        return invalid(result.message);
      case 'label_taken':
        return routeError(409, {
          error: 'label_taken',
          message: result.message,
          current: result.current,
        });
      case 'version_conflict':
        return routeError(409, { error: 'version_conflict', current: result.current });
    }
  }

  async function correct(request: Request, actor: AccountPrincipal): Promise<Response> {
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const parsed = TurnLabelCorrectSchema.safeParse(body);
    if (!parsed.success) return invalid(zodMessage(parsed.error));
    const { threadId, turnSeq, topics: ids, status } = parsed.data;
    const topics = await options.topics.read();
    const active = new Set(topics.topics.filter(isActiveTopic).map((each) => each.id));
    const unknown = ids?.find((id) => id !== OTHER_TOPIC_ID && !active.has(id));
    if (unknown !== undefined) {
      return invalid(`"${unknown}" 不是第 ${String(topics.version)} 版主題清單裡使用中的主題`);
    }
    let access;
    try {
      access = await options.access(threadId);
    } catch (error) {
      warn(`[每輪標籤] thread "${threadId}" 的擁有者讀不了：${String(error)}`);
      return routeError(503, { error: 'unavailable', message: '讀不到這條 thread 的擁有者' });
    }
    const owner = access?.owner;
    const ownerRole = owner?.kind === 'account' ? options.roleOf(owner.userId) : undefined;
    if (access === undefined || !mayCorrectThread(actor, owner, ownerRole)) {
      return routeError(404, { error: 'thread_not_found' });
    }
    const audited = await record({
      event: 'turn_label_correct',
      threadId,
      turnSeq,
      ...(ids !== undefined && { topics: ids }),
      ...(status !== undefined && { status }),
      by: actor.accountId,
      byLoginId: actor.loginId,
    });
    if (!audited) return auditUnavailable();
    const result = await options.writer.correct(threadId, {
      turnSeq,
      topicsVersion: topics.version,
      by: actor.accountId,
      ...(ids !== undefined && { topics: ids }),
      ...(status !== undefined && { status }),
    });
    if (!result.ok) {
      const error = result.error;
      return error === 'unavailable'
        ? routeError(503, {
            error,
            message: '交不到這條 thread 的寫入方，或讀不懂它的回答；不確定有沒有改，重新讀過再試',
          })
        : routeError(WRITE_ERROR_STATUS[error], { error });
    }
    const response: TurnLabelCorrectionResponse = result.label;
    return json(200, response);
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
      const { pathname } = new URL(request.url);
      const actor = options.authenticate(request.headers);
      if (actor === undefined) return plain(401, 'unauthorized');
      if (!roleMayReach(actor.role, pathname)) return json(403, { error: 'forbidden' });
      if (pathname === TURN_TOPICS_PATH) {
        if (request.method === 'GET') return getTopics(request);
        if (request.method === 'PUT') return putTopics(request, actor);
        if (request.method === 'POST') return changeTopic(request, actor);
        return plain(405, 'method not allowed', { allow: 'GET, PUT, POST' });
      }
      if (pathname === TURN_LABEL_CORRECTIONS_PATH) {
        if (request.method === 'POST') return correct(request, actor);
        return plain(405, 'method not allowed', { allow: 'POST' });
      }
      return plain(404, 'not found');
    },
  };
}
