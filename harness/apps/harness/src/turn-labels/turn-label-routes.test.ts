import { TURN_LABEL_CORRECTIONS_PATH, TURN_TOPICS_PATH } from '@nexus/wire';
import type { AccountRole } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import type { AccountAuditRecord } from '../accounts/account-audit.js';
import type { ThreadOwner } from '../embed/thread-owner.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import type { AccountPrincipal } from '../wire-principal.js';
import { createTurnTopicStore, DEFAULT_TURN_TOPICS } from './topic-list.js';
import { createTurnLabelRoutes, mayCorrectThread } from './turn-label-routes.js';
import type { TurnLabelCorrectionInput, TurnLabelWriter } from './turn-label-writer.js';

const { tempDir } = useTempDirs();
const HOST = 'localhost:8787';

const ROLES: Readonly<Record<string, AccountRole>> = {
  alice: 'user',
  buyer: 'buyer-admin',
  buyer2: 'buyer-admin',
  dev: 'developer-admin',
  dev2: 'developer-admin',
};

const THREADS: Readonly<Record<string, ThreadOwner | undefined>> = {
  'of-alice': { kind: 'account', userId: 'alice' },
  'of-buyer': { kind: 'account', userId: 'buyer' },
  'of-buyer2': { kind: 'account', userId: 'buyer2' },
  'of-dev': { kind: 'account', userId: 'dev' },
  'of-gone': { kind: 'account', userId: 'gone' },
  embed: { userId: 'u', embedder: 'e', loginSessionSha256: 'x' },
  legacy: undefined,
};

function principal(who: string): AccountPrincipal {
  const role = ROLES[who];
  if (role === undefined) throw new Error(who);
  return { kind: 'account', accountId: who, role, loginId: `login-${who}` };
}

function setup(options: { auditFails?: boolean; writer?: Partial<TurnLabelWriter> } = {}) {
  const home = tempDir('nexus-turn-label-routes-');
  const audits: AccountAuditRecord[] = [];
  const corrections: { threadId: string; input: TurnLabelCorrectionInput }[] = [];
  const order: string[] = [];
  const topics = createTurnTopicStore(home);
  const writer: TurnLabelWriter = {
    async correct(threadId, input) {
      order.push('write');
      corrections.push({ threadId, input });
      return {
        ok: true,
        label: {
          turnSeq: input.turnSeq,
          topic: input.topic ?? 'general',
          status: input.status ?? 'answered',
          topicsVersion: input.topicsVersion,
        },
      };
    },
    backfill: () => Promise.reject(new Error('不該補標')),
    ...options.writer,
  };
  const routes = createTurnLabelRoutes({
    authenticate: (headers) => {
      const who = headers.get('x-who');
      return who === null ? undefined : principal(who);
    },
    topics,
    writer,
    access: async (threadId) =>
      threadId in THREADS
        ? { profile: 'full', ...(THREADS[threadId] !== undefined && { owner: THREADS[threadId] }) }
        : undefined,
    roleOf: (accountId) => ROLES[accountId],
    audit: {
      async record(entry) {
        order.push('audit');
        if (options.auditFails === true) throw new Error('磁碟滿了');
        audits.push(entry);
      },
      close: async () => undefined,
    },
  });
  const call = (
    who: string | undefined,
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<Response> => {
    const method = init.method ?? 'POST';
    return routes.handle(
      new Request(`http://${HOST}${path}`, {
        method,
        headers: {
          host: HOST,
          'content-type': 'application/json',
          ...(who !== undefined && { 'x-who': who }),
        },
        ...(method !== 'GET' && { body: JSON.stringify(init.body ?? {}) }),
      }),
    );
  };
  const correct = (who: string, threadId: string, extra: Record<string, unknown> = {}) =>
    call(who, TURN_LABEL_CORRECTIONS_PATH, {
      body: { threadId, turnSeq: 3, status: 'unanswered', ...extra },
    });
  return { call, correct, audits, corrections, order, topics };
}

describe('mayCorrectThread：讀得到才改得到（ADR 0004〈對話〉）', () => {
  it('開發者管理員任何一條都可以', () => {
    for (const owner of Object.values(THREADS)) {
      expect(mayCorrectThread(principal('dev'), owner, undefined)).toBe(true);
    }
  });

  it('買方管理員只改一般使用者的與自己的', () => {
    const buyer = principal('buyer');
    expect(mayCorrectThread(buyer, THREADS['of-alice'], 'user')).toBe(true);
    expect(mayCorrectThread(buyer, THREADS['of-buyer'], 'buyer-admin')).toBe(true);
    expect(mayCorrectThread(buyer, THREADS['of-buyer2'], 'buyer-admin')).toBe(false);
    expect(mayCorrectThread(buyer, THREADS['of-dev'], 'developer-admin')).toBe(false);
    expect(mayCorrectThread(buyer, THREADS['of-gone'], undefined)).toBe(false);
    expect(mayCorrectThread(buyer, THREADS['embed'], undefined)).toBe(false);
    expect(mayCorrectThread(buyer, undefined, undefined)).toBe(false);
  });

  it('一般使用者一條都不行', () => {
    expect(mayCorrectThread(principal('alice'), THREADS['of-alice'], 'user')).toBe(false);
  });
});

describe('人工更正的路由', () => {
  it('買方管理員改開發者管理員的對話：回 404、不記稽核、不寫', async () => {
    const rig = setup();
    const response = await rig.correct('buyer', 'of-dev');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'thread_not_found' });
    expect(rig.audits).toEqual([]);
    expect(rig.corrections).toEqual([]);
  });

  it('買方管理員改別的買方管理員的對話：回 404、不記稽核、不寫', async () => {
    const rig = setup();
    const response = await rig.correct('buyer', 'of-buyer2');
    expect(response.status).toBe(404);
    expect(rig.audits).toEqual([]);
    expect(rig.corrections).toEqual([]);
  });

  it('買方管理員改一般使用者的：先記稽核再寫，回寫下的標籤', async () => {
    const rig = setup();
    const response = await rig.correct('buyer', 'of-alice', { topic: 'policy' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      turnSeq: 3,
      topic: 'policy',
      status: 'unanswered',
      topicsVersion: DEFAULT_TURN_TOPICS.version,
    });
    expect(rig.order).toEqual(['audit', 'write']);
    expect(rig.audits).toEqual([
      {
        event: 'turn_label_correct',
        threadId: 'of-alice',
        turnSeq: 3,
        topic: 'policy',
        status: 'unanswered',
        by: 'buyer',
        byLoginId: 'login-buyer',
      },
    ]);
    expect(rig.corrections).toEqual([
      {
        threadId: 'of-alice',
        input: {
          turnSeq: 3,
          topic: 'policy',
          status: 'unanswered',
          topicsVersion: DEFAULT_TURN_TOPICS.version,
          by: 'buyer',
        },
      },
    ]);
  });

  it('開發者管理員改另一位開發者管理員的、嵌入的、沒記擁有者的：都放行', async () => {
    const rig = setup();
    for (const threadId of ['of-dev', 'embed', 'legacy']) {
      expect((await rig.correct('dev2', threadId)).status).toBe(200);
    }
    expect(rig.corrections.map(({ threadId }) => threadId)).toEqual(['of-dev', 'embed', 'legacy']);
  });

  it('不存在的 thread 與讀不到的回同一個 404', async () => {
    const rig = setup();
    const response = await rig.correct('dev', 'nope');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'thread_not_found' });
  });

  it('稽核寫不進去：回 503，不寫', async () => {
    const rig = setup({ auditFails: true });
    const response = await rig.correct('dev', 'of-alice');
    expect(response.status).toBe(503);
    expect(rig.order).toEqual(['audit']);
    expect(rig.corrections).toEqual([]);
  });

  it('主題不在清單上回 400；`other` 永遠可以', async () => {
    const rig = setup();
    const bad = await rig.correct('dev', 'of-alice', { topic: 'nope' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe('invalid');
    expect((await rig.correct('dev', 'of-alice', { topic: 'other' })).status).toBe(200);
    expect(rig.audits).toHaveLength(1);
  });

  it('本文多一格回 400（嚴格解析）', async () => {
    const rig = setup();
    const response = await rig.correct('dev', 'of-alice', { extra: 1 });
    expect(response.status).toBe(400);
    expect(rig.audits).toEqual([]);
  });

  it('寫者說那一題不在：回 404 turn_not_found（稽核已記）', async () => {
    const rig = setup({
      writer: { correct: async () => ({ ok: false, error: 'turn_not_found' }) },
    });
    const response = await rig.correct('dev', 'of-alice');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'turn_not_found' });
    expect(rig.audits).toHaveLength(1);
  });

  it('寫者交不過去：回 503', async () => {
    const rig = setup({ writer: { correct: async () => ({ ok: false, error: 'unavailable' }) } });
    expect((await rig.correct('dev', 'of-alice')).status).toBe(503);
  });

  it('一般使用者 403、沒登入 401', async () => {
    const rig = setup();
    expect((await rig.correct('alice', 'of-alice')).status).toBe(403);
    expect((await rig.call(undefined, TURN_LABEL_CORRECTIONS_PATH)).status).toBe(401);
    expect(rig.audits).toEqual([]);
  });

  it('別的方法 405', async () => {
    const rig = setup();
    expect((await rig.call('dev', TURN_LABEL_CORRECTIONS_PATH, { method: 'PUT' })).status).toBe(
      405,
    );
  });
});

describe('主題清單的路由', () => {
  const NEW_TOPICS = [{ id: 'leave', label: '請假' }];

  it('兩種管理員都讀得到、改得到；每一次改都先記稽核', async () => {
    const rig = setup();
    const read = await rig.call('buyer', TURN_TOPICS_PATH, { method: 'GET' });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(DEFAULT_TURN_TOPICS);
    const put = await rig.call('buyer', TURN_TOPICS_PATH, {
      method: 'PUT',
      body: { ifVersion: DEFAULT_TURN_TOPICS.version, topics: NEW_TOPICS },
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({
      version: DEFAULT_TURN_TOPICS.version + 1,
      topics: NEW_TOPICS,
    });
    const again = await rig.call('dev', TURN_TOPICS_PATH, {
      method: 'PUT',
      body: { ifVersion: DEFAULT_TURN_TOPICS.version + 1, topics: DEFAULT_TURN_TOPICS.topics },
    });
    expect(again.status).toBe(200);
    expect(rig.audits.map((entry) => [entry.event, (entry as { by: string }).by])).toEqual([
      ['turn_topics_update', 'buyer'],
      ['turn_topics_update', 'dev'],
    ]);
  });

  it('版本對不上：409 帶現在那一份，不記稽核、不寫', async () => {
    const rig = setup();
    const response = await rig.call('dev', TURN_TOPICS_PATH, {
      method: 'PUT',
      body: { ifVersion: 99, topics: NEW_TOPICS },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'version_conflict',
      current: DEFAULT_TURN_TOPICS,
    });
    expect(rig.audits).toEqual([]);
    expect(await rig.topics.read()).toEqual(DEFAULT_TURN_TOPICS);
  });

  it('稽核寫不進去：503，清單不變', async () => {
    const rig = setup({ auditFails: true });
    const response = await rig.call('dev', TURN_TOPICS_PATH, {
      method: 'PUT',
      body: { ifVersion: DEFAULT_TURN_TOPICS.version, topics: NEW_TOPICS },
    });
    expect(response.status).toBe(503);
    expect(await rig.topics.read()).toEqual(DEFAULT_TURN_TOPICS);
  });

  it('一般使用者讀也不行（403）', async () => {
    const rig = setup();
    expect((await rig.call('alice', TURN_TOPICS_PATH, { method: 'GET' })).status).toBe(403);
  });
});
