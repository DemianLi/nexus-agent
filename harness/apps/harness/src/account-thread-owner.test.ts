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

import { SESSION_LOG_FORMAT_VERSION } from '@nexus/core';
import type { StoredSessionHeader } from '@nexus/core';
import {
  changesDiffPath,
  changesSummaryPath,
  decodeSseData,
  fileReferencesPath,
  historyPath,
  sessionReferencesPath,
  subagentHistoryPath,
  THREAD_FEED_PATH,
  THREAD_NOT_OWNED,
  THREAD_SEARCH_PATH,
  threadEventsPath,
  threadLogPath,
  trajectoryTurnPath,
  uploadPath,
} from '@nexus/wire';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AttachmentStore, attachmentsRootOf } from './attachment-store.js';
import { readHistory, scriptedThreadAgent } from './embed/embed-rig.fixture.js';
import type { ThreadProfile } from './embed/profile.js';
import {
  mayAccountDownloadLog,
  mayAccountOpenThread,
  referenceVisibleTo,
} from './embed/thread-owner.js';
import type { ThreadOwner } from './embed/thread-owner.js';
import type { LogDownloadRecord } from './accounts/account-audit.js';
import { loopbackRequest } from './fixtures.js';
import { storedAccessOf } from './session-list.js';
import type { StoredThreadAccess } from './session-list.js';
import { ThreadFeed, type FeedSource } from './thread-feed.js';
import { ThreadOrganization } from './thread-organization.js';
import type { PumpActivity } from './thread-pump.js';
import { createWireHandler } from './wire-handler.js';
import type { ThreadLogPort, WireHandlerOptions } from './wire-handler.js';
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
let subagents: Map<string, StoredSessionHeader>;

function headerOf(threadId: string): StoredSessionHeader | undefined {
  const access = disk.get(threadId);
  if (access === undefined) return subagents.get(threadId);
  const { owner } = access;
  return {
    version: SESSION_LOG_FORMAT_VERSION,
    id: threadId,
    createdAt: 1,
    ...(access.profile === 'embed' && { profile: 'embed' as const }),
    ...(owner !== undefined && { owner: { userId: owner.userId } }),
    ...(owner !== undefined &&
      owner.kind === undefined && {
        embedOrigin: { embedder: owner.embedder, loginSessionSha256: owner.loginSessionSha256 },
      }),
  };
}

const subagentOf = (parent: string): StoredSessionHeader => ({
  version: SESSION_LOG_FORMAT_VERSION,
  id: `${parent}/bg-1`,
  createdAt: 1,
  parentSession: parent,
  origin: 'subagent',
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nexus-account-owner-'));
  built = [];
  deleted = [];
  unreadable = new Set();
  subagents = new Map();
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
    storedAccess: (threadId) =>
      storedAccessOf(threadId, async (id) => {
        if (unreadable.has(id)) throw new Error(`header 壞了：${id}`);
        return headerOf(id);
      }),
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
  { name: 'GET 原始事件', path: (id) => `${threadEventsPath(id)}?from=0` },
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
    'feedback.put',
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

  const CREATING: readonly {
    readonly name: string;
    readonly path: (id: string) => string;
    readonly init?: RequestInit;
  }[] = [
    { name: '讀軌跡', path: (id) => `${trajectoryTurnPath(id)}?seq=1` },
    { name: '檔案引用', path: (id) => fileReferencesPath(id) },
    {
      name: '上傳',
      path: (id) => uploadPath(id),
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: new Uint8Array([1, 2, 3]),
      },
    },
  ];
  for (const route of CREATING) {
    it(`${route.name}建出來的 thread 一樣記擁有者`, async () => {
      const { handler } = await rig({ attachments: new AttachmentStore(attachmentsRootOf(dir)) });
      await send(handler, 'b', route.path('up'), route.init);
      expect(disk.get('up')?.owner).toEqual(OWNED_BY_B);
      expect(await refused(await send(handler, 'a', route.path('up'), route.init))).toBe(true);
    });
  }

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

describe('per-thread 前台：落盤之前的 running: true 也送到擁有者的全域下行（#3822）', () => {
  type LiveAccess = NonNullable<WireHandlerOptions['threadAccessElsewhere']>;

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
      ...(access !== undefined && { threadAccessElsewhere: access }),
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

describe('子代理的會話照父會話的擁有者擋（#3790）', () => {
  const SUB = 'ta/bg-1';
  const at = (threadId: string, method: string) =>
    `/threads/${encodeURIComponent(threadId)}/commands/${method}`;

  for (const method of ['thread.delete', 'thread.archive', 'thread.pin']) {
    it(`${method}：開發者管理員、別的帳號、買方管理員都被拒，沒刪、沒動整理檔；父會話的帳號過得了閘`, async () => {
      subagents.set(SUB, subagentOf('ta'));
      const { handler, org } = await rig();
      for (const who of ['admin', 'b', 'buyer']) {
        expect(await refused(await send(handler, who, at(SUB, method), command(method)))).toBe(
          true,
        );
      }
      expect(deleted).toEqual([]);
      expect(org.pinnedThreadIds).not.toContain(SUB);
      expect(org.archivedThreadIds).not.toContain(SUB);
      expect(built).toEqual([]);
      expect(await refused(await send(handler, 'a', at(SUB, method), command(method)))).toBe(false);
    });
  }

  it('父會話讀不到：當沒有擁有者的舊 thread，只有開發者管理員過得了閘', async () => {
    subagents.set('gone/bg-1', subagentOf('gone'));
    const { handler } = await rig();
    const archive = (who: string) =>
      send(handler, who, at('gone/bg-1', 'thread.archive'), command('thread.archive'));
    expect(await refused(await archive('a'))).toBe(true);
    expect(await refused(await archive('admin'))).toBe(false);
  });
});

describe('run.cancel 讀不了子代理 header 的分支（#3790）', () => {
  async function cancelWithBrokenHeader(who: string, path: string) {
    const warnings: string[] = [];
    const { handler } = await rig({
      isSubagentSession: async () => {
        throw new Error('header 壞了');
      },
      warn: (message) => warnings.push(message),
    });
    const response = await send(handler, who, path, command('run.cancel'));
    return { body: (await response.json()) as unknown, warnings };
  }

  it('主機擁有者：當不是子代理，記一行 warn，照常回受理，不建 agent', async () => {
    const { body, warnings } = await cancelWithBrokenHeader(
      'owner',
      '/threads/legacy/commands/run.cancel',
    );
    expect(body).toMatchObject({
      type: 'success',
      result: { ok: true, value: { accepted: true } },
    });
    expect(warnings).toContainEqual(
      expect.stringContaining('run.cancel 查不了 "legacy" 是不是子代理會話（header 壞了）'),
    );
    expect(built).toEqual([]);
  });

  it('嵌入身分對自己的 thread：同樣記 warn、照常回受理', async () => {
    const { body, warnings } = await cancelWithBrokenHeader(
      'embed',
      '/embed/threads/emb/commands/run.cancel',
    );
    expect(body).toMatchObject({
      type: 'success',
      result: { ok: true, value: { accepted: true } },
    });
    expect(warnings).toContainEqual(expect.stringContaining('run.cancel 查不了 "emb"'));
  });
});

describe('對話行程答前台的 access（#3790）', () => {
  it('記憶體裡的 thread 回設定檔與擁有者，header 還沒落盤也一樣；還沒建的回 null', async () => {
    const { handler } = await rig({ boundThread: () => 'fresh' });
    const access = async () =>
      (await send(handler, 'owner', '/internal/threads/fresh/access')).json();
    expect(await access()).toEqual({ access: null });
    expect(await refused(await send(handler, 'a', historyPath('fresh')))).toBe(false);
    disk.delete('fresh');
    expect(await access()).toEqual({ access: { profile: 'full', owner: OWNED_BY_A } });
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

describe('會話日誌下載（#3946）：誰能下載誰的', () => {
  const ROLES: Readonly<Record<string, AccountPrincipal['role']>> = {
    'acc-a': 'user',
    'acc-b': 'user',
    'acc-admin': 'developer-admin',
  };
  const BYTES = new TextEncoder().encode('{"v":1}\n{"type":"turn/start"}\n');

  function logPort(overrides: Partial<ThreadLogPort> = {}) {
    const audit: LogDownloadRecord[] = [];
    const reads: string[] = [];
    const port: ThreadLogPort = {
      accountRole: (accountId) => ROLES[accountId],
      read: async (threadId) => {
        reads.push(threadId);
        return disk.has(threadId) ? { fileName: 'session.v7.jsonl', bytes: BYTES } : undefined;
      },
      recordDownload: async (entry) => {
        audit.push(entry);
      },
      ...overrides,
    };
    return { port, audit, reads };
  }

  const download = (handler: ReturnType<typeof createWireHandler>, who: string, id: string) =>
    send(handler, who, threadLogPath(id));

  it('照角色與開的人分：買方管理員只有一般使用者的；開發者管理員與主機擁有者全部；一般使用者一律不行', async () => {
    const { port, audit } = logPort();
    const { handler } = await rig({ threadLog: port });
    const status = async (who: string, id: string) => (await download(handler, who, id)).status;

    // 一般使用者：連自己的也不行（角色那道就擋，403）
    expect(await status('a', 'ta')).toBe(403);
    // 買方管理員：一般使用者開的可以，開發者管理員開的、沒擁有者的、嵌入的不行
    expect(await status('buyer', 'ta')).toBe(200);
    expect(await status('buyer', 'tb')).toBe(200);
    for (const id of ['tadmin', 'legacy', 'emb']) {
      const response = await download(handler, 'buyer', id);
      expect(response.status).toBe(403);
      expect(await refused(response)).toBe(true);
    }
    // 開發者管理員與主機擁有者：全部
    for (const who of ['admin', 'owner']) {
      for (const id of ['ta', 'tadmin', 'legacy', 'emb']) expect(await status(who, id)).toBe(200);
    }
    // 下載不為那條 thread 建 agent
    expect(built).toEqual([]);
    // 帳號記帳號與那一次登入，主機擁有者記 `byHostOwner`
    const by = (row: LogDownloadRecord) => ('byHostOwner' in row ? 'host' : row.by);
    expect(audit.map((row) => [row.threadId, by(row)])).toEqual([
      ['ta', 'acc-buyer'],
      ['tb', 'acc-buyer'],
      ...['ta', 'tadmin', 'legacy', 'emb'].map((id) => [id, 'acc-admin']),
      ...['ta', 'tadmin', 'legacy', 'emb'].map((id) => [id, 'host']),
    ]);
    expect(audit.at(-1)).toEqual({
      event: 'log_download',
      threadId: 'emb',
      bytes: BYTES.length,
      byHostOwner: true,
    });
  });

  it('擁有者帳號在帳號簿裡查不到：買方管理員不行，開發者管理員照樣可以', async () => {
    disk.set('tgone', { profile: 'full', owner: { kind: 'account', userId: 'acc-gone' } });
    const { port } = logPort();
    const { handler } = await rig({ threadLog: port });
    expect((await download(handler, 'buyer', 'tgone')).status).toBe(403);
    expect((await download(handler, 'admin', 'tgone')).status).toBe(200);
  });

  it('回的是原樣的位元組，帶下載的 header；稽核記誰、哪條、多大', async () => {
    const { port, audit } = logPort();
    const { handler } = await rig({ threadLog: port });
    const response = await download(handler, 'buyer', 'ta');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(BYTES);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'application/x-ndjson',
      'content-disposition': 'attachment; filename="ta.session.v7.jsonl"',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
    const buyer = WHO.buyer as AccountPrincipal;
    expect(audit).toEqual([
      {
        event: 'log_download',
        threadId: 'ta',
        bytes: BYTES.length,
        by: 'acc-buyer',
        byLoginId: buyer.loginId,
      },
    ]);
  });

  it('HEAD 只回能不能下載：不讀檔、不記稽核', async () => {
    const { port, audit, reads } = logPort();
    const { handler } = await rig({ threadLog: port });
    const head = (who: string, id: string) =>
      send(handler, who, threadLogPath(id), { method: 'HEAD' });
    expect((await head('buyer', 'ta')).status).toBe(200);
    expect((await head('buyer', 'tadmin')).status).toBe(403);
    expect(reads).toEqual([]);
    expect(audit).toEqual([]);
  });

  it('id 不合格式回 400，在碰檔案系統之前', async () => {
    const { port, reads } = logPort();
    const { handler } = await rig({ threadLog: port });
    for (const raw of ['..%2Fx', '..%2F..%2Fetc', 'a%20b', '.hidden', 'a%5Cb', 'x'.repeat(129)]) {
      const response = await send(handler, 'admin', `/threads/${raw}/log`);
      expect(response.status, raw).toBe(400);
    }
    expect(reads).toEqual([]);
  });

  it('沒有這條 thread、檔不在：404；稽核寫不進去或讀不了：500，不送內容', async () => {
    const { handler: plain } = await rig({ threadLog: logPort().port });
    expect((await download(plain, 'admin', 'nope')).status).toBe(404);

    const { handler: vanished } = await rig({
      threadLog: logPort({ read: async () => undefined }).port,
    });
    expect((await download(vanished, 'admin', 'ta')).status).toBe(404);

    const { handler: noAudit } = await rig({
      threadLog: logPort({
        recordDownload: async () => {
          throw new Error('disk full');
        },
      }).port,
    });
    const failed = await download(noAudit, 'admin', 'ta');
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain('turn/start');

    const { handler: unreadableLog } = await rig({
      threadLog: logPort({
        read: async () => {
          throw new Error('EIO');
        },
      }).port,
    });
    expect((await download(unreadableLog, 'admin', 'ta')).status).toBe(500);
  });

  it('沒接（對話行程）：404；方法與 content-type 的閘門照舊', async () => {
    const { handler: none } = await rig();
    expect((await download(none, 'admin', 'ta')).status).toBe(404);
    const { handler } = await rig({ threadLog: logPort().port });
    expect((await send(handler, 'admin', threadLogPath('ta'), { method: 'POST' })).status).toBe(
      404,
    );
    expect(
      (
        await handler.handle(
          loopbackRequest(`${BASE}${threadLogPath('ta')}`, { headers: { 'x-who': 'admin' } }),
        )
      ).status,
    ).toBe(415);
  });

  it('mayAccountDownloadLog：一般使用者連自己的也不行；買方管理員看的是擁有者是不是帳號', () => {
    const a = WHO.a as AccountPrincipal;
    expect(mayAccountDownloadLog(a, OWNED_BY_A, 'user')).toBe(false);
    const buyer = WHO.buyer as AccountPrincipal;
    expect(mayAccountDownloadLog(buyer, OWNED_BY_A, 'user')).toBe(true);
    expect(mayAccountDownloadLog(buyer, EMBED_OWNER, 'user')).toBe(false);
  });
});

describe('原始事件（#3946）：依 seq 分頁、原樣', () => {
  it('講完一輪之後讀得到，limit 切頁、next 接得上，從頭讀完跟一次讀完一樣', async () => {
    const { handler } = await rig();
    const started = await send(
      handler,
      'a',
      '/threads/ta/commands/run.start',
      command('run.start', {
        assistant_id: 'nexus',
        input: { messages: [{ role: 'human', content: '你好' }] },
        request_id: 'r1',
      }),
    );
    expect(started.status).toBe(200);
    type Page = { events: { seq: number; type: string }[]; next: number | null };
    const page = async (query: string): Promise<Page> =>
      (
        (await (await send(handler, 'a', `${threadEventsPath('ta')}?${query}`)).json()) as {
          result: Page;
        }
      ).result;
    let all: Page = { events: [], next: null };
    for (let tries = 0; tries < 100; tries += 1) {
      all = await page('from=0');
      if (all.events.some((event) => event.type === 'turn/end')) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(all.events.some((event) => event.type === 'turn/end')).toBe(true);
    expect(all.next).toBeNull();

    const paged: Page['events'] = [];
    let from: number | null = 0;
    while (from !== null) {
      const next: Page = await page(`from=${from}&limit=2`);
      expect(next.events.length).toBeLessThanOrEqual(2);
      paged.push(...next.events);
      from = next.next;
    }
    expect(paged).toEqual(all.events);

    const middle = all.events[2]?.seq ?? 0;
    expect((await page(`from=${middle}`)).events[0]?.seq).toBe(middle);
  });

  it('from、limit 不是整數就是 invalid_argument', async () => {
    const { handler } = await rig();
    for (const query of [
      '',
      'from=-1',
      'from=x',
      'from=1e3',
      'from=1x',
      `from=${'9'.repeat(20)}`,
      'from=0&limit=0',
      'from=0&limit=1.5',
      'from=0&limit=',
    ]) {
      const body = (await (
        await send(handler, 'a', `${threadEventsPath('ta')}?${query}`)
      ).json()) as { error?: string };
      expect(body.error, query).toBe('invalid_argument');
    }
  });

  it('thread 建不起來：回錯誤封包，不讀日誌', async () => {
    const { handler } = await rig({
      createAgent: async () => {
        throw new Error('建不起來');
      },
    });
    const response = await send(handler, 'a', `${threadEventsPath('ta')}?from=0`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { type?: string; error?: string };
    expect(body.type).toBe('error');
    expect(typeof body.error).toBe('string');
  });

  it('別人的 thread 一樣擋在打不打得開那一道；方法與 content-type 的閘門同其他讀的路由', async () => {
    const { handler } = await rig();
    expect(
      (
        (await (await send(handler, 'b', `${threadEventsPath('ta')}?from=0`)).json()) as {
          error?: string;
        }
      ).error,
    ).toBe(THREAD_NOT_OWNED);
    expect(built).toEqual([]);
    expect(
      (await send(handler, 'a', `${threadEventsPath('ta')}?from=0`, { method: 'POST' })).status,
    ).toBe(404);
    expect(
      (
        await handler.handle(
          loopbackRequest(`${BASE}${threadEventsPath('ta')}?from=0`, { headers: { 'x-who': 'a' } }),
        )
      ).status,
    ).toBe(415);
  });
});
