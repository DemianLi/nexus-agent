/**
 * 「活著的設定版本 → thread」那張表的單元測試。
 *
 * 清單不手搭：同 `plugin-snapshot.test.ts`，兩份清單都是 `loadDefaultPlugins` 真的讀出來的。產品路徑（serve 開兩條 thread、
 * 改設定、讀快照檔）在 `per-thread.integration.serve-live-versions.test.ts`。
 */

import { OPTIONAL_ROWS_PATCH } from './fixtures.js';
import { threadTitlePlugin } from './settings/thread-title.js';
import { appendRaw, seedHomePatch, writeJournalText } from './plugin-journal.fixture.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { LeafTree } from './leaf-tree.js';
import { loadDefaultPlugins, mcpDigestsOnDisk } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { createLiveVersionTable, liveBindingsOf } from './plugin-live-versions.js';
import { buildPluginSnapshot } from './plugin-snapshot.js';
import type { PluginSnapshot, SnapshotSource } from './plugin-snapshot.js';
import { createThreadPluginList } from './thread-plugin-list.js';
import { declarationSignature } from './plugin-row-state.js';
import { hmacHashOf } from './session-header-metadata.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const AT = new Date('2026-10-15T00:00:00.000Z');
const KEY = Buffer.from('k'.repeat(32));

async function load(patch?: string): Promise<LoadedPluginConfig> {
  const dir = temps.tempDir('nexus-live-versions-', { mode: 0o700 });
  if (patch !== undefined) {
    seedHomePatch(dir, patch);
  }
  return loadDefaultPlugins({
    serve: true,
    env: { [HARNESS_HOME_ENV]: dir },
    patches: [OPTIONAL_ROWS_PATCH],
    warn: () => {},
  });
}

function sourceOf(loaded: LoadedPluginConfig): SnapshotSource {
  return {
    entries: loaded.entries,
    ids: loaded.ids,
    plugins: loaded.plugins,
    rows: loaded.rows,
    drops: loaded.dropped.map(({ id, stage }) => ({ id, stage })),
  };
}

const idsOf = (bindings: readonly { readonly id: string }[]): string[] =>
  bindings.map((binding) => binding.id);

describe('declarationSignature：判「同一份宣告」的那一把尺', () => {
  it('undefined 與 {} 是同一份；鍵順序不影響', () => {
    expect(declarationSignature('r', 'm', undefined)).toBe(declarationSignature('r', 'm', {}));
    expect(declarationSignature('r', 'm', { a: 1, b: 2 })).toBe(
      declarationSignature('r', 'm', { b: 2, a: 1 }),
    );
  });

  it('列 id、模組名、設定任何一格不同就是另一份', () => {
    const base = declarationSignature('r', 'm', { a: 1 });
    expect(declarationSignature('s', 'm', { a: 1 })).not.toBe(base);
    expect(declarationSignature('r', 'n', { a: 1 })).not.toBe(base);
    expect(declarationSignature('r', 'm', { a: 2 })).not.toBe(base);
  });
});

describe('liveBindingsOf：只綁實際掛上的列', () => {
  it('掛上的列都在，簽章就是 declarationSignature(id, 宣告的模組名, 宣告的設定)', async () => {
    const loaded = await load();
    const bindings = liveBindingsOf({ loaded, plugins: loaded.plugins }, []);
    const todo = bindings.find((binding) => binding.id === 'todo');
    const declared = loaded.entries[loaded.ids.indexOf('todo')];
    expect(declared).toBeDefined();
    expect(todo?.signature).toBe(declarationSignature('todo', declared!.name, declared!.config));
    // 樹上的列（echo）與相容層的列（todo）一視同仁。
    expect(idsOf(bindings)).toEqual(expect.arrayContaining(['echo', 'todo', 'goal']));
  });

  it('起動期讀的列不進表', async () => {
    const loaded = await load();
    const ids = idsOf(liveBindingsOf({ loaded, plugins: loaded.plugins }, []));
    for (const startupRead of [
      'thread-title',
      'live-model',
      'browser-session',
      'spill-policy',
      'thread-capacity',
      'downlink',
    ]) {
      expect(ids, startupRead).not.toContain(startupRead);
    }
  });

  it('停用的列不綁', async () => {
    const loaded = await load('- id: todo\n  disabled: true\n');
    const ids = idsOf(liveBindingsOf({ loaded, plugins: loaded.plugins }, []));
    expect(ids).not.toContain('todo');
    expect(ids).toContain('goal');
  });

  it('這條 thread 組裝時掉的列不綁（用掉的來源那一列，沒有就用條目自己那一列）', async () => {
    const loaded = await load();
    const entry = loaded.plugins.find((candidate) => loaded.rows.get(candidate)?.id === 'todo')!;
    const byEntry = idsOf(liveBindingsOf({ loaded, plugins: loaded.plugins }, [{ entry }]));
    expect(byEntry).not.toContain('todo');
    const goal = loaded.plugins.find((candidate) => loaded.rows.get(candidate)?.id === 'goal')!;
    const byOrigin = idsOf(
      liveBindingsOf({ loaded, plugins: loaded.plugins }, [
        { entry: goal, drop: { origin: { id: 'todo' } } },
      ]),
    );
    // 掉的來源是 todo：todo 不綁，goal 照綁。
    expect(byOrigin).not.toContain('todo');
    expect(byOrigin).toContain('goal');
  });

  it('交給組裝的清單上沒有那一顆（模組那一步就掉了）：不綁', async () => {
    const loaded = await load();
    const without = loaded.plugins.filter((entry) => loaded.rows.get(entry)?.id !== 'todo');
    const ids = idsOf(liveBindingsOf({ loaded, plugins: without }, []));
    expect(ids).not.toContain('todo');
  });

  it('同一份宣告、設定改回原值：簽章相同；改成別的值：簽章不同', async () => {
    const original = await load();
    const changed = await load('- id: todo\n  config:\n    allowParallelInProgress: false\n');
    const again = await load('- id: todo\n  config:\n    allowParallelInProgress: true\n');
    const sig = async (loaded: LoadedPluginConfig) =>
      liveBindingsOf({ loaded, plugins: loaded.plugins }, []).find((b) => b.id === 'todo')
        ?.signature;
    expect(await sig(changed)).not.toBe(await sig(original));
    // 出貨值就是 `allowParallelInProgress: true`：明寫一遍宣告字串變了，（模組名＋設定）的簽章沒變。
    expect(await sig(again)).toBe(await sig(original));
  });
});

describe('createLiveVersionTable', () => {
  const binding = (id: string, signature: string) => ({ id, signature });

  it('同一列同一版的 thread 歸在一起，不同版分開，順序是第一次出現的順序', () => {
    const table = createLiveVersionTable();
    table.bind('t1', [binding('todo', 'v1')]);
    table.bind('t2', [binding('todo', 'v1')]);
    table.bind('t3', [binding('todo', 'v2')]);
    const versions = table.rows().get('todo');
    expect([...(versions?.keys() ?? [])]).toEqual(['v1', 'v2']);
    expect([...(versions?.get('v1') ?? [])]).toEqual(['t1', 't2']);
    expect([...(versions?.get('v2') ?? [])]).toEqual(['t3']);
  });

  it('放掉只拿掉自己：最後一個放掉，那一版與那一列都不再出現', () => {
    const table = createLiveVersionTable();
    const release1 = table.bind('t1', [binding('todo', 'v1')]);
    const release2 = table.bind('t2', [binding('todo', 'v1'), binding('goal', 'g1')]);
    release1();
    expect([...(table.rows().get('todo')?.get('v1') ?? [])]).toEqual(['t2']);
    release2();
    expect(table.rows().size).toBe(0);
  });

  it('放掉兩次是空操作；同一個 thread id 再綁一次，先放掉上一次的', () => {
    const table = createLiveVersionTable();
    const first = table.bind('t1', [binding('todo', 'v1')]);
    const second = table.bind('t1', [binding('todo', 'v2')]);
    // 第一次的放掉已經被第二次的綁定換掉：什麼也不放。
    first();
    expect([...(table.rows().get('todo')?.keys() ?? [])]).toEqual(['v2']);
    second();
    second();
    expect(table.rows().size).toBe(0);
  });

  it('rows() 回的是一份拷貝：之後的綁定不改已經拿到的', () => {
    const table = createLiveVersionTable();
    table.bind('t1', [binding('todo', 'v1')]);
    const before = table.rows();
    table.bind('t2', [binding('todo', 'v1')]);
    expect([...(before.get('todo')?.get('v1') ?? [])]).toEqual(['t1']);
  });
});

describe('buildPluginSnapshot 的 live', () => {
  const sign = (signature: string): string => hmacHashOf(signature, KEY);

  it('每一版一項：version 是帶鍵雜湊、current 以 saved 那份清單為準、threads 排序', async () => {
    const [running, saved] = [
      await load(),
      await load('- id: todo\n  config:\n    allowParallelInProgress: false\n'),
    ];
    const oldSignature = liveBindingsOf({ loaded: running, plugins: running.plugins }, []).find(
      (b) => b.id === 'todo',
    )!.signature;
    const newSignature = liveBindingsOf({ loaded: saved, plugins: saved.plugins }, []).find(
      (b) => b.id === 'todo',
    )!.signature;
    const table = createLiveVersionTable();
    table.bind('b', [{ id: 'todo', signature: oldSignature }]);
    table.bind('a', [{ id: 'todo', signature: oldSignature }]);
    table.bind('c', [{ id: 'todo', signature: newSignature }]);
    const snapshot = buildPluginSnapshot({
      running: sourceOf(running),
      saved: sourceOf(saved),
      generatedAt: AT,
      live: { rows: table.rows(), sign },
    });
    const row = snapshot.rows.find((candidate) => candidate.id === 'todo');
    expect(row?.live).toEqual([
      { version: sign(oldSignature), current: false, threads: ['a', 'b'] },
      { version: sign(newSignature), current: true, threads: ['c'] },
    ]);
    expect(row?.live?.[0]?.version).toMatch(/^hmac-sha256:[0-9a-f]{16}$/u);
  });

  it('沒有 thread 綁著的列整格省略；沒給 live 就一列都沒有（開機後的樣子與以前逐位元組相同）', async () => {
    const loaded = await load();
    const without = buildPluginSnapshot({
      running: sourceOf(loaded),
      saved: sourceOf(loaded),
      generatedAt: AT,
    });
    const emptyTable = buildPluginSnapshot({
      running: sourceOf(loaded),
      saved: sourceOf(loaded),
      generatedAt: AT,
      live: { rows: createLiveVersionTable().rows(), sign },
    });
    expect(JSON.stringify(emptyTable)).toBe(JSON.stringify(without));
    expect(without.rows.some((row) => 'live' in row)).toBe(false);

    const table = createLiveVersionTable();
    table.bind('t1', [{ id: 'todo', signature: 'x' }]);
    const one = buildPluginSnapshot({
      running: sourceOf(loaded),
      saved: sourceOf(loaded),
      generatedAt: AT,
      live: { rows: table.rows(), sign },
    });
    expect(one.rows.filter((row) => 'live' in row).map((row) => row.id)).toEqual(['todo']);
  });

  it('設定明文不進檔：快照序列化之後找不到簽章裡的秘密', async () => {
    const secret = 'secret-token-1442';
    const loaded = await load(`- id: todo\n  config:\n    allowParallelInProgress: '${secret}'\n`);
    const signature = declarationSignature('todo', 'x', { allowParallelInProgress: secret });
    expect(signature).toContain(secret);
    const table = createLiveVersionTable();
    table.bind('t1', [{ id: 'todo', signature }]);
    const snapshot = buildPluginSnapshot({
      running: sourceOf(loaded),
      saved: sourceOf(loaded),
      generatedAt: AT,
      live: { rows: table.rows(), sign },
    });
    expect(JSON.stringify(snapshot)).not.toContain(secret);
  });
});

describe('current：下一條新 thread 會拿到的就是這一版（#1442 PM 審查）', () => {
  const sign = (signature: string): string => hmacHashOf(signature, KEY);

  async function liveOf(
    savedPatch: string | undefined,
    id: string,
    signature: string,
  ): Promise<PluginSnapshot['rows'][number]['live']> {
    const [running, saved] = [await load(), await load(savedPatch)];
    const table = createLiveVersionTable();
    table.bind('t1', [{ id, signature }]);
    const snapshot = buildPluginSnapshot({
      running: sourceOf(running),
      saved: sourceOf(saved),
      generatedAt: AT,
      live: { rows: table.rows(), sign },
    });
    return snapshot.rows.find((row) => row.id === id)?.live;
  }

  async function currentSignatureOf(id: string): Promise<string> {
    const loaded = await load();
    return liveBindingsOf({ loaded, plugins: loaded.plugins }, []).find((b) => b.id === id)!
      .signature;
  }

  it('掛著的列：現在這一版是 current', async () => {
    const signature = await currentSignatureOf('todo');
    expect(await liveOf(undefined, 'todo', signature)).toMatchObject([{ current: true }]);
  });

  it('已儲存那份把這一列停用：它所有的版本都不是 current', async () => {
    const signature = await currentSignatureOf('todo');
    const live = await liveOf('- id: todo\n  disabled: true\n', 'todo', signature);
    expect(live).toMatchObject([{ current: false, threads: ['t1'] }]);
  });

  it('已儲存那份這一列掉了（設定驗不過、不會重試）：所有版本都不是 current', async () => {
    const signature = await currentSignatureOf('todo');
    const live = await liveOf(
      "- id: todo\n  config:\n    allowParallelInProgress: '不是布林'\n",
      'todo',
      signature,
    );
    expect(live).toMatchObject([{ current: false }]);
  });
});

describe('ThreadPluginReader.bindThread', () => {
  function reader(
    env: NodeJS.ProcessEnv,
    published: PluginSnapshot[],
    logged: string[] = [],
    options: {
      readonly withoutLiveVersions?: boolean;
      readonly patches?: readonly string[];
      readonly startupRead?: Parameters<typeof createThreadPluginList>[0]['startupRead'];
    } = {},
  ) {
    const patches = [OPTIONAL_ROWS_PATCH, ...(options.patches ?? [])];
    return loadDefaultPlugins({ serve: true, env, patches, warn: () => {} }).then((startup) =>
      createThreadPluginList({
        load: (warn) => loadDefaultPlugins({ serve: true, env, patches, warn }),
        startup,
        trialDropped: [],
        audit: { live: false },
        startupRead: options.startupRead ?? [],
        log: (line) => logged.push(line),
        now: () => AT,
        publishSnapshot: (snapshot) => {
          published.push(snapshot);
        },
        ...(options.withoutLiveVersions !== true && {
          liveVersions: { sign: (signature: string) => hmacHashOf(signature, KEY) },
        }),
      }),
    );
  }

  function home(): { env: NodeJS.ProcessEnv; patch(body: string): void } {
    const dir = temps.tempDir('nexus-live-bind-', { mode: 0o700 });
    return {
      env: { [HARNESS_HOME_ENV]: dir },
      patch(body) {
        if (body === '') writeJournalText(dir, '');
        else seedHomePatch(dir, body);
      },
    };
  }

  it('重寫快照用最近一次讀到的清單當「已儲存」，不是這條 thread 自己讀到的（latestRead）', async () => {
    const h = home();
    const published: PluginSnapshot[] = [];
    const list = await reader(h.env, published);
    const first = await list.read();
    // 慢的那一條還拿著舊清單，這時另一條已經讀到改過設定的新清單。
    h.patch('- id: todo\n  config:\n    allowParallelInProgress: false\n');
    await list.read();
    await list.bindThread('slow', first, []);
    const live = published.at(-1)?.rows.find((row) => row.id === 'todo')?.live;
    // 慢的那條綁的是舊版（出貨值）；`current` 以最近一次讀到的新清單為準，所以舊版不是 current。
    // 把 bindThread 裡的 `latestRead ?? list` 改成 `list`，這裡會變成 `current: true`。
    expect(live).toMatchObject([{ current: false, threads: ['slow'] }]);
  });

  it('停用之後開出下一條 thread：舊的那一項 current 變 false，列得出還握著它的 thread', async () => {
    const h = home();
    const published: PluginSnapshot[] = [];
    const list = await reader(h.env, published);
    const first = await list.read();
    await list.bindThread('t1', first, []);
    expect(published.at(-1)?.rows.find((row) => row.id === 'todo')?.live).toMatchObject([
      { current: true, threads: ['t1'] },
    ]);
    h.patch('- id: todo\n  disabled: true\n');
    const second = await list.read();
    await list.bindThread('t2', second, []);
    const live = published.at(-1)?.rows.find((row) => row.id === 'todo')?.live;
    expect(live).toMatchObject([{ current: false, threads: ['t1'] }]);
    // docs/operations/plugins.md 的那行 jq：`select(.current | not) | .threads[]`。
    expect(live?.filter((entry) => !entry.current).flatMap((entry) => entry.threads)).toEqual([
      't1',
    ]);
  });
  it('bindElsewhere（per-thread 的前台，自己從不 read）：「已儲存」是綁的這一刻磁碟上的那一份，放掉時也是', async () => {
    const h = home();
    const published: PluginSnapshot[] = [];
    const list = await reader(h.env, published);
    const startup = await loadDefaultPlugins({
      serve: true,
      env: h.env,
      patches: [OPTIONAL_ROWS_PATCH],
      warn: () => {},
    });
    const bindings = liveBindingsOf({ loaded: startup, plugins: startup.plugins }, []);
    // 前台起來之後，寫入口停用了一列；對話行程讀到新的清單組了 thread，前台綁它。
    h.patch('- id: todo\n  disabled: true\n');
    const release = await list.bindElsewhere('t1', bindings);
    expect(published.at(-1)?.rows.find((row) => row.id === 'todo')).toMatchObject({
      saved: { state: 'disabled' },
      sync: 'next-thread',
    });
    h.patch('');
    await release();
    expect(published.at(-1)?.rows.find((row) => row.id === 'todo')).toMatchObject({
      saved: { state: 'mounted' },
      sync: 'same',
    });
  });

  it('bindElsewhere：讀清單的警告由前台講，綁上、放掉幾次都只講一次（對話行程不講）', async () => {
    const h = home();
    const logged: string[] = [];
    const list = await reader(h.env, [], logged);
    const startup = await loadDefaultPlugins({
      serve: true,
      env: h.env,
      patches: [OPTIONAL_ROWS_PATCH],
      warn: () => {},
    });
    const bindings = liveBindingsOf({ loaded: startup, plugins: startup.plugins }, []);
    h.patch('- id: no-such-row\n  disabled: true\n');
    const first = await list.bindElsewhere('t1', bindings);
    const second = await list.bindElsewhere('t2', bindings);
    await first();
    await second();
    expect(logged.filter((line) => line.includes('no-such-row'))).toEqual([
      '[清單] patch：找不到 id 為 "no-such-row" 的條目，這一條跳過。',
    ]);
  });

  it('bindElsewhere：落盤關掉也照樣讀磁碟，待重啟、掉列、未稽核覆蓋層各講一次，快照照寫、沒有 live（#2529）', async () => {
    const h = home();
    const overlay = join(temps.tempDir('nexus-live-overlay-', { mode: 0o700 }), 'later.patch.yml');
    writeFileSync(overlay, '[]\n');
    const published: PluginSnapshot[] = [];
    const logged: string[] = [];
    const list = await reader(h.env, published, logged, {
      withoutLiveVersions: true,
      patches: [overlay],
      startupRead: [threadTitlePlugin],
    });
    const startup = await loadDefaultPlugins({
      serve: true,
      env: h.env,
      patches: [OPTIONAL_ROWS_PATCH],
      warn: () => {},
    });
    const bindings = liveBindingsOf({ loaded: startup, plugins: startup.plugins }, []);
    const before = logged.length;
    writeFileSync(
      overlay,
      "- id: thread-title\n  config:\n    maxWords: 3\n    maxBytes: 40\n- id: todo\n  config:\n    allowParallelInProgress: '不是布林'\n",
    );
    const first = await list.bindElsewhere('t1', bindings);
    const second = await list.bindElsewhere('t2', bindings);
    await first();
    await second();
    const added = logged.slice(before);
    expect(
      added.filter((line) => line.includes('「thread-title」改了，已儲存，待重啟')),
    ).toHaveLength(1);
    expect(added.filter((line) => line.startsWith('[清單] 這一列沒掛上'))).toHaveLength(1);
    expect(added.filter((line) => line.startsWith('[清單] 有未稽核的覆蓋層'))).toHaveLength(1);
    expect(published).toHaveLength(4);
    expect(published.at(-1)?.rows.every((row) => !('live' in row))).toBe(true);
  });
});

describe('組合模式的 MCP 列：前台讀到真的網址，對話行程讀到占位值（#4674）', () => {
  const sign = (signature: string): string => hmacHashOf(signature, KEY);
  const NAME = '@nexus/plugin-mcp';
  const A = 'https://a.test/mcp?token=SECRET-A';
  const B = 'https://b.test/mcp?token=SECRET-B';
  const config = (url: string, serverName = 'notes'): Record<string, unknown> => ({
    serverName,
    connection: { transport: 'http', url },
  });
  const seed = (value: Record<string, unknown>): string =>
    `- insert:\n    - id: mcp\n      name: '${NAME}'\n      config: ${JSON.stringify(value)}\n`;
  type Live = PluginSnapshot['rows'][number]['live'];

  /** `mount` 是 MCP 列寫在哪一層；`put` 改它的設定。 */
  async function composition(mount: 'journal' | '--patch', first = config(A)) {
    const dir = temps.tempDir('nexus-live-mcp-', { mode: 0o700 });
    const overlay = join(dir, 'mcp.patch.yml');
    const writeOverlay = (text: string) => writeFileSync(overlay, text, { mode: 0o600 });
    writeOverlay(mount === '--patch' ? seed(first) : '[]\n');
    if (mount === 'journal') seedHomePatch(dir, seed(first));
    const put = async (after: Record<string, unknown>): Promise<void> => {
      if (mount === '--patch') writeOverlay(seed(after));
      else await appendRaw(dir, { op: 'config-set', id: 'mcp', name: NAME, before: null, after });
    };
    const sources = {
      serve: true,
      env: { [HARNESS_HOME_ENV]: dir },
      patches: [OPTIONAL_ROWS_PATCH, overlay],
      warn: () => {},
    };
    const published: PluginSnapshot[] = [];
    /** 起一個行程的讀取器；每次叫都是新起的。 */
    const start = async (tree?: LeafTree, beforeLoad?: () => Promise<void>, on = true) => {
      const load = () => loadDefaultPlugins(sources, tree === undefined ? {} : { tree });
      return createThreadPluginList({
        load: async () => {
          await beforeLoad?.();
          return load();
        },
        startup: await load(),
        trialDropped: [],
        audit: { live: false },
        startupRead: [],
        log: () => {},
        now: () => AT,
        composition: on,
        mcpDigestsOnDisk: () => mcpDigestsOnDisk(sources),
        publishSnapshot: (snapshot) => {
          published.push(snapshot);
        },
        liveVersions: { sign },
      });
    };
    const leafTree = (): LeafTree => {
      const tree = new LeafTree();
      tree.bindKernelSink({
        commit: async (rows) =>
          new Map(rows.map((row) => [row.manifest.name, { kind: 'active' as const }])),
      });
      return tree;
    };
    /** 這一刻讀到的清單。不走 `read()`：假的內核掛不上必掛的列，會被當成起不來。 */
    const listNow = async (tree?: LeafTree) => {
      const loaded = await loadDefaultPlugins(sources, tree === undefined ? {} : { tree });
      return { loaded, plugins: loaded.plugins, optionalEntries: new Set<never>() };
    };
    /** 一個對話行程這一刻組裝一條 thread；回前台問它的那一支。 */
    const leaf = async (threadId: string) => {
      const tree = leafTree();
      const reader = await start(tree);
      await reader.bindThread(threadId, await listNow(tree), []);
      return () => Promise.resolve(reader.liveBindings(threadId));
    };
    const live = (): Live => published.at(-1)?.rows.find((row) => row.id === 'mcp')?.live;
    const breakOverlay = () => writeOverlay('{ 壞掉');
    return { start, leafTree, listNow, leaf, put, live, published, writeOverlay, breakOverlay };
  }
  type World = Awaited<ReturnType<typeof composition>>;
  type Front = Awaited<ReturnType<World['start']>>;

  async function open(world: World, front: Front, threadId: string) {
    const ask = await world.leaf(threadId);
    return front.bindElsewhere(threadId, (await ask()) ?? [], ask);
  }
  const currentOf = (live: Live): Record<string, boolean> =>
    Object.fromEntries(
      (live ?? []).flatMap(({ threads, current }) => threads.map((id) => [id, current])),
    );

  describe.each(['journal', '--patch'] as const)('寫在 %s', (mount) => {
    it.each([
      ['只改網址', config(B)],
      ['改別的欄位', config(A, 'other')],
    ])('%s：沒改過是 current；改了舊的不是、新的是；改回來又是同一版', async (_, after) => {
      const world = await composition(mount);
      const front = await world.start();
      await open(world, front, 'old');
      expect(world.live()).toMatchObject([{ current: true, threads: ['old'] }]);
      const original = world.live()?.[0]?.version;
      await world.put(after);
      await open(world, front, 'new');
      expect(world.live()).toMatchObject([
        { current: false, threads: ['old'], version: original },
        { current: true, threads: ['new'] },
      ]);
      // 換一個鍵順序寫回去，仍是同一份。
      const { connection, serverName } = config(A);
      await world.put({ connection, serverName });
      await open(world, front, 'back');
      expect(world.live()).toMatchObject([
        { current: true, threads: ['back', 'old'], version: original },
        { current: false, threads: ['new'] },
      ]);
    });

    it('改了之後前台才重起：舊 thread 不是 current；設定改回來又認得', async () => {
      const world = await composition(mount);
      const ask = await world.leaf('old');
      await world.put(config(B));
      const front = await world.start();
      await front.bindElsewhere('old', (await ask()) ?? [], ask);
      await open(world, front, 'new');
      expect(currentOf(world.live())).toEqual({ old: false, new: true });
      await world.put(config(A));
      await open(world, front, 'back');
      expect(currentOf(world.live())).toEqual({ old: true, new: false, back: true });
      expect(world.live()).toHaveLength(2);
    });

    it('沒改過而前台重起：舊 thread 仍是 current', async () => {
      const world = await composition(mount);
      const ask = await world.leaf('old');
      const front = await world.start();
      await front.bindElsewhere('old', (await ask()) ?? [], ask);
      expect(currentOf(world.live())).toEqual({ old: true });
    });
  });

  it('兩列互換設定、前台重起：舊 thread 兩列都不是 current', async () => {
    const world = await composition('--patch');
    const two = (first: string, second: string): string =>
      seed(config(first)).replace('id: mcp', 'id: m1') +
      seed(config(second)).replace('id: mcp', 'id: m2');
    world.writeOverlay(two(A, B));
    const ask = await world.leaf('old');
    world.writeOverlay(two(B, A));
    const front = await world.start();
    await front.bindElsewhere('old', (await ask()) ?? [], ask);
    for (const id of ['m1', 'm2']) {
      expect(world.published.at(-1)?.rows.find((row) => row.id === id)?.live).toMatchObject([
        { current: false, threads: ['old'] },
      ]);
    }
  });

  it('前台問完、還沒讀磁碟時設定改了：不把舊 thread 認成新的那一份', async () => {
    const world = await composition('--patch');
    const ask = await world.leaf('old');
    let changed = false;
    const front = await world.start(undefined, async () => {
      if (!changed) await world.put(config(B));
      changed = true;
    });
    await front.bindElsewhere('old', (await ask()) ?? [], ask);
    expect(currentOf(world.live())).toEqual({ old: false });
  });

  it('認不出來的 thread 放掉之後不再問，也不會又冒出來', async () => {
    const world = await composition('--patch');
    const ask = await world.leaf('old');
    await world.put(config(B));
    const front = await world.start();
    let asked = 0;
    let onAsk = (): void => {};
    const release = await front.bindElsewhere('old', (await ask()) ?? [], () => {
      asked += 1;
      onAsk();
      return ask();
    });
    // 正在問的時候放掉。
    let released: Promise<void> | undefined;
    onAsk = () => void (released ??= release());
    await open(world, front, 'new');
    await released;
    expect(currentOf(world.live())).toEqual({ new: true });
    const before = asked;
    await open(world, front, 'later');
    expect(asked).toBe(before);
    expect(currentOf(world.live())).toEqual({ new: true, later: true });
  });

  it('問不到、或磁碟讀不起來：不是 current，也不拋', async () => {
    const world = await composition('--patch');
    const ask = await world.leaf('old');
    const front = await world.start();
    await front.bindElsewhere('old', (await ask()) ?? [], () => Promise.resolve(undefined));
    expect(currentOf(world.live())).toEqual({ old: false });
    world.breakOverlay();
    const answer = await ask();
    expect(answer?.find(({ id }) => id === 'mcp')?.onDisk).toBe(false);
    await front.bindElsewhere('old', answer ?? [], ask);
    expect(currentOf(world.live())).toEqual({ old: false });
  });

  it('同一個行程自己組裝（macOS）：一樣判得出來', async () => {
    const world = await composition('--patch');
    const tree = world.leafTree();
    const serve = await world.start(tree);
    await serve.bindThread('old', await world.listNow(tree), []);
    expect(currentOf(world.live())).toEqual({ old: true });
    await world.put(config(B));
    const release = await serve.bindThread('new', await world.listNow(tree), []);
    expect(currentOf(world.live())).toEqual({ old: false, new: true });
    release();
    expect(serve.liveBindings('new')).toBeUndefined();
  });

  it('對話行程的回答與快照都沒有網址，也沒有它的摘要', async () => {
    const world = await composition('--patch');
    const front = await world.start();
    const ask = await world.leaf('t1');
    const answer = await ask();
    await front.bindElsewhere('t1', answer ?? [], ask);
    expect(answer?.find(({ id }) => id === 'mcp')).toEqual({
      id: 'mcp',
      signature: declarationSignature('mcp', NAME, config('https://url-held-by-the-host.invalid/')),
      onDisk: true,
    });
    const other = await composition('--patch', config(B));
    const otherAnswer = await (await other.leaf('t1'))();
    // 網址不同，回答完全相同：裡面沒有任何隨網址變的東西。
    expect(otherAnswer).toEqual(answer);
    // 同一份設定換一個前台代號就不同：`version` 不是從設定算得出來的。
    const again = await world.start();
    const first = world.live()?.[0]?.version;
    await again.bindElsewhere('t1', answer ?? [], ask);
    expect(world.live()?.[0]?.version).not.toBe(first);
    const written = JSON.stringify([answer, world.published]);
    for (const piece of ['a.test', 'SECRET', 'digest']) expect(written).not.toContain(piece);
  });

  it('不在組合模式：MCP 列的簽章就是宣告本身，照樣判得出 current', async () => {
    const world = await composition('--patch');
    const reader = await world.start(undefined, undefined, false);
    await reader.bindThread('t1', await world.listNow(), []);
    expect(currentOf(world.live())).toEqual({ t1: true });
    expect(reader.liveBindings('t1')?.find(({ id }) => id === 'mcp')).toEqual({
      id: 'mcp',
      signature: declarationSignature('mcp', NAME, config(A)),
    });
  });
});
