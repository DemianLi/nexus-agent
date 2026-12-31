import { TURN_LABEL_CORRECTIONS_PATH, TURN_TOPICS_PATH } from '@nexus/wire';
import type { AccountRole, TurnTopic } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import type { AccountAuditRecord } from '../accounts/account-audit.js';
import type { ThreadOwner } from '../embed/thread-owner.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import type { AccountPrincipal } from '../wire-principal.js';
import { createTurnTopicStore, DEFAULT_TURN_TOPICS } from './topic-list.js';
import { createTurnLabelRoutes, isTurnLabelPath, mayCorrectThread } from './turn-label-routes.js';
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

function setup(
  options: {
    auditFails?: boolean;
    onAudit?: () => Promise<void>;
    writer?: Partial<TurnLabelWriter>;
  } = {},
) {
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
          topic: input.topics?.[0] ?? 'general',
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
        await options.onAudit?.();
      },
      close: async () => undefined,
    },
  });
  const call = (
    who: string | undefined,
    path: string,
    init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> => {
    const method = init.method ?? 'POST';
    return routes.handle(
      new Request(`http://${HOST}${path}`, {
        method,
        headers: {
          host: HOST,
          'content-type': 'application/json',
          ...(who !== undefined && { 'x-who': who }),
          ...init.headers,
        },
        ...(method !== 'GET' &&
          method !== 'HEAD' && {
            body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body ?? {}),
          }),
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
    const response = await rig.correct('buyer', 'of-alice', { topics: ['policy'] });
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
        topics: ['policy'],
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
          topics: ['policy'],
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
    const bad = await rig.correct('dev', 'of-alice', { topics: ['nope'] });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe('invalid');
    expect((await rig.correct('dev', 'of-alice', { topics: ['other'] })).status).toBe(200);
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
  const NEW_TOPICS = [...DEFAULT_TURN_TOPICS.topics, { id: 'leave', label: '請假' }];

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
      addedVersion: DEFAULT_TURN_TOPICS.version + 1,
      topics: NEW_TOPICS,
    });
    const again = await rig.call('dev', TURN_TOPICS_PATH, {
      method: 'PUT',
      body: { ifVersion: DEFAULT_TURN_TOPICS.version + 1, topics: NEW_TOPICS },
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

describe('路由的門與本文', () => {
  it('只認這兩支路徑', () => {
    expect(isTurnLabelPath(TURN_TOPICS_PATH)).toBe(true);
    expect(isTurnLabelPath(TURN_LABEL_CORRECTIONS_PATH)).toBe(true);
    expect(isTurnLabelPath('/admin/turn-topics/x')).toBe(false);
    expect(isTurnLabelPath('/admin/accounts')).toBe(false);
  });

  it('不是本機來源的請求：403，不認人、不記稽核', async () => {
    const rig = setup();
    const untrusted: Record<string, string>[] = [
      { origin: 'http://evil.example' },
      { 'sec-fetch-site': 'cross-site' },
      { host: 'evil.example' },
    ];
    for (const headers of untrusted) {
      const response = await rig.call('dev', TURN_LABEL_CORRECTIONS_PATH, {
        body: { threadId: 'of-alice', turnSeq: 3, status: 'unanswered' },
        headers,
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toBe('untrusted host or origin');
    }
    expect(rig.audits).toEqual([]);
    expect(rig.corrections).toEqual([]);
  });

  it('不是 JSON 的本文：兩支都 415，讀清單也一樣', async () => {
    const rig = setup();
    const headers = { 'content-type': 'text/plain' };
    for (const response of [
      await rig.call('dev', TURN_LABEL_CORRECTIONS_PATH, { body: '{}', headers }),
      await rig.call('dev', TURN_TOPICS_PATH, { method: 'PUT', body: '{}', headers }),
      await rig.call('dev', TURN_TOPICS_PATH, { method: 'GET', headers }),
    ]) {
      expect(response.status).toBe(415);
      expect(await response.text()).toBe('content type must be application/json');
    }
    expect(rig.audits).toEqual([]);
  });

  it('讀不了的本文：400 帶原因', async () => {
    const rig = setup();
    const response = await rig.call('dev', TURN_LABEL_CORRECTIONS_PATH, { body: '[1]' });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid', message: '本文讀不了：body_shape' });
  });

  it('本文不合宣告：訊息指出哪一格；多出的格不帶前綴', async () => {
    const rig = setup();
    const field = await rig.correct('dev', 'of-alice', { turnSeq: 'x' });
    expect(field.status).toBe(400);
    expect(((await field.json()) as { message: string }).message).toMatch(/^turnSeq：/u);
    const extra = await rig.correct('dev', 'of-alice', { extra: 1 });
    const message = ((await extra.json()) as { message: string }).message;
    expect(message).not.toMatch(/：/u);
    expect(message).toMatch(/extra/u);
  });

  it('改清單的本文不合宣告：400，不記稽核、清單不變', async () => {
    const rig = setup();
    const response = await rig.call('dev', TURN_TOPICS_PATH, {
      method: 'PUT',
      body: { ifVersion: DEFAULT_TURN_TOPICS.version, topics: 'x' },
    });
    expect(response.status).toBe(400);
    expect(rig.audits).toEqual([]);
    expect(await rig.topics.read()).toEqual(DEFAULT_TURN_TOPICS);
  });

  it('稽核記完、寫之前清單被別人改了：409 帶現在那一份', async () => {
    const late: { topics?: ReturnType<typeof createTurnTopicStore> } = {};
    const rig = setup({
      onAudit: async () => {
        await late.topics?.write(DEFAULT_TURN_TOPICS.version, [{ id: 'race', label: '搶先' }]);
      },
    });
    late.topics = rig.topics;
    const response = await rig.call('dev', TURN_TOPICS_PATH, {
      method: 'PUT',
      body: { ifVersion: DEFAULT_TURN_TOPICS.version, topics: DEFAULT_TURN_TOPICS.topics },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'version_conflict',
      current: {
        version: DEFAULT_TURN_TOPICS.version + 1,
        addedVersion: DEFAULT_TURN_TOPICS.version + 1,
        topics: [{ id: 'race', label: '搶先' }],
      },
    });
  });

  it('清單那支別的方法 405、別的路徑 404', async () => {
    const rig = setup();
    const remove = await rig.call('dev', TURN_TOPICS_PATH, { method: 'DELETE' });
    expect(remove.status).toBe(405);
    expect(remove.headers.get('allow')).toBe('GET, PUT, POST');
    const other = await rig.call('dev', '/admin/turn-nope', {
      body: { threadId: 'of-alice', turnSeq: 3, status: 'unanswered' },
    });
    expect(other.status).toBe(404);
    expect(rig.corrections).toEqual([]);
  });

  it('只給一格：稽核與交給寫者的都只帶那一格', async () => {
    const rig = setup();
    expect((await rig.correct('dev', 'of-alice')).status).toBe(200);
    expect(
      (await rig.correct('dev', 'of-alice', { status: undefined, topics: ['policy'] })).status,
    ).toBe(200);
    expect(rig.audits.map((entry) => Object.keys(entry))).toStrictEqual([
      ['event', 'threadId', 'turnSeq', 'status', 'by', 'byLoginId'],
      ['event', 'threadId', 'turnSeq', 'topics', 'by', 'byLoginId'],
    ]);
    expect(rig.corrections.map(({ input }) => Object.keys(input))).toStrictEqual([
      ['turnSeq', 'topicsVersion', 'by', 'status'],
      ['turnSeq', 'topicsVersion', 'by', 'topics'],
    ]);
  });

  it('主題與答了沒都沒給：400，不記稽核', async () => {
    const rig = setup();
    const response = await rig.correct('dev', 'of-alice', { status: undefined });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid',
      message: 'topics 與 status 至少給一格',
    });
    expect(rig.audits).toEqual([]);
  });

  it('寫者交不過去的 503 說不確定有沒有改', async () => {
    const rig = setup({ writer: { correct: async () => ({ ok: false, error: 'unavailable' }) } });
    const response = await rig.correct('dev', 'of-alice');
    expect(await response.json()).toEqual({
      error: 'unavailable',
      message: '交不到這條 thread 的寫入方，或讀不懂它的回答；不確定有沒有改，重新讀過再試',
    });
  });
});

describe('主題只能停用不能刪', () => {
  const put = (rig: ReturnType<typeof setup>, topics: unknown, ifVersion = 1) =>
    rig.call('dev', TURN_TOPICS_PATH, { method: 'PUT', body: { ifVersion, topics } });

  it('少送一個 id：400，不記稽核、不寫', async () => {
    const rig = setup();
    const response = await put(rig, DEFAULT_TURN_TOPICS.topics.slice(1));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { message: string }).message).toContain('只能停用');
    expect(rig.audits).toEqual([]);
    expect(await rig.topics.read()).toEqual(DEFAULT_TURN_TOPICS);
  });

  it('更正只收使用中的：停用與併掉的回 400', async () => {
    const rig = setup();
    const [first, second, ...rest] = DEFAULT_TURN_TOPICS.topics;
    expect(
      (
        await put(rig, [
          { ...first!, disabled: true },
          { ...second!, mergedInto: rest[0]!.id },
          ...rest,
        ])
      ).status,
    ).toBe(200);
    for (const id of [first!.id, second!.id]) {
      expect((await rig.correct('dev', 'of-alice', { topics: [id] })).status).toBe(400);
    }
    expect((await rig.correct('dev', 'of-alice', { topics: [rest[0]!.id] })).status).toBe(200);
  });

  it('1,000 個主題、名稱全寫成跳脫序列的本文放得下；超過 1 MiB 不收', async () => {
    const rig = setup();
    const topics = [
      ...DEFAULT_TURN_TOPICS.topics,
      ...Array.from({ length: 1000 - DEFAULT_TURN_TOPICS.topics.length }, (_, index) => ({
        id: `t${String(index)}`.padEnd(64, 'x'),
        label: String(index).padStart(100, '甲'),
        disabled: true,
      })),
    ];
    const escaped = JSON.stringify({ ifVersion: 1, topics }).replaceAll('甲', '\\u7532');
    expect(escaped.length).toBeGreaterThan(64 * 1024);
    const response = await rig.call('dev', TURN_TOPICS_PATH, { method: 'PUT', body: escaped });
    expect(response.status).toBe(200);
    const huge = await rig.call('dev', TURN_TOPICS_PATH, {
      method: 'PUT',
      body: `${' '.repeat(1024 * 1024)}{}`,
    });
    expect(((await huge.json()) as { message: string }).message).toContain('body_too_large');
  });

  it('放寬的只有清單：更正的本文超過 64 KiB 不收', async () => {
    const rig = setup();
    const response = await rig.correct('dev', 'of-alice', { pad: 'x'.repeat(64 * 1024) });
    expect(((await response.json()) as { message: string }).message).toContain('body_too_large');
  });
});

describe('一次一個動作', () => {
  const [POLICY, PROCEDURE] = DEFAULT_TURN_TOPICS.topics as [TurnTopic, TurnTopic];
  const act = (rig: ReturnType<typeof setup>, body: unknown, who = 'buyer') =>
    rig.call(who, TURN_TOPICS_PATH, { body });

  it('先記稽核再寫：記的是改之前的版本與改完的整份，回新的清單', async () => {
    const rig = setup();
    const response = await act(rig, { action: 'add', label: '薪資' });
    expect(response.status).toBe(200);
    const topics = [...DEFAULT_TURN_TOPICS.topics, { id: 't7', label: '薪資' }];
    expect(await response.json()).toEqual({ version: 2, addedVersion: 2, topics });
    expect(await rig.topics.read()).toEqual({ version: 2, addedVersion: 2, topics });
    expect(rig.audits).toEqual([
      {
        event: 'turn_topics_update',
        ifVersion: 1,
        topics,
        by: 'buyer',
        byLoginId: 'login-buyer',
      },
    ]);
  });

  it('兩個人同時改不同的標籤：兩個都留著', async () => {
    const rig = setup();
    const results = await Promise.all([
      act(rig, { action: 'rename', topic: POLICY, label: '法規' }, 'dev'),
      act(rig, { action: 'rename', topic: PROCEDURE, label: '申請' }),
      act(rig, { action: 'add', label: '薪資' }),
    ]);
    expect(results.map(({ status }) => status)).toEqual([200, 200, 200]);
    const { version, topics } = await rig.topics.read();
    expect(version).toBe(4);
    expect(topics.map(({ label }) => label)).toEqual([
      '法規',
      '申請',
      ...DEFAULT_TURN_TOPICS.topics.slice(2).map(({ label }) => label),
      '薪資',
    ]);
  });

  it('兩個人同時改同一個：後送的回 409 與現在的內容，不蓋掉、不記稽核', async () => {
    const rig = setup();
    await act(rig, { action: 'rename', topic: POLICY, label: '法規' }, 'dev');
    const late = await act(rig, { action: 'disable', topic: POLICY });
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({
      error: 'version_conflict',
      current: await rig.topics.read(),
    });
    expect((await rig.topics.read()).topics[0]).toEqual({ ...POLICY, label: '法規' });
    expect(rig.audits).toHaveLength(1);
  });

  it('兩個人同時新增同名：只有一個做成', async () => {
    const rig = setup();
    const results = await Promise.all([
      act(rig, { action: 'add', label: '薪資' }, 'dev'),
      act(rig, { action: 'add', label: '薪資' }),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    const refused = results.find(({ status }) => status === 409)!;
    expect(await refused.json()).toMatchObject({
      error: 'label_taken',
      message: '已經有「薪資」。',
      current: { version: 2 },
    });
  });

  it('做不得的回 400 與理由；整份的上限也擋；都不記稽核、不寫', async () => {
    const rig = setup();
    const unmerge = await act(rig, { action: 'unmerge', topic: POLICY });
    expect(unmerge.status).toBe(400);
    expect(await unmerge.json()).toEqual({
      error: 'invalid',
      message: '「法規與政策」沒有合併。',
    });
    const full = Array.from({ length: 100 }, (_, i) => ({
      id: `x${String(i)}`,
      label: `名${String(i)}`,
    }));
    await rig.topics.write(1, full);
    const over = await act(rig, { action: 'add', label: '第一百零一個' });
    expect(over.status).toBe(400);
    expect(await over.json()).toEqual({
      error: 'invalid',
      message: '使用中的主題超過 100 個',
    });
    const text = await rig.call('dev', TURN_TOPICS_PATH, {
      headers: { 'content-type': 'text/plain' },
    });
    expect(text.status).toBe(415);
    expect((await rig.topics.read()).version).toBe(2);
    expect(rig.audits).toEqual([]);
  });

  it('稽核記不進去：不寫、回 503', async () => {
    const rig = setup({ auditFails: true });
    expect((await act(rig, { action: 'add', label: '薪資' })).status).toBe(503);
    expect((await rig.topics.read()).version).toBe(1);
  });

  it('本文多一格、認不得的動作、空的名稱：400；一般使用者 403', async () => {
    const rig = setup();
    for (const body of [
      { action: 'add', label: '薪資', id: 'mine' },
      { action: 'delete', topic: POLICY },
      { action: 'add', label: '  ' },
      { action: 'merge', topic: POLICY },
    ]) {
      expect((await act(rig, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await act(rig, { action: 'add', label: '薪資' }, 'alice')).status).toBe(403);
    expect((await rig.topics.read()).version).toBe(1);
  });

  it('整份換掉也擋同名：409，不寫', async () => {
    const rig = setup();
    const response = await rig.call('dev', TURN_TOPICS_PATH, {
      method: 'PUT',
      body: {
        ifVersion: 1,
        topics: [...DEFAULT_TURN_TOPICS.topics, { id: 'again', label: ' 申辦流程' }],
      },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'label_taken' });
    expect(rig.audits).toEqual([]);
  });
});
