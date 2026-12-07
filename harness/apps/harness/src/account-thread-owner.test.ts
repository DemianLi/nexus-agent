/**
 * 對話按人隔離（#3755）：帳號開的 thread 在 header 記擁有者，每個帳號只看得到、動得了自己的。
 *
 * 用真的 wire handler，身分由 `x-who` 標頭決定；`storedAccess`、`listThreads`、`createAgent` 換成同一張「磁碟」表，
 * 所以「在記憶體裡」與「冷讀 header」兩條路都走得到。每一條指名 thread 的路由各打一次：
 * 自己的、別人的、沒有擁有者的舊 thread、嵌入身分開的。拒絕一律是 `thread_not_owned`，而且對話沒有被建出來、沒有被動到。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  changesDiffPath,
  changesSummaryPath,
  fileReferencesPath,
  historyPath,
  sessionReferencesPath,
  subagentHistoryPath,
  THREAD_FEED_PATH,
  THREAD_NOT_OWNED,
  THREAD_SEARCH_PATH,
  decodeSseData,
  trajectoryTurnPath,
  uploadPath,
} from '@nexus/wire';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readHistory, scriptedThreadAgent } from './embed/embed-rig.fixture.js';
import type { ThreadProfile } from './embed/profile.js';
import { mayAccountOpenThread, referenceVisibleTo } from './embed/thread-owner.js';
import type { ThreadOwner } from './embed/thread-owner.js';
import { loopbackRequest } from './fixtures.js';
import type { StoredThreadAccess } from './session-list.js';
import { ThreadOrganization } from './thread-organization.js';
import { threadActivityOverSocket } from './front-wire.js';
import { ThreadFeed, type FeedSource } from './thread-feed.js';
import type { PumpActivity } from './thread-pump.js';
import { createWireHandler, internalThreadPath } from './wire-handler.js';
import type { WireHandlerOptions } from './wire-handler.js';
import type { AccountPrincipal, EmbedPrincipal, WirePrincipal } from './wire-principal.js';
import { OWNER_PRINCIPAL } from './wire-principal.js';

const BASE = 'http://account-owner.test';

const account = (accountId: string, role: AccountPrincipal['role']): AccountPrincipal => ({
  kind: 'account',
  accountId,
  role,
  loginId: `login-${accountId}`,
});
const EMBEDDED: EmbedPrincipal = {
  kind: 'embed',
  embedder: 'crm',
  subject: 'alice',
  userId: 'u-alice',
  sessionIdSha256: 'a'.repeat(64),
};
const WHO: Record<string, WirePrincipal> = {
  a: account('acc-a', 'user'),
  b: account('acc-b', 'user'),
  buyer: account('acc-buyer', 'buyer-admin'),
  admin: account('acc-admin', 'developer-admin'),
  owner: OWNER_PRINCIPAL,
  embed: EMBEDDED,
};

const OWNED_BY_A: ThreadOwner = { kind: 'account', userId: 'acc-a' };
const OWNED_BY_B: ThreadOwner = { kind: 'account', userId: 'acc-b' };
const OWNED_BY_ADMIN: ThreadOwner = { kind: 'account', userId: 'acc-admin' };
const EMBED_OWNER: ThreadOwner = {
  userId: 'u-alice',
  embedder: 'crm',
  loginSessionSha256: 'a'.repeat(64),
};

let dir: string;
let disk: Map<string, StoredThreadAccess>;
let built: string[];
let deleted: { threadId: string; deletedBy: WirePrincipal }[];
let unreadable: Set<string>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nexus-account-owner-'));
  built = [];
  deleted = [];
  unreadable = new Set();
  disk = new Map<string, StoredThreadAccess>([
    ['ta', { profile: 'full', owner: OWNED_BY_A }],
    ['tb', { profile: 'full', owner: OWNED_BY_B }],
    ['tadmin', { profile: 'full', owner: OWNED_BY_ADMIN }],
    ['legacy', { profile: 'full' }],
    ['emb', { profile: 'embed', owner: EMBED_OWNER }],
  ]);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function rig(extra: Partial<WireHandlerOptions> = {}): Promise<{
  readonly handler: ReturnType<typeof createWireHandler>;
  readonly org: ThreadOrganization;
}> {
  const org = await ThreadOrganization.open(dir);
  const handler = createWireHandler({
    auth: { authenticate: (headers) => WHO[headers.get('x-who') ?? 'owner'] },
    createAgent: async (threadId, fork, profile, requestedOwner) => {
      built.push(threadId);
      const onDisk = disk.get(threadId);
      const owner =
        onDisk !== undefined
          ? onDisk.owner
          : fork === undefined || requestedOwner?.kind === 'account'
            ? requestedOwner
            : undefined;
      const kept: ThreadProfile = onDisk?.profile ?? profile ?? 'full';
      if (onDisk === undefined) disk.set(threadId, { profile: kept, ...(owner && { owner }) });
      return scriptedThreadAgent({ profile: kept, owner, replies: 3 });
    },
    storedAccess: async (threadId) => {
      if (unreadable.has(threadId)) throw new Error(`header 壞了：${threadId}`);
      return disk.get(threadId);
    },
    storedThreadKnown: async (threadId) => disk.has(threadId),
    threadOrganization: org,
    listThreads: async () => ({
      items: [...disk.keys()].map((threadId) => ({
        threadId,
        updatedAt: 1,
        blank: false,
        title: `標題 ${threadId}`,
      })),
      unreadable: 0,
      access: new Map(disk),
    }),
    searchThreads: async () => ({
      items: [...disk.keys()].map((threadId) => ({ threadId, snippet: `內容 ${threadId}` })),
      hasMore: false,
    }),
    threadDeletion: {
      delete: async ({ threadId, actor }) => {
        deleted.push({ threadId, deletedBy: actor });
        disk.delete(threadId);
        return { deletedAt: 1, expiresAt: 2 };
      },
      restore: async ({ threadId }) => {
        disk.set(threadId, { profile: 'full' });
      },
      deleted: async () =>
        deleted.map(({ threadId, deletedBy }) => ({
          threadId,
          deletedAt: 1,
          expiresAt: 2,
          deletedBy,
        })),
    },
    deletionGate: {
      hiddenReason: async (threadId) =>
        deleted.some((row) => row.threadId === threadId) && !disk.has(threadId)
          ? 'deleted'
          : undefined,
    },
    listSessionReferences: async (_threadId, _query, _signal, visible) =>
      [...disk.entries()]
        .filter(([, access]) => {
          const header = {
            version: 57,
            id: 'x',
            createdAt: 1,
            ...(access.profile === 'embed' && { profile: 'embed' as const }),
            ...(access.owner?.kind === 'account' && { owner: { userId: access.owner.userId } }),
          };
          return visible?.(header as never) ?? true;
        })
        .map(([sessionId]) => ({
          sessionId,
          label: sessionId,
          sameWorkspace: true,
          createdAt: 1,
          updatedAt: 1,
          mention: `@${sessionId}`,
        })),
    ...extra,
  });
  return { handler, org };
}

const JSON_HEADERS = { 'content-type': 'application/json' };

function send(
  handler: ReturnType<typeof createWireHandler>,
  who: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return Promise.resolve(
    handler.handle(
      loopbackRequest(`${BASE}${path}`, {
        ...init,
        headers: { ...JSON_HEADERS, ...init.headers, 'x-who': who },
      }),
    ),
  );
}

const command = (method: string, params: unknown = {}) => ({
  method: 'POST',
  body: JSON.stringify({ id: 1, method, params }),
});

/** 每一條指名 thread 的路由，各自怎麼打；`ok` 是自己的 thread 該到的地方（不在乎成功與否，只在乎不是 `thread_not_owned`）。 */
const ROUTES: readonly {
  readonly name: string;
  readonly path: (threadId: string) => string;
  readonly init?: RequestInit;
}[] = [
  { name: 'GET 歷史', path: historyPath },
  { name: 'GET 子代理歷史', path: (id) => subagentHistoryPath(id, 'r1') },
  { name: 'GET 軌跡', path: (id) => `${trajectoryTurnPath(id)}?turn=t1` },
  { name: 'GET 檔案引用', path: (id) => fileReferencesPath(id) },
  { name: 'GET @ 會話引用', path: (id) => sessionReferencesPath(id) },
  { name: 'GET 改動摘要', path: (id) => `${changesSummaryPath(id)}?seq=1` },
  { name: 'GET 改動 diff', path: (id) => `${changesDiffPath(id)}?seq=1&index=0` },
  {
    name: 'GET 附件',
    path: (id) => `/threads/${id}/attachments/${encodeURIComponent(`sha256:${'b'.repeat(64)}`)}`,
  },
  {
    name: 'POST 上傳',
    path: (id) => uploadPath(id),
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array([1, 2, 3]),
    },
  },
  { name: 'POST 開下行', path: (id) => `/threads/${id}/stream`, init: command('stream') },
  ...[
    'run.start',
    'run.cancel',
    'input.respond',
    'queue.update',
    'slash.run',
    'slash.list',
    'thread.rename',
    'thread.pin',
    'thread.unpin',
    'thread.archive',
    'thread.unarchive',
    'thread.fork',
    'thread.delete',
    'thread.restore',
    'subagent.send',
    'feedback.rate',
  ].map((method) => ({
    name: `POST ${method}`,
    path: (id: string) => `/threads/${id}/commands/${method}`,
    init: command(
      method,
      method === 'thread.fork'
        ? { messageId: 'm1' }
        : method === 'thread.rename'
          ? { title: '新名字' }
          : {},
    ),
  })),
];

async function refused(response: Response): Promise<boolean> {
  const text = await response.clone().text();
  try {
    return (JSON.parse(text) as { error?: unknown }).error === THREAD_NOT_OWNED;
  } catch {
    return false;
  }
}

describe('每一條指名 thread 的路由：帳號只碰得到自己的', () => {
  for (const route of ROUTES) {
    it(`${route.name}：別人的、嵌入開的一律 thread_not_owned，不建 agent；自己的過得了閘`, async () => {
      const { handler } = await rig();
      const call = (who: string, threadId: string) =>
        send(handler, who, route.path(threadId), route.init);

      // B 碰 A 的、開發者管理員碰 A 的、買方管理員碰 A 的、A 碰 B 的
      expect(await refused(await call('b', 'ta'))).toBe(true);
      expect(await refused(await call('admin', 'ta'))).toBe(true);
      expect(await refused(await call('buyer', 'ta'))).toBe(true);
      expect(await refused(await call('a', 'tb'))).toBe(true);
      // 沒有擁有者的舊 thread：一般使用者、買方管理員碰不到
      expect(await refused(await call('a', 'legacy'))).toBe(true);
      expect(await refused(await call('buyer', 'legacy'))).toBe(true);
      // 嵌入身分開的：帳號（含開發者管理員）一律碰不到
      expect(await refused(await call('a', 'emb'))).toBe(true);
      expect(await refused(await call('admin', 'emb'))).toBe(true);
      // 被拒的都沒有為它建 agent
      expect(built).toEqual([]);

      // 自己的、開發者管理員碰舊 thread：過了閘（回的不是 thread_not_owned）
      expect(await refused(await call('a', 'ta'))).toBe(false);
      expect(await refused(await call('admin', 'legacy'))).toBe(false);
      expect(await refused(await call('admin', 'tadmin'))).toBe(false);
    });
  }
});

describe('header 讀不出來的 thread：閘門照拒，誰都動不了它', () => {
  for (const route of ROUTES) {
    it(`${route.name}：開發者管理員與一般帳號都被擋，沒建 agent、沒刪、沒改`, async () => {
      const { handler, org } = await rig();
      unreadable.add('bad');
      for (const who of ['admin', 'a']) {
        const response = await send(handler, who, route.path('bad'), route.init);
        const text = await response.clone().text();
        expect(text).not.toContain('"type":"success"');
        expect(
          response.status === 200 ? (await refused(response)) || text.includes('"error"') : true,
        ).toBe(true);
      }
      expect(built).toEqual([]);
      expect(deleted).toEqual([]);
      expect(org.pinnedThreadIds).not.toContain('bad');
      expect(org.archivedThreadIds).not.toContain('bad');
    });
  }
});

describe('新 thread 歸開它的帳號', () => {
  it('帳號第一次碰一個新 id：記它當擁有者，別人之後打不開', async () => {
    const { handler } = await rig();
    const opened = await send(handler, 'a', historyPath('fresh'));
    expect(await refused(opened)).toBe(false);
    expect(disk.get('fresh')).toEqual({ profile: 'full', owner: OWNED_BY_A });
    expect(await refused(await send(handler, 'b', historyPath('fresh')))).toBe(true);
    expect(await refused(await send(handler, 'admin', historyPath('fresh')))).toBe(true);
    expect(await refused(await send(handler, 'a', historyPath('fresh')))).toBe(false);
  });

  it('不指名 thread 的建立路徑（上傳、改名）一樣記擁有者', async () => {
    const { handler } = await rig();
    await send(handler, 'b', `${trajectoryTurnPath('up')}?seq=1`);
    expect(disk.get('up')?.owner).toEqual(OWNED_BY_B);
    expect(await refused(await send(handler, 'a', `${trajectoryTurnPath('up')}?seq=1`))).toBe(true);
  });

  it('同一個新 id 兩個帳號同時搶：先建起來的算，另一個建好之後再核一次被拒', async () => {
    const { handler } = await rig();
    const [first, second] = await Promise.all([
      send(handler, 'a', historyPath('race')),
      send(handler, 'b', historyPath('race')),
    ]);
    const owners = [await refused(first), await refused(second)];
    expect(owners.filter(Boolean)).toHaveLength(1);
    const winner = disk.get('race')?.owner;
    expect(winner).toEqual(owners[0] ? OWNED_BY_B : OWNED_BY_A);
  });

  it('分叉出來的 thread 歸分叉的人', async () => {
    const { handler } = await rig();
    disk.set('src', { profile: 'full', owner: OWNED_BY_A });
    const forked = await send(
      handler,
      'a',
      '/threads/src/commands/thread.fork',
      command('thread.fork', { messageId: 'm1' }),
    );
    expect(forked.status).toBe(200);
    const children = [...disk.entries()].filter(([id]) => id !== 'src' && id.length > 8);
    for (const [, access] of children) expect(access.owner).toEqual(OWNED_BY_A);
  });
});

describe('列表、搜尋、@ 候選、已刪除、整理集合：只給自己的', () => {
  async function listIds(handler: ReturnType<typeof createWireHandler>, who: string) {
    const response = await send(handler, who, '/threads');
    const body = (await response.json()) as { result: { items: { threadId: string }[] } };
    return body.result.items.map((item) => item.threadId).sort();
  }

  it('列表', async () => {
    const { handler } = await rig();
    expect(await listIds(handler, 'a')).toEqual(['ta']);
    expect(await listIds(handler, 'b')).toEqual(['tb']);
    expect(await listIds(handler, 'buyer')).toEqual([]);
    expect(await listIds(handler, 'admin')).toEqual(['legacy', 'tadmin']);
    expect(await listIds(handler, 'owner')).toEqual(['emb', 'legacy', 'ta', 'tadmin', 'tb']);
  });

  it('搜尋', async () => {
    const { handler } = await rig();
    const ids = async (who: string) => {
      const response = await send(handler, who, THREAD_SEARCH_PATH, command('', { query: 'x' }));
      const body = JSON.stringify(await response.json());
      return ['ta', 'tb', 'tadmin', 'legacy', 'emb'].filter((id) => body.includes(`"${id}"`));
    };
    // 搜尋的本文是 { query }
    const search = async (who: string) => {
      const response = await send(handler, who, THREAD_SEARCH_PATH, {
        method: 'POST',
        body: JSON.stringify({ query: '內容' }),
      });
      const body = (await response.json()) as { result: { items: { threadId: string }[] } };
      return body.result.items.map((item) => item.threadId).sort();
    };
    void ids;
    expect(await search('a')).toEqual(['ta']);
    expect(await search('b')).toEqual(['tb']);
    expect(await search('admin')).toEqual(['legacy', 'tadmin']);
  });

  it('@ 會話候選只列自己的帳號開的；沒有擁有者的 thread 與主機不列帳號開的', async () => {
    const { handler } = await rig();
    const candidates = async (who: string, threadId: string) => {
      const response = await send(handler, who, sessionReferencesPath(threadId));
      const body = (await response.json()) as {
        result: { candidates: { sessionId: string }[] };
      };
      return body.result.candidates.map((item) => item.sessionId).sort();
    };
    expect(await candidates('a', 'ta')).toEqual(['ta']);
    expect(await candidates('b', 'tb')).toEqual(['tb']);
    expect(await candidates('admin', 'legacy')).toEqual(['tadmin']);
    expect(await candidates('owner', 'legacy')).toEqual(['emb', 'legacy']);
  });

  it('已刪除清單只給刪它的帳號；別人復原不了', async () => {
    const { handler } = await rig();
    await send(handler, 'a', '/threads/ta/commands/thread.delete', command('thread.delete'));
    expect(deleted.map((row) => row.threadId)).toEqual(['ta']);
    const deletedIds = async (who: string) => {
      const response = await send(handler, who, '/threads/deleted');
      const body = (await response.json()) as { result: { items: { threadId: string }[] } };
      return body.result.items.map((item) => item.threadId);
    };
    expect(await deletedIds('a')).toEqual(['ta']);
    expect(await deletedIds('b')).toEqual([]);
    expect(await deletedIds('admin')).toEqual([]);
    expect(
      await refused(
        await send(handler, 'b', '/threads/ta/commands/thread.restore', command('thread.restore')),
      ),
    ).toBe(true);
    expect(disk.has('ta')).toBe(false);
    expect(
      await refused(
        await send(handler, 'a', '/threads/ta/commands/thread.restore', command('thread.restore')),
      ),
    ).toBe(false);
    expect(disk.has('ta')).toBe(true);
  });

  it('釘選與封存的回應與列表只留自己的 id', async () => {
    const { handler, org } = await rig();
    await org.pin('tb', async () => true);
    await org.pin('tadmin', async () => true);
    const pinned = await send(
      handler,
      'a',
      '/threads/ta/commands/thread.pin',
      command('thread.pin'),
    );
    const body = (await pinned.json()) as { result: { value: { pinnedThreadIds: string[] } } };
    expect(body.result.value.pinnedThreadIds).toEqual(['ta']);
    const list = await send(handler, 'a', '/threads');
    const listed = (await list.json()) as {
      result: { pinnedThreadIds: string[]; archivedThreadIds: string[] };
    };
    expect(listed.result.pinnedThreadIds).toEqual(['ta']);
    expect(listed.result.archivedThreadIds).toEqual([]);
    const adminList = await send(handler, 'admin', '/threads');
    const adminListed = (await adminList.json()) as { result: { pinnedThreadIds: string[] } };
    expect(adminListed.result.pinnedThreadIds).toEqual(['tadmin']);
  });
});

describe('全域下行只送自己的 thread 的框', () => {
  async function frames(
    handler: ReturnType<typeof createWireHandler>,
    who: string,
    during: () => Promise<void>,
  ): Promise<string[]> {
    const abort = new AbortController();
    const response = await send(handler, who, THREAD_FEED_PATH, { signal: abort.signal });
    const reader = response.body!.getReader();
    const seen: string[] = [];
    const reading = (async () => {
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          seen.push(decoder.decode(value));
        }
      } catch {
        return;
      }
    })();
    await during();
    await new Promise((resolve) => setTimeout(resolve, 50));
    abort.abort();
    await reading;
    return seen;
  }

  it('A 說話：A 的下行看得到 ta 的狀態，B 與開發者管理員看不到', async () => {
    const { handler } = await rig();
    const speak = async () => {
      await send(
        handler,
        'a',
        '/threads/ta/commands/run.start',
        command('run.start', {
          assistant_id: 'nexus',
          input: { messages: [{ role: 'human', content: '你好' }] },
          request_id: 'r1',
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    };
    const idle = async () => new Promise<void>((resolve) => setTimeout(resolve, 150));
    const [forA, forB, forAdmin, forOwner] = await Promise.all([
      frames(handler, 'a', speak),
      frames(handler, 'b', idle),
      frames(handler, 'admin', idle),
      frames(handler, 'owner', idle),
    ]);
    expect(forOwner.join('')).toContain('"threadId":"ta"');
    expect(forA.join('')).toContain('"threadId":"ta"');
    expect(forB.join('')).not.toContain('"ta"');
    expect(forAdmin.join('')).not.toContain('"ta"');
  });
});

describe('per-thread 前台：記憶體與磁碟上都還沒有的新 thread，問它的對話行程（#3822）', () => {
  type LiveAccess = NonNullable<
    NonNullable<WireHandlerOptions['threadActivityElsewhere']>['access']
  >;

  /**
   * 前台的形狀：記憶體裡沒有 thread，全域下行由外面接進來的 `tnew` 講話；磁碟上一開始沒有它（還沒第一次落盤）。
   * 每次冷讀磁碟都記一筆，`diskReads` 等得到第 n 次。
   */
  function front(access: LiveAccess | undefined) {
    const feed = new ThreadFeed();
    const listeners = new Set<(activity: PumpActivity) => void>();
    const onDisk = { owner: undefined as ThreadOwner | undefined };
    const reads: (() => void)[] = [];
    let readCount = 0;
    const handler = createWireHandler({
      auth: { authenticate: (headers) => WHO[headers.get('x-who') ?? 'owner'] },
      createAgent: async () => {
        throw new Error('前台不建 thread');
      },
      storedAccess: async () => {
        readCount += 1;
        for (const wake of reads.splice(0)) wake();
        return onDisk.owner === undefined ? undefined : { profile: 'full', owner: onDisk.owner };
      },
      threadFeed: feed,
      threadActivityElsewhere: {
        activity: async () => [],
        stop: async () => undefined,
        ...(access !== undefined && { access }),
      },
    });
    const source: FeedSource = {
      threadId: 'tnew',
      pendings: [],
      watch: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    feed.attach(source);
    const tell = (running: boolean): void => {
      for (const listener of listeners) listener({ type: 'status', running });
    };
    const diskRead = (n: number): Promise<void> =>
      readCount >= n ? Promise.resolve() : new Promise((resolve) => reads.push(resolve));
    return { handler, feed, tell, onDisk, diskRead };
  }

  /** 開 `who` 的全域下行，`during` 講完之後收掉，回這條線上 `tnew` 的狀態。 */
  async function statuses(
    rigged: ReturnType<typeof front>,
    who: string,
    during: () => Promise<void>,
  ): Promise<boolean[]> {
    const response = await send(rigged.handler, who, THREAD_FEED_PATH);
    const seen: boolean[] = [];
    const reading = (async () => {
      for await (const frame of decodeSseData(response.body!)) {
        const parsed = frame as { type?: string; threadId?: string; running?: boolean };
        if (parsed.type === 'status' && parsed.threadId === 'tnew') seen.push(parsed.running!);
      }
    })();
    await during();
    rigged.feed.close();
    await reading;
    await rigged.handler.close();
    return seen;
  }

  /** 照 #3822 那一輪的先後：`true` 在第一次落盤之前到、`false` 在之後。 */
  const turn = (rigged: ReturnType<typeof front>) => async () => {
    rigged.tell(true);
    await rigged.diskRead(1);
    rigged.onDisk.owner = OWNED_BY_A;
    rigged.tell(false);
  };

  it('對話行程說是 A 的：A 收得到落盤之前的 running: true', async () => {
    const rigged = front(async () => ({ profile: 'full', owner: OWNED_BY_A }));
    expect(await statuses(rigged, 'a', turn(rigged))).toEqual([true, false]);
  });

  it('對話行程說是 A 的：B 收不到', async () => {
    const rigged = front(async () => ({ profile: 'full', owner: OWNED_BY_A }));
    expect(await statuses(rigged, 'b', turn(rigged))).toEqual([]);
  });

  it('對話行程答不出（沒有行程、它也不知道）：落盤之前的那一框不給', async () => {
    const rigged = front(async () => undefined);
    expect(await statuses(rigged, 'a', turn(rigged))).toEqual([false]);
  });

  it('問對話行程拋了：落盤之前的那一框不給', async () => {
    const rigged = front(async () => {
      throw new Error('連不上');
    });
    expect(await statuses(rigged, 'a', turn(rigged))).toEqual([false]);
  });

  it('磁碟上已經有的：不問對話行程', async () => {
    const asked: string[] = [];
    const rigged = front(async (threadId) => {
      asked.push(threadId);
      return undefined;
    });
    rigged.onDisk.owner = OWNED_BY_A;
    const seen = await statuses(rigged, 'a', async () => {
      rigged.tell(true);
      rigged.tell(false);
    });
    expect(seen).toEqual([true, false]);
    expect(asked).toEqual([]);
  });
});

describe('對話行程的 access 路由：只答綁著的那一條、只給主機擁有者', () => {
  const ask = (handler: ReturnType<typeof createWireHandler>, who: string, threadId: string) =>
    send(handler, who, internalThreadPath(threadId, 'access'), { method: 'GET' });

  it('還沒落盤的新 thread：答記憶體裡的擁有者', async () => {
    const { handler } = await rig({ boundThread: () => 'tnew' });
    expect((await send(handler, 'a', historyPath('tnew'))).status).toBe(200);
    disk.delete('tnew');
    const response = await ask(handler, 'owner', 'tnew');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ access: { profile: 'full', owner: OWNED_BY_A } });
    await handler.close();
  });

  it('沒有擁有者的：只回設定檔', async () => {
    const { handler } = await rig({ boundThread: () => 'legacy' });
    expect(await (await ask(handler, 'owner', 'legacy')).json()).toEqual({
      access: { profile: 'full' },
    });
    await handler.close();
  });

  it('哪裡都沒有：回 null', async () => {
    const { handler } = await rig({ boundThread: () => 'tnone' });
    expect(await (await ask(handler, 'owner', 'tnone')).json()).toEqual({ access: null });
    await handler.close();
  });

  it('header 讀不了：500', async () => {
    unreadable.add('tbad');
    const { handler } = await rig({ boundThread: () => 'tbad' });
    expect((await ask(handler, 'owner', 'tbad')).status).toBe(500);
    await handler.close();
  });

  it('不是綁著的那一條：404', async () => {
    const { handler } = await rig({ boundThread: () => 'tb' });
    expect((await ask(handler, 'owner', 'ta')).status).toBe(404);
    await handler.close();
  });

  it('POST：不答', async () => {
    const { handler } = await rig({ boundThread: () => 'ta' });
    const response = await send(handler, 'owner', internalThreadPath('ta', 'access'), {
      method: 'POST',
    });
    expect(response.status).not.toBe(200);
    await handler.close();
  });

  it('帳號問：不答', async () => {
    const { handler } = await rig({ boundThread: () => 'ta' });
    const response = await ask(handler, 'a', 'ta');
    expect(await response.text()).not.toContain('"access"');
    await handler.close();
  });
});

describe('前台的 socket 轉送：access 問那條 thread 的對話行程', () => {
  function port(reply: unknown, sockets: Record<string, string | undefined> = { tnew: '/s' }) {
    const asked: string[] = [];
    const access = threadActivityOverSocket(
      { socketOf: (threadId: string) => sockets[threadId] } as never,
      {
        forward: async (request: Request) => {
          asked.push(`${request.method} ${new URL(request.url).pathname}`);
          return reply instanceof Response ? reply : Response.json(reply);
        },
      } as never,
    ).access!;
    return { access, asked };
  }

  it('GET 那條的 access 路徑，照回的解', async () => {
    const { access, asked } = port({ access: { profile: 'full', owner: OWNED_BY_A } });
    expect(await access('tnew')).toEqual({ profile: 'full', owner: OWNED_BY_A });
    expect(asked).toEqual([`GET ${internalThreadPath('tnew', 'access')}`]);
  });

  it('嵌入身分的擁有者、沒有擁有者的、null', async () => {
    expect(await port({ access: { profile: 'embed', owner: EMBED_OWNER } }).access('tnew')).toEqual(
      { profile: 'embed', owner: EMBED_OWNER },
    );
    expect(await port({ access: { profile: 'full' } }).access('tnew')).toEqual({
      profile: 'full',
    });
    expect(await port({ access: null }).access('tnew')).toBeUndefined();
  });

  it('沒有行程：不送、回 undefined', async () => {
    const { access, asked } = port({ access: null }, {});
    expect(await access('tnew')).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('非 2xx：拋', async () => {
    await expect(port(new Response('nope', { status: 500 })).access('tnew')).rejects.toThrow(
      '回 500（access）',
    );
  });

  it.each([
    ['body 是 null', null],
    ['沒有 access 這一格', {}],
    ['access 不是物件', { access: 'a' }],
    ['設定檔認不得', { access: { profile: 'other' } }],
    ['擁有者不是物件', { access: { profile: 'full', owner: 'acc-a' } }],
    ['擁有者是 null', { access: { profile: 'full', owner: null } }],
    ['擁有者沒有 userId', { access: { profile: 'full', owner: { kind: 'account' } } }],
    ['帳號以外的 kind', { access: { profile: 'full', owner: { kind: 'x', userId: 'u' } } }],
    ['嵌入擁有者缺欄位', { access: { profile: 'full', owner: { userId: 'u', embedder: 'crm' } } }],
  ])('%s：拋認不得', async (_name, reply) => {
    await expect(port(reply).access('tnew')).rejects.toThrow('的對話行程回的 access 認不得');
  });
});

describe('擁有權判斷表', () => {
  const user = account('acc-a', 'user');
  const admin = account('acc-admin', 'developer-admin');
  const buyer = account('acc-buyer', 'buyer-admin');
  it('自己的才開得了；沒有擁有者的只有開發者管理員；嵌入的一律不', () => {
    expect(mayAccountOpenThread(user, { profile: 'full', owner: OWNED_BY_A })).toBe(true);
    expect(mayAccountOpenThread(admin, { profile: 'full', owner: OWNED_BY_A })).toBe(false);
    expect(mayAccountOpenThread(buyer, { profile: 'full', owner: OWNED_BY_A })).toBe(false);
    expect(mayAccountOpenThread(user, { profile: 'full' })).toBe(false);
    expect(mayAccountOpenThread(buyer, { profile: 'full' })).toBe(false);
    expect(mayAccountOpenThread(admin, { profile: 'full' })).toBe(true);
    expect(mayAccountOpenThread(user, { profile: 'embed', owner: EMBED_OWNER })).toBe(false);
    expect(mayAccountOpenThread(admin, { profile: 'embed', owner: EMBED_OWNER })).toBe(false);
  });

  it('@ 引用：帳號 thread 只讀同帳號的；其餘不讀帳號開的', () => {
    const mine = referenceVisibleTo(OWNED_BY_A);
    expect(mine({ version: 57, id: 'x', createdAt: 1, owner: { userId: 'acc-a' } })).toBe(true);
    expect(mine({ version: 57, id: 'x', createdAt: 1, owner: { userId: 'acc-b' } })).toBe(false);
    expect(mine({ version: 57, id: 'x', createdAt: 1 })).toBe(false);
    const plain = referenceVisibleTo(undefined);
    expect(plain({ version: 57, id: 'x', createdAt: 1, owner: { userId: 'acc-a' } })).toBe(false);
    expect(plain({ version: 57, id: 'x', createdAt: 1 })).toBe(true);
  });
});

describe('嵌入既有行為照舊', () => {
  it('嵌入身分打不開帳號開的 thread；開得了自己開的', async () => {
    const { handler } = await rig();
    const embedded = (id: string) =>
      readHistory(handler, `${BASE}/embed${historyPath(id)}`, { 'x-who': 'embed' });
    expect(await embedded('ta')).toMatchObject({ type: 'error' });
    expect(await embedded('emb')).toMatchObject({ type: 'success' });
  });
});
