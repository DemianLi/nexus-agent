/**
 * 對話檢索的路由，統計表與日誌都是真的檔。期望值是照寫進日誌的字手算的。
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CONVERSATION_HISTORY_PATH,
  CONVERSATION_SEARCH_PATH,
  CONVERSATION_TURNS_PATH,
  resolveTopicIds,
  USAGE_STATS_PATH,
} from '@nexus/wire';
import type {
  AccountRole,
  ConversationFilter,
  ConversationHistoryResponse,
  ConversationSearchBatch,
  ConversationSearchSummary,
  TurnTopic,
  UsageStatsReady,
} from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import type { AccountAuditRecord } from '../accounts/account-audit.js';
import { openJsonlSessionStore, projectKey, sessionPathsIn } from '../jsonl-session-store.js';
import { createSessionLogBudget } from '../session-log-budget.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { extendLog, seededRandom } from '../turn-stats/random-logs.fixture.js';
import { CWD, LogScript, rowsFromLog, T0, writeLog } from '../turn-stats/turn-stats.fixture.js';
import type { ExpectedRow } from '../turn-stats/turn-stats.fixture.js';
import type { HeaderFields } from '../turn-stats/turn-stats.fixture.js';
import { TurnStatsService } from '../turn-stats/turn-stats.js';
import type { TurnStats } from '../turn-stats/turn-stats-query.js';
import type { AccountPrincipal } from '../wire-principal.js';
import { createConversationLogReader } from './conversation-log-reader.js';
import type { OpenConversation } from './conversation-log-reader.js';
import {
  createConversationSearchRoutes,
  isConversationSearchPath,
  MAX_SEARCHES_PER_ACCOUNT,
} from './conversation-search-routes.js';

const { tempDir } = useTempDirs();
const HOST = 'localhost:8787';
const KEY = projectKey(CWD);
const DAY = 86_400_000;
const TITLE = { maxWords: 8, maxBytes: 80 };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const account = (userId: string): HeaderFields => ({ owner: { userId } });
const embed = (userId: string): HeaderFields => ({
  owner: { userId },
  profile: 'embed',
  embedOrigin: { embedder: 'portal', loginSessionSha256: 'a'.repeat(64) },
});

function setup(
  options: {
    readonly stats?: TurnStats;
    /** 換掉打開日誌的那一支；給 `null` 是沒有保存對話。 */
    readonly open?: OpenConversation | null;
    readonly topics?: readonly TurnTopic[];
    readonly labeling?: boolean;
    /** 有幾個對話行程沒寫完。 */
    readonly unflushed?: number;
  } = {},
) {
  const home = tempDir('nx-conversation-search-');
  const sessionsDir = join(home, 'sessions', KEY);
  const deletedDir = join(home, 'sessions-deleted', KEY);
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(deletedDir, { recursive: true });
  const roles: Record<string, AccountRole> = {
    alice: 'user',
    bob: 'user',
    buyer: 'buyer-admin',
    buyer2: 'buyer-admin',
    dev: 'developer-admin',
  };
  const audits: AccountAuditRecord[] = [];
  const state = { auditFails: false, running: [] as readonly string[] };
  const warnings: string[] = [];
  const service = new TurnStatsService({
    table: {
      file: join(home, 'turn-stats.sqlite'),
      sessionsDir,
      deletedDir,
      deletionsFile: join(home, 'thread-deletions.json'),
      projectKey: KEY,
      cwd: CWD,
      timeZone: 'Asia/Taipei',
      title: TITLE,
    },
    timeZone: 'Asia/Taipei',
    threads: { flush: async () => options.unflushed ?? 0, running: () => state.running },
    topics: async () => options.topics ?? [],
    warn: () => {},
  });
  cleanups.push(() => service.close());
  const store = (directory: string) =>
    openJsonlSessionStore({
      directory,
      logBudget: createSessionLogBudget(Number.POSITIVE_INFINITY),
    });
  const routes = createConversationSearchRoutes({
    authenticate: (headers) => {
      const who = headers.get('x-who') ?? '';
      const role = roles[who];
      return role === undefined
        ? undefined
        : ({ kind: 'account', accountId: who, role, loginId: `login-${who}` } as AccountPrincipal);
    },
    stats: options.stats ?? service,
    timeZone: 'Asia/Taipei',
    ...(options.open !== null && {
      open:
        options.open ??
        createConversationLogReader({
          live: store(sessionsDir),
          deleted: store(deletedDir),
          cwd: CWD,
        }),
    }),
    topics: async () => options.topics ?? [],
    labeling: options.labeling ?? false,
    running: () => state.running,
    accounts: () => Object.entries(roles).map(([id, role]) => ({ id, role })),
    roleOf: (id) => roles[id],
    audit: {
      record: async (entry) => {
        if (state.auditFails) throw new Error('磁碟滿了');
        audits.push(entry);
      },
      close: async () => undefined,
    },
    title: TITLE,
    toolText: { maxBytes: 10_000 },
    warn: (message) => void warnings.push(message),
  });
  const callRaw = (
    who: string,
    path: string,
    body?: string,
    headers: Record<string, string> = {},
  ) =>
    routes.handle(
      new Request(`http://${HOST}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { host: HOST, 'content-type': 'application/json', 'x-who': who, ...headers },
        ...(body !== undefined && { body }),
      }),
    );
  const call = (who: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    callRaw(who, path, body === undefined ? undefined : JSON.stringify(body), headers);
  const batch = async (who: string, body: unknown): Promise<ConversationSearchBatch> => {
    for (;;) {
      const response = await call(who, CONVERSATION_SEARCH_PATH, body);
      expect(response.status).toBe(200);
      const result = (await response.json()) as ConversationSearchBatch | { state: 'building' };
      if (result.state === 'ready') return result;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const search = async (who: string, filter: ConversationFilter = {}) => {
    const result = await batch(who, { filter });
    return { ...result, summary: result.summary as ConversationSearchSummary };
  };
  const usage = async (who: string, query = ''): Promise<UsageStatsReady> => {
    for (;;) {
      const response = await call(who, `${USAGE_STATS_PATH}${query}`);
      expect(response.status).toBe(200);
      const result = (await response.json()) as UsageStatsReady | { state: 'building' };
      if (result.state === 'ready') return result;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const turns = (who: string, searchId: string, threadId: string) =>
    call(who, CONVERSATION_TURNS_PATH, { searchId, threadId });
  const history = (who: string, threadId: string, query = '') =>
    call(who, `${CONVERSATION_HISTORY_PATH}?threadId=${encodeURIComponent(threadId)}${query}`);
  const write = (id: string, script: LogScript, header: HeaderFields = {}, dir = sessionsDir) =>
    writeLog(dir, id, script.events, header);
  return {
    call,
    callRaw,
    batch,
    search,
    usage,
    turns,
    history,
    write,
    audits,
    warnings,
    roles,
    state,
    sessionsDir,
    deletedDir,
  };
}

const one = (question: string, answer = '答', at = T0): LogScript => {
  const script = new LogScript([], at);
  script.answered(question, answer);
  return script;
};
const ids = (result: ConversationSearchBatch) => result.items.map((item) => item.threadId).sort();
const errorOf = async (response: Response) => [
  response.status,
  ((await response.json()) as { error?: string }).error,
];

describe('條件', () => {
  it('一起用時要同一題全部符合，片段與點進去的是那一題', async () => {
    const { search, turns, write } = setup();
    const script = new LogScript();
    script.label(script.answered('第一題', '答一'), ['jia']);
    script.answered('第二題', '答二');
    const third = script.answered('第三題', '這裡有丙字');
    script.label(third, ['yi']);
    write('t', script, account('alice'));

    const hit = await search('dev', { topics: ['yi'], keyword: '丙' });
    expect(hit.summary).toMatchObject({ turns: 1, conversations: 1 });
    expect(hit.items).toMatchObject([
      { threadId: 't', title: '第一題', turnSeq: third, snippet: '這裡有丙字', matched: 1 },
    ]);
    const response = await turns('dev', hit.searchId, 't');
    expect(await response.json()).toMatchObject({
      state: 'ready',
      turns: [{ turnSeq: third, question: '第三題', match: { field: 'answer' } }],
    });
    const miss = await search('dev', { topics: ['jia'], keyword: '丙' });
    expect(miss).toMatchObject({ items: [], nextOffset: null, summary: { turns: 0 } });
  });

  it('日期、使用者、標籤、關鍵字：單獨用、兩兩一起用都跟手算的一樣', async () => {
    const { search, write } = setup();
    const add = (id: string, owner: string, day: number, topic: string, text: string) => {
      const script = one(text, '答', T0 + day * DAY);
      script.label(0, [topic]);
      write(id, script, account(owner));
    };
    add('a0', 'alice', 0, 'jia', '蘋果');
    add('a1', 'alice', 1, 'yi', '香蕉');
    add('b0', 'bob', 0, 'yi', '蘋果');
    add('b1', 'bob', 1, 'jia', '蘋果');
    const single: Record<string, [ConversationFilter, string[]]> = {
      date: [{ from: '2026-12-30', to: '2026-12-30' }, ['a1', 'b1']],
      user: [{ owners: [{ kind: 'account', userId: 'alice' }] }, ['a0', 'a1']],
      topic: [{ topics: ['jia'] }, ['a0', 'b1']],
      keyword: [{ keyword: '蘋果' }, ['a0', 'b0', 'b1']],
    };
    for (const [filter, expected] of Object.values(single)) {
      expect(ids(await search('dev', filter))).toEqual(expected);
    }
    const pairs: [string, string, string[]][] = [
      ['date', 'user', ['a1']],
      ['date', 'topic', ['b1']],
      ['date', 'keyword', ['b1']],
      ['user', 'topic', ['a0']],
      ['user', 'keyword', ['a0']],
      ['topic', 'keyword', ['a0', 'b1']],
    ];
    for (const [left, right, expected] of pairs) {
      const filter = { ...single[left]![0], ...single[right]![0] };
      expect(ids(await search('dev', filter)), `${left}＋${right}`).toEqual(expected);
    }
  });

  it('展開帶著標籤（誰貼的、答了沒）與評分；沒有的那一題就沒有那一格，列上的標籤是空的', async () => {
    const { search, turns, write } = setup();
    const script = new LogScript();
    const labeled = script.answered('有標籤', '答');
    script.label(labeled, ['jia'], 'unanswered', 'turn/label-correction');
    const rated = script.ask('有評分');
    script.rate(script.reply('答'), 'negative');
    script.end();
    write('t', script, account('alice'));
    write('plain', one('都沒有'), account('alice'));
    const { searchId, items } = await search('dev');
    const response = await turns('dev', searchId, 't');
    expect(await response.json()).toEqual({
      state: 'ready',
      turns: [
        {
          turnSeq: labeled,
          askedAt: expect.any(Number) as number,
          question: '有標籤',
          outcome: 'completed',
          label: { topics: ['jia'], status: 'unanswered', source: 'correction' },
        },
        {
          turnSeq: rated,
          askedAt: expect.any(Number) as number,
          question: '有評分',
          outcome: 'completed',
          rating: 'negative',
        },
      ],
    });
    expect(items.find((item) => item.threadId === 'plain')?.topics).toEqual([]);
  });

  it('一段對話命中好幾題：列上是最近那一題，標籤合起來不重複', async () => {
    const { search, write } = setup();
    const script = new LogScript();
    script.label(script.answered('舊', '答'), ['jia', 'yi']);
    const last = script.wait(1000).answered('新', '答');
    script.label(last, ['yi']);
    write('t', script);
    expect((await search('dev')).items).toEqual([
      {
        threadId: 't',
        title: '舊',
        owner: { kind: 'none' },
        deleted: false,
        turnSeq: last,
        askedAt: T0 + 1005,
        topics: ['yi', 'jia'],
        snippet: '新',
        matched: 2,
      },
    ]);
  });

  it('條件不對回 400：日期不存在、空的關鍵字、多一格、本文不是 JSON（型別不對是 415，字寫壞是 400）', async () => {
    const { call, callRaw, search } = setup();
    await search('dev');
    for (const filter of [{ from: '2026-02-30' }, { keyword: '  ' }, { scope: [] }]) {
      expect(await errorOf(await call('dev', CONVERSATION_SEARCH_PATH, { filter }))).toEqual([
        400,
        'invalid',
      ]);
    }
    expect(
      (await call('dev', CONVERSATION_SEARCH_PATH, {}, { 'content-type': 'text/plain' })).status,
    ).toBe(415);
    expect(await errorOf(await call('dev', CONVERSATION_TURNS_PATH, {}))).toEqual([400, 'invalid']);
    expect(await errorOf(await callRaw('dev', CONVERSATION_SEARCH_PATH, '{'))).toEqual([
      400,
      'invalid',
    ]);
  });

  it('指名的擁有者最多 100 個：剛好 100 個照查，再多一個回 400', async () => {
    const { call, search, write } = setup();
    write('t', one('問'), account('u99'));
    const owners = Array.from({ length: 101 }, (_, index) => ({
      kind: 'account' as const,
      userId: `u${String(index)}`,
    }));
    expect(ids(await search('dev', { owners: owners.slice(0, 100) }))).toEqual(['t']);
    const response = await call('dev', CONVERSATION_SEARCH_PATH, { filter: { owners } });
    expect(await errorOf(response)).toEqual([400, 'invalid']);
  });
});

describe('誰看得到', () => {
  const world = () => {
    const made = setup();
    made.write('of-alice', one('愛麗絲'), account('alice'));
    made.write('of-buyer', one('買方自己'), account('buyer'));
    made.write('of-buyer2', one('另一位買方'), account('buyer2'));
    made.write('of-dev', one('開發者的秘密'), account('dev'));
    made.write('of-embed', one('嵌入的'), embed('u1'));
    made.write('of-nobody', one('沒有擁有者'));
    return made;
  };

  it('買方管理員：只列一般使用者與自己的，其餘說有幾題', async () => {
    const { search } = world();
    const result = await search('buyer', { from: '2026-12-29' });
    expect(ids(result)).toEqual(['of-alice', 'of-buyer']);
    expect(result.summary).toMatchObject({
      turns: 2,
      conversations: 2,
      restricted: true,
      outOfScopeTurns: 4,
    });
    const embeds = await search('buyer', { owners: [{ kind: 'embed' }] });
    expect(embeds.items).toEqual([]);
    expect(embeds.summary.outOfScopeTurns).toBe(1);
  });

  it('買方管理員用關鍵字或指名查：回應裡沒有另有幾題，搜得中與搜不中、帳號在與不在都一模一樣', async () => {
    const { search } = world();
    const shape = async (filter: ConversationFilter) => {
      const { searchId, summary, ...rest } = await search('buyer', filter);
      expect(searchId).not.toBe('');
      return { ...rest, summary: { ...summary, asOf: 0 } };
    };
    const hit = await shape({ keyword: '開發者的秘密' });
    expect(hit).toEqual(await shape({ keyword: '從沒有人寫過' }));
    expect(hit.summary).not.toHaveProperty('outOfScopeTurns');
    const named = await shape({ owners: [{ kind: 'account', userId: 'dev' }] });
    expect(named).toEqual(await shape({ owners: [{ kind: 'account', userId: 'nobody' }] }));
    expect(named.items).toEqual([]);
    expect(named.summary).not.toHaveProperty('outOfScopeTurns');
  });

  it('嵌入身分的使用者代號剛好等於某個一般使用者帳號：不是那個帳號，買方管理員看不到', async () => {
    const { history, search, write } = setup();
    write('of-embed-alice', one('嵌入的'), embed('alice'));
    expect(await errorOf(await history('buyer', 'of-embed-alice'))).toEqual([
      404,
      'thread_not_found',
    ]);
    expect((await search('buyer')).items).toEqual([]);
    expect((await history('dev', 'of-embed-alice')).status).toBe(200);
  });

  it('開發者管理員：全部都列，沒有「另有幾題」', async () => {
    const { search } = world();
    const result = await search('dev');
    expect(result.summary).toMatchObject({ turns: 6, conversations: 6, restricted: false });
    expect(result.summary).not.toHaveProperty('outOfScopeTurns');
  });

  it('直接打歷史：看不到的跟不存在的回一樣的，也不記稽核', async () => {
    const { history, audits } = world();
    for (const id of ['of-buyer2', 'of-dev', 'of-embed', 'of-nobody', 'nope']) {
      expect(await errorOf(await history('buyer', id)), id).toEqual([404, 'thread_not_found']);
    }
    expect(audits).toEqual([]);
    for (const id of ['of-alice', 'of-buyer']) {
      expect((await history('buyer', id)).status, id).toBe(200);
    }
    for (const id of ['of-buyer2', 'of-embed', 'of-nobody']) {
      expect((await history('dev', id)).status, id).toBe(200);
    }
  });

  it('一般使用者三支都是 403，沒登入 401，不受信任的來源 403', async () => {
    const { call } = world();
    const paths: [string, unknown][] = [
      [CONVERSATION_SEARCH_PATH, { filter: {} }],
      [CONVERSATION_TURNS_PATH, { searchId: 'x', threadId: 'of-alice' }],
      [`${CONVERSATION_HISTORY_PATH}?threadId=of-alice`, undefined],
    ];
    for (const [path, body] of paths) {
      expect(await errorOf(await call('alice', path, body))).toEqual([403, 'forbidden']);
      expect((await call('stranger', path, body)).status).toBe(401);
      expect((await call('dev', path, body, { origin: 'http://evil.example' })).status).toBe(403);
    }
  });

  it('後面的批次照當下的角色重判；別人的查詢拿不到', async () => {
    const { batch, search, turns, write, roles, call } = setup();
    for (let index = 0; index < 25; index += 1) {
      write(
        `t${String(index)}`,
        one('問', '答', T0 + index * 1000),
        account(index < 3 ? 'bob' : 'alice'),
      );
    }
    const first = await search('buyer');
    roles.bob = 'buyer-admin';
    const second = await batch('buyer', { searchId: first.searchId, offset: 20 });
    expect(ids(second)).toEqual(['t3', 't4']);
    expect(await errorOf(await turns('buyer', first.searchId, 't1'))).toEqual([
      404,
      'thread_not_found',
    ]);
    expect((await turns('buyer', first.searchId, 't4')).status).toBe(200);
    expect(await errorOf(await turns('dev', first.searchId, 't4'))).toEqual([
      410,
      'search_expired',
    ]);
    expect(
      await errorOf(
        await call('buyer2', CONVERSATION_SEARCH_PATH, { searchId: first.searchId, offset: 0 }),
      ),
    ).toEqual([410, 'search_expired']);
  });

  it('一千多個一般使用者也查得動', async () => {
    const { search, write, roles } = setup();
    for (let index = 0; index < 1500; index += 1) roles[`user-${String(index)}`] = 'user';
    write('t', one('問'), account('user-1499'));
    write('d', one('問'), account('dev'));
    const result = await search('buyer');
    expect(ids(result)).toEqual(['t']);
    expect(result.summary.outOfScopeTurns).toBe(1);
  });
});

describe('擁有者', () => {
  it('歷史說得出是帳號、嵌入還是沒記；查詢裡沒有的那一段展開不了', async () => {
    const { history, search, turns, write } = setup();
    write('a', one('甲'), account('alice'));
    write('e', one('乙'), embed('u1'));
    write('n', one('丙'));
    const ownerOf = async (id: string) =>
      ((await (await history('dev', id)).json()) as ConversationHistoryResponse).owner;
    expect(await ownerOf('a')).toEqual({ kind: 'account', userId: 'alice' });
    expect(await ownerOf('e')).toEqual({ kind: 'embed', embedder: 'portal', userId: 'u1' });
    expect(await ownerOf('n')).toEqual({ kind: 'none' });
    const { searchId } = await search('dev', { keyword: '甲' });
    expect(await errorOf(await turns('dev', searchId, 'e'))).toEqual([404, 'thread_not_found']);
  });
});

it('讀不了的對話只說有幾段，不帶代號：那可能是查的人看不到的', async () => {
  const { call, search, write, sessionsDir } = setup();
  write('mine', one('看得到'), account('alice'));
  write('secret-of-dev', one('問'), account('dev'));
  await search('buyer');
  appendFileSync(
    sessionPathsIn(sessionsDir, 'secret-of-dev').log,
    `${JSON.stringify({ type: 'turn/end', seq: 99, time: T0, data: {} })}\n`,
  );
  const response = await call('buyer', CONVERSATION_SEARCH_PATH, { filter: {} });
  const text = await response.text();
  expect((JSON.parse(text) as ConversationSearchBatch).summary?.unreadable).toBe(1);
  expect(text).not.toContain('secret-of-dev');
});

describe('分批', () => {
  it('45 段分三批，不重複不漏；中途來了新的一題、改了標籤都不影響；稽核三筆合起來 45 段', async () => {
    const { batch, search, write, audits } = setup();
    const make = (index: number) => {
      const script = one(`問 ${String(index)}`, '答', T0 + index * 60_000);
      script.label(0, ['jia']);
      return script;
    };
    for (let index = 0; index < 45; index += 1) {
      write(`t${String(index)}`, make(index), account('alice'));
    }
    const filter = { topics: ['jia'], keyword: '問' };
    const first = await search('buyer', filter);
    expect(first.summary).toMatchObject({ turns: 45, conversations: 45 });

    const grown = make(3);
    grown.now = T0 + DAY;
    grown.label(grown.answered('問 新的', '答'), ['jia']);
    write('t3', grown, account('alice'));
    const relabeled = make(10);
    relabeled.label(0, ['yi'], 'answered', 'turn/label-correction');
    write('t10', relabeled, account('alice'));
    write('late', make(50), account('alice'));

    const second = await batch('buyer', { searchId: first.searchId, offset: first.nextOffset });
    const third = await batch('buyer', { searchId: first.searchId, offset: second.nextOffset });
    expect(second).not.toHaveProperty('summary');
    expect(third.nextOffset).toBeNull();
    const batches = [first, second, third].map((each) => each.items.map((item) => item.threadId));
    const expected = Array.from({ length: 45 }, (_, index) => `t${String(44 - index)}`);
    expect(batches.map((each) => each.length)).toEqual([20, 20, 5]);
    expect(batches.flat()).toEqual(expected);
    expect(third.items.find((item) => item.threadId === 't3')).toMatchObject({
      turnSeq: 0,
      matched: 1,
    });
    expect(audits).toMatchObject([
      { event: 'conversation_search', filter, offset: 0, by: 'buyer', byLoginId: 'login-buyer' },
      { event: 'conversation_search', filter, offset: 20 },
      { event: 'conversation_search', filter, offset: 40 },
    ]);
    expect(
      audits.flatMap((entry) => (entry.event === 'conversation_search' ? entry.threadIds : [])),
    ).toEqual(expected);
  });

  it('只留最近幾次查詢，用過的算最近', async () => {
    const { batch, search, call, write } = setup();
    write('t', one('問'));
    const first = await search('dev');
    const second = await search('dev');
    for (let index = 2; index < MAX_SEARCHES_PER_ACCOUNT; index += 1) await search('dev');
    await batch('dev', { searchId: first.searchId, offset: 0 });
    await search('dev');
    expect((await batch('dev', { searchId: first.searchId, offset: 0 })).items).toHaveLength(1);
    expect(
      await errorOf(
        await call('dev', CONVERSATION_SEARCH_PATH, { searchId: second.searchId, offset: 0 }),
      ),
    ).toEqual([410, 'search_expired']);
  });
});

describe('稽核', () => {
  it('寫不進去：檢索、展開、唯讀檢視都不給內容', async () => {
    const { search, call, turns, history, write, state } = setup();
    write('t', one('機密的提問'), account('alice'));
    const { searchId } = await search('dev');
    state.auditFails = true;
    for (const response of [
      await call('dev', CONVERSATION_SEARCH_PATH, { filter: {} }),
      await call('dev', CONVERSATION_SEARCH_PATH, { searchId, offset: 0 }),
      await turns('dev', searchId, 't'),
      await history('dev', 't'),
    ]) {
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('{"error":"audit_unavailable"}');
    }
  });

  it('全部是自己的、或一段都沒有：不記，稽核壞了也看得到', async () => {
    const { search, turns, history, write, audits, state } = setup();
    write('mine', one('我的'), account('buyer'));
    write('dev', one('別人的'), account('dev'));
    state.auditFails = true;
    const mine = await search('buyer');
    expect(ids(mine)).toEqual(['mine']);
    expect((await turns('buyer', mine.searchId, 'mine')).status).toBe(200);
    expect((await history('buyer', 'mine')).status).toBe(200);
    expect((await search('buyer', { keyword: '別人的' })).items).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('展開與打開唯讀檢視各記一筆；自己與別人混在同一批，整批都列', async () => {
    const { search, turns, history, write, audits } = setup();
    write('mine', one('我的', '答', T0 + 1000), account('buyer'));
    write('hers', one('她的'), account('alice'));
    const { searchId } = await search('buyer');
    await turns('buyer', searchId, 'hers');
    await history('buyer', 'hers', '&turnSeq=0');
    const by = { by: 'buyer', byLoginId: 'login-buyer' };
    expect(audits).toEqual([
      {
        event: 'conversation_search',
        searchId,
        filter: {},
        offset: 0,
        threadIds: ['mine', 'hers'],
        ...by,
      },
      { event: 'conversation_turns', searchId, threadId: 'hers', turnSeqs: [0], ...by },
      { event: 'conversation_view', threadId: 'hers', turnSeq: 0, ...by },
    ]);
  });

  it('沒記擁有者與嵌入身分的都算別人的', async () => {
    const { history, write, audits } = setup();
    write('none', one('問'));
    write('embed', one('問'), embed('dev'));
    await history('dev', 'none');
    await history('dev', 'embed');
    expect(audits).toHaveLength(2);
  });
});

describe('唯讀歷史', () => {
  const read = async (response: Response) => (await response.json()) as ConversationHistoryResponse;

  it('已刪除的打得開、標著已刪除；結果的列也標', async () => {
    const { search, history, write, deletedDir } = setup();
    write('gone', one('刪掉的'), account('alice'), deletedDir);
    expect((await search('buyer')).items).toMatchObject([{ threadId: 'gone', deleted: true }]);
    expect(await read(await history('buyer', 'gone'))).toMatchObject({
      title: '刪掉的',
      deleted: true,
      owner: { kind: 'account', userId: 'alice' },
    });
  });

  it('帶 turnSeq：第一頁就含到那一題，再往前翻接得上；不帶就是最後 50 則', async () => {
    const { history, write, audits } = setup();
    const script = new LogScript();
    const asked = Array.from({ length: 60 }, (_, index) =>
      script.answered(`第 ${String(index)} 題`, '答'),
    );
    write('t', script, account('alice'));
    const located = await read(await history('dev', 't', `&turnSeq=${String(asked[5]!)}`));
    expect(located.page).toMatchObject({ firstSeq: asked[5], hasMore: true });
    const plain = await read(await history('dev', 't'));
    expect(plain.page.firstSeq).toBe(asked[35]);
    const { firstSeq, throughSeq } = located.page;
    const earlier = await read(
      await history('dev', 't', `&beforeSeq=${String(firstSeq)}&throughSeq=${String(throughSeq)}`),
    );
    expect(earlier.page).toMatchObject({ firstSeq: 0, hasMore: false });
    expect(audits.at(-1)).toMatchObject({ event: 'conversation_view', beforeSeq: firstSeq });
    const until = asked[10]! - 1;
    const cut = await read(await history('dev', 't', `&throughSeq=${String(until)}`));
    expect(cut.page.throughSeq).toBe(until);
  });

  it('跑到一半死掉的那一輪收成結束；還在跑的原樣', async () => {
    const { history, write, state } = setup();
    const script = new LogScript();
    script.ask('問到一半');
    script.add('model/start');
    write('t', script, account('alice'));
    const lifecycles = async () =>
      (await read(await history('dev', 't'))).page.events
        .filter((event) => event.method === 'lifecycle')
        .map((event) => (event.params.data as { event: string }).event);
    expect(await lifecycles()).toEqual(['running', 'completed']);
    state.running = ['t'];
    expect(await lifecycles()).toEqual(['running']);
  });

  it('日誌讀不了：看得到的人知道是讀不了，看不到的人仍是找不到', async () => {
    const { history, write, sessionsDir } = setup();
    write('gap', one('問'), account('alice'));
    write('hidden', one('問'), account('dev'));
    write('header', one('問'), account('alice'));
    for (const id of ['gap', 'hidden']) {
      appendFileSync(
        sessionPathsIn(sessionsDir, id).log,
        `${JSON.stringify({ type: 'turn/end', seq: 99, time: T0, data: {} })}\n`,
      );
    }
    writeFileSync(sessionPathsIn(sessionsDir, 'header').log, '不是 JSON\n');
    expect(await errorOf(await history('buyer', 'gap'))).toEqual([503, 'unreadable']);
    expect(await errorOf(await history('buyer', 'hidden'))).toEqual([404, 'thread_not_found']);
    expect(await errorOf(await history('buyer', 'header'))).toEqual([404, 'thread_not_found']);
    expect(await errorOf(await history('dev', 'header'))).toEqual([503, 'unreadable']);
  });

  it('子代理的會話與別的工作目錄的打不開；參數不對回 400', async () => {
    const { call, history, write } = setup();
    write('t', one('問'), account('alice'));
    write('t/run-1', one('子代理'), { parentSession: 't', origin: 'subagent' });
    write('elsewhere', one('問'), { cwd: '/other' });
    expect((await history('dev', 't/run-1')).status).toBe(404);
    expect((await history('dev', 'elsewhere')).status).toBe(404);
    for (const query of ['&turnSeq=-1', '&beforeSeq=x', '&beforeSeq=99999']) {
      expect(await errorOf(await history('dev', 't', query)), query).toEqual([400, 'invalid']);
    }
    expect((await history('dev', '')).status).toBe(400);
    expect((await call('dev', CONVERSATION_HISTORY_PATH)).status).toBe(400);
    expect((await call('dev', CONVERSATION_HISTORY_PATH, {})).status).toBe(405);
    const navigated = { 'content-type': 'text/html' };
    const path = `${CONVERSATION_HISTORY_PATH}?threadId=t`;
    expect((await call('dev', path, undefined, navigated)).status).toBe(415);
  });
});

describe('不是預期裡的錯', () => {
  it('往外拋，不說成參數不對、找不到或日誌讀不了', async () => {
    const boom = new TypeError('程式寫錯了');
    const fail = async () => Promise.reject(boom);
    const broken = setup({ stats: { query: fail, rows: fail, backlog: fail }, open: fail });
    await expect(broken.call('dev', CONVERSATION_SEARCH_PATH, { filter: {} })).rejects.toBe(boom);
    await expect(broken.history('buyer', 't')).rejects.toBe(boom);
    const header = { schemaVersion: 1, id: 't', createdAt: '', cwd: CWD } as never;
    const unfoldable = setup({
      open: async () => ({ header, deleted: false, read: async () => [undefined] as never }),
    });
    await expect(unfoldable.history('dev', 't')).rejects.toBeInstanceOf(TypeError);
  });

  it('稽核寫不進去、日誌讀不了：原因寫進伺服器日誌', async () => {
    const { search, history, write, state, warnings, sessionsDir } = setup();
    write('t', one('問'), account('alice'));
    write('header', one('問'), account('alice'));
    writeFileSync(sessionPathsIn(sessionsDir, 'header').log, '不是 JSON\n');
    await search('dev');
    expect(warnings).toEqual([]);
    state.auditFails = true;
    await history('dev', 't');
    await history('dev', 'header');
    expect(warnings).toEqual([
      expect.stringMatching(/稽核紀錄寫不進去.*磁碟滿了/u),
      expect.stringMatching(/日誌讀不了/u),
    ]);
  });
});

describe('統計表還沒好、查不了', () => {
  it('原樣交給畫面，不給數字；查到一半變成這樣也一樣', async () => {
    const building = { state: 'building', done: 3, total: null } as const;
    const failed = { state: 'unavailable', reason: 'failed' } as const;
    let answer: unknown = building;
    const reply = async () => answer as never;
    const { call, turns, search } = setup({ stats: { query: reply, rows: reply, backlog: reply } });
    const post = async (body: unknown) =>
      (await call('dev', CONVERSATION_SEARCH_PATH, body)).json();
    expect(await post({ filter: {} })).toEqual(building);
    answer = failed;
    expect(await post({ filter: {} })).toEqual(failed);
    answer = {
      state: 'ready',
      asOf: 1,
      timeZone: 'UTC',
      unreadable: ['a', 'b'],
      unflushed: 2,
      totals: { turns: 1, conversations: 1 },
      groups: {},
      conversations: [{ threadId: 't', turnSeqs: [0] }],
      rows: [],
    };
    const { searchId, summary } = await search('dev');
    expect(summary).toMatchObject({ unreadable: 2, unflushed: 2 });
    answer = failed;
    expect(await post({ searchId, offset: 0 })).toEqual(failed);
    expect(await (await turns('dev', searchId, 't')).json()).toEqual(failed);
  });
});

it('時區：不記稽核；一般使用者也拿不到；別的方法不收', async () => {
  const { call, audits } = setup();
  expect(await (await call('buyer', CONVERSATION_SEARCH_PATH)).json()).toEqual({
    timeZone: 'Asia/Taipei',
  });
  expect((await call('alice', CONVERSATION_SEARCH_PATH)).status).toBe(403);
  const navigated = { 'content-type': 'text/html' };
  expect((await call('dev', CONVERSATION_SEARCH_PATH, undefined, navigated)).status).toBe(415);
  expect((await call('dev', CONVERSATION_TURNS_PATH)).status).toBe(405);
  expect(audits).toEqual([]);
});

it('只認這三條路徑', () => {
  for (const path of [
    CONVERSATION_SEARCH_PATH,
    CONVERSATION_TURNS_PATH,
    CONVERSATION_HISTORY_PATH,
  ]) {
    expect(isConversationSearchPath(path)).toBe(true);
  }
  expect(isConversationSearchPath('/admin/turn-topics')).toBe(false);
});

describe('統計的數字', () => {
  /** 卡上已知答案的那一組：3 個帳號、1 個嵌入身分，10 題。回那兩題沒答的其中一題。 */
  function known(write: ReturnType<typeof setup>['write']): void {
    const add = (
      id: string,
      header: HeaderFields,
      asks: readonly (readonly [topics: readonly string[], status: string])[],
      ending?: 'failed' | 'aborted',
    ) => {
      const script = new LogScript();
      for (const [topics, status] of asks) {
        script.label(script.answered('問', '答'), topics, status);
      }
      if (ending !== undefined) {
        // 模型貼了沒答，但沒跑完的不算無法回答。
        const seq = script.ask('沒跑完');
        if (ending === 'failed') script.add('turn/failed', { message: '壞了' });
        else script.end('aborted');
        script.label(seq, ['pay'], 'unanswered');
      }
      write(id, script, header);
    };
    add('a', account('alice'), [
      [['leave'], 'answered'],
      [['leave', 'pay'], 'unanswered'],
      [['other'], 'partial'],
    ]);
    add('b', account('bob'), [[['leave'], 'answered']], 'failed');
    add('d', account('dev'), [[['old'], 'answered']], 'aborted');
    add('e', embed('u1'), [
      [['leave'], 'unanswered'],
      [['gone'], 'answered'],
      [['leave'], 'answered'],
    ]);
  }
  const TOPICS: readonly TurnTopic[] = [
    { id: 'leave', label: '請假' },
    { id: 'pay', label: '薪資' },
    { id: 'old', label: '舊的', disabled: true },
    { id: 'gone', label: '併掉的', mergedInto: 'pay' },
  ];

  it('已知答案的一組；兩種管理員看到的一樣，不記稽核', async () => {
    const { usage, write, audits } = setup({ topics: TOPICS, labeling: true });
    known(write);
    const stats = await usage('dev');
    expect(stats).toMatchObject({
      labeling: true,
      turns: 10,
      users: { accounts: 3, embeds: 1 },
      outcomes: { completed: 8, failed: 1, interrupted: 1, open: 0 },
      statuses: { answered: 5, partial: 1, unanswered: 2 },
      unlabeledTurns: 0,
      unreadable: 0,
      unflushed: 0,
      topics: [
        { id: 'leave', label: '請假', disabled: false, turns: 5, unanswered: 2 },
        { id: 'pay', label: '薪資', disabled: false, turns: 4, unanswered: 1 },
        { id: 'old', label: '舊的', disabled: true, turns: 1, unanswered: 0 },
        { id: 'other', disabled: false, turns: 1, unanswered: 0 },
      ],
      trend: {
        day: [{ date: '2026-12-29', turns: 10, users: 4 }],
        week: [{ date: '2026-12-28', turns: 10, users: 4 }],
        month: [{ date: '2026-12-01', turns: 10, users: 4 }],
      },
    });
    expect('label' in stats.topics[3]!).toBe(false);
    const { asOf: _dev, ...numbers } = stats;
    const { asOf: _buyer, ...same } = await usage('buyer');
    expect(same).toEqual(numbers);
    expect(audits).toEqual([]);
  });

  it('更正一題沒答的，無法回答就少一題；標籤功能關著也照算', async () => {
    const { usage, write } = setup({ topics: TOPICS });
    known(write);
    expect(await usage('dev')).toMatchObject({ labeling: false, statuses: { unanswered: 2 } });
    const script = new LogScript();
    for (const topics of [['leave'], ['gone'], ['leave']]) {
      script.label(script.answered('問', '答'), topics);
    }
    script.label(0, ['leave'], 'unanswered');
    script.label(0, ['leave'], 'answered', 'turn/label-correction');
    write('e', script, embed('u1'));
    expect(await usage('dev')).toMatchObject({
      statuses: { answered: 6, partial: 1, unanswered: 1 },
    });
  });

  it('每一個題數拿去檢索都一樣多：買方是看得到的加沒權限的；之後才問的不算', async () => {
    const { usage, search, write } = setup({ topics: TOPICS });
    known(write);
    const before = await usage('buyer');
    const later = new LogScript([], before.asOf);
    later.answered('之後才問的', '答');
    write('later', later, account('alice'));
    const { askedBefore } = { askedBefore: before.asOf };
    const drills: [ConversationFilter, number][] = [
      [{}, before.turns],
      [{ outcomes: ['completed'] }, before.outcomes.completed],
      [{ outcomes: ['failed'] }, before.outcomes.failed],
      [{ statuses: ['unanswered'] }, before.statuses.unanswered],
      [{ statuses: ['partial'] }, before.statuses.partial],
      ...before.topics.flatMap(({ id, turns, unanswered }): [ConversationFilter, number][] => [
        [{ topics: [id] }, turns],
        [{ topics: [id], statuses: ['unanswered'] }, unanswered],
      ]),
      [{ from: '2026-12-29', to: '2026-12-29' }, before.trend.day[0]!.turns],
    ];
    for (const [filter, expected] of drills) {
      const { summary } = await search('buyer', { ...filter, askedBefore });
      expect(summary.turns + summary.outOfScopeTurns!, JSON.stringify(filter)).toBe(expected);
    }
    expect((await search('dev', {})).summary.turns).toBe(11);
    expect((await usage('buyer')).turns).toBe(11);
  });

  it('隨機的一批：每一個數字跟直接讀日誌的計算相同', async () => {
    const { usage, write, sessionsDir } = setup({ topics: TOPICS });
    const random = seededRandom(3953);
    const owners: readonly HeaderFields[] = [
      account('alice'),
      account('bob'),
      embed('u1'),
      embed('u2'),
      {},
    ];
    const files = Array.from({ length: 60 }, (_, index) => {
      const script = new LogScript([], T0 - Math.floor(random() * 60) * DAY, `m${String(index)}`);
      extendLog(script, random, 1 + Math.floor(random() * 6));
      const owner = owners[index % owners.length]!;
      write(`r${String(index)}`, script, owner);
      return { id: `r${String(index)}`, owner: JSON.stringify(owner) };
    });
    // 台北沒有日光節約，日期直接加八小時。
    const dayOf = (at: number) => new Date(at + 8 * 3_600_000).toISOString().slice(0, 10);
    const weekOf = (at: number) => {
      const day = new Date(`${dayOf(at)}T00:00:00Z`);
      while (day.getUTCDay() !== 1) day.setUTCDate(day.getUTCDate() - 1);
      return day.toISOString().slice(0, 10);
    };
    const all = files.flatMap(({ id, owner }) =>
      rowsFromLog(sessionPathsIn(sessionsDir, id).log).map((row) => ({ ...row, owner })),
    );
    type Row = (typeof all)[number];
    const count = (rows: readonly Row[], test: (row: ExpectedRow) => boolean) =>
      rows.filter(test).length;
    const usersIn = (rows: readonly Row[]) =>
      new Set(rows.map(({ owner }) => owner).filter((owner) => owner !== '{}'));
    for (const [from, to] of [
      ['2026-01-01', '2027-12-31'],
      ['2026-12-01', '2026-12-15'],
    ] as const) {
      const rows = all.filter(({ askedAt }) => dayOf(askedAt) >= from && dayOf(askedAt) <= to);
      expect(rows.length).toBeGreaterThan(20);
      const stats = await usage('buyer', `?from=${from}&to=${to}`);
      const outcome = (name: string) => count(rows, (row) => row.outcome === name);
      const status = (name: string) =>
        count(rows, (row) => row.outcome === 'completed' && row.status === name);
      const waits = rows.flatMap(({ waitMs }) => (waitMs === null ? [] : [waitMs]));
      waits.sort((a, b) => a - b);
      const half = waits.length / 2;
      const trend = (keyOf: (at: number) => string) =>
        [...new Set(rows.map(({ askedAt }) => keyOf(askedAt)))].sort().map((date) => {
          const own = rows.filter(({ askedAt }) => keyOf(askedAt) === date);
          return { date, turns: own.length, users: usersIn(own).size };
        });
      const topicsOf = (row: ExpectedRow) => resolveTopicIds(TOPICS, row.topics);
      expect(stats).toMatchObject({
        turns: rows.length,
        users: {
          accounts: [...usersIn(rows)].filter((owner) => !owner.includes('embed')).length,
          embeds: [...usersIn(rows)].filter((owner) => owner.includes('embed')).length,
        },
        outcomes: {
          completed: outcome('completed'),
          failed: outcome('failed'),
          interrupted: outcome('interrupted'),
        },
        statuses: {
          answered: status('answered'),
          partial: status('partial'),
          unanswered: status('unanswered'),
        },
        unlabeledTurns: count(rows, (row) => row.status === null),
        unattributedTurns: rows.filter(({ owner }) => owner === '{}').length,
        ratings: {
          positive: count(rows, (row) => row.rating === 'positive'),
          negative: count(rows, (row) => row.rating === 'negative'),
        },
        medianWaitMs: (waits[Math.ceil(half) - 1]! + waits[Math.floor(half)]!) / 2,
        trend: {
          day: trend(dayOf),
          week: trend(weekOf),
          month: trend((at) => `${dayOf(at).slice(0, 7)}-01`),
        },
      });
      expect(Object.fromEntries(stats.topics.map((t) => [t.id, [t.turns, t.unanswered]]))).toEqual(
        Object.fromEntries(
          [...new Set(rows.flatMap(topicsOf))].map((id) => [
            id,
            [
              count(rows, (row) => topicsOf(row).includes(id)),
              count(
                rows,
                (row) =>
                  topicsOf(row).includes(id) &&
                  row.outcome === 'completed' &&
                  row.status === 'unanswered',
              ),
            ],
          ]),
        ),
      );
    }
  });

  it('只收日期：帶別的條件、日期不對都拒絕；只給管理員、只給 GET', async () => {
    const { call, write } = setup();
    known(write);
    for (const extra of ['keyword=x', 'owners=alice', 'topics=pay', 'askedBefore=1', 'grain=day']) {
      expect(await errorOf(await call('dev', `${USAGE_STATS_PATH}?${extra}`)), extra).toEqual([
        400,
        'invalid',
      ]);
    }
    const reversed = '?from=2026-12-30&to=2026-12-29';
    expect((await call('dev', `${USAGE_STATS_PATH}${reversed}`)).status).toBe(400);
    expect((await call('dev', `${USAGE_STATS_PATH}?from=2026-12-29&to=2026-12-30`)).status).toBe(
      200,
    );
    expect((await call('alice', USAGE_STATS_PATH)).status).toBe(403);
    expect((await call('nobody', USAGE_STATS_PATH)).status).toBe(401);
    expect((await call('dev', USAGE_STATS_PATH, {})).status).toBe(405);
    const typed = { 'content-type': 'text/plain' };
    expect((await call('dev', USAGE_STATS_PATH, undefined, typed)).status).toBe(415);
    expect(isConversationSearchPath(USAGE_STATS_PATH)).toBe(true);
  });

  it('還在整理、查不了：照回狀態，不給數字；讀不了的與沒寫完的寫明幾個', async () => {
    const { usage, write } = setup({ unflushed: 3 });
    known(write);
    // 中間少一顆事件。
    const broken = one('讀不了的');
    broken.events.splice(1, 1);
    for (const id of ['broken-1', 'broken-2']) write(id, broken, account('alice'));
    expect(await usage('dev')).toMatchObject({ unreadable: 2, unflushed: 3, turns: 10 });
    for (const answer of [
      { state: 'building', done: 3, total: 10 },
      { state: 'unavailable', reason: 'failed' },
    ] as const) {
      const { call } = setup({
        stats: {
          query: async () => answer,
          rows: async () => answer,
          backlog: async () => answer,
        },
      });
      expect(await (await call('dev', USAGE_STATS_PATH)).json()).toEqual(answer);
    }
  });
});
