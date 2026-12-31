/**
 * 「活著的設定版本 → thread」那張表的單元測試。
 *
 * 清單不手搭：同 `plugin-snapshot.test.ts`，兩份清單都是 `loadDefaultPlugins` 真的讀出來的。產品路徑（serve 開兩條 thread、
 * 改設定、讀快照檔）在 `serve-live-versions.test.ts`。
 */

import { OPTIONAL_ROWS_PATCH } from './fixtures.js';
import { threadTitlePlugin } from './settings/thread-title.js';
import { appendRaw, seedHomePatch, writeJournalText } from './plugin-journal.fixture.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { LeafTree } from './leaf-tree.js';
import { configSeqOf } from './plugin-journal.js';
import type { JournalBody, JournalRecord } from './plugin-journal.js';
import { loadDefaultPlugins } from './plugin-config.js';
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
  const A = 'https://a.test/mcp?token=SECRET-A';
  const B = 'https://b.test/mcp?token=SECRET-B';
  const config = (url: string, serverName = 'notes'): Record<string, unknown> => ({
    serverName,
    connection: { transport: 'http', url },
  });
  const seed = (url: string): string =>
    [
      '- insert:',
      '    - id: mcp',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify(config(url))}`,
      '',
    ].join('\n');

  async function composition(url: string) {
    const dir = temps.tempDir('nexus-live-mcp-', { mode: 0o700 });
    seedHomePatch(dir, seed(url));
    const sources = {
      serve: true,
      env: { [HARNESS_HOME_ENV]: dir },
      patches: [OPTIONAL_ROWS_PATCH],
      warn: () => {},
    };
    const published: PluginSnapshot[] = [];
    /** 前台：每次叫都是一個新起的前台。 */
    const front = async () =>
      createThreadPluginList({
        load: () => loadDefaultPlugins(sources),
        startup: await loadDefaultPlugins(sources),
        trialDropped: [],
        audit: { live: false },
        startupRead: [],
        log: () => {},
        now: () => AT,
        composition: true,
        publishSnapshot: (snapshot) => {
          published.push(snapshot);
        },
        liveVersions: { sign },
      });
    /** 對話行程這一刻組裝一條 thread，回報給前台的那幾列。 */
    const leaf = async () => {
      const tree = new LeafTree();
      tree.bindKernelSink({
        commit: async (rows) =>
          new Map(rows.map((row) => [row.manifest.name, { kind: 'active' as const }])),
      });
      const loaded = await loadDefaultPlugins(sources, { tree });
      return liveBindingsOf({ loaded, plugins: loaded.plugins }, []);
    };
    const set = (after: Record<string, unknown>) =>
      appendRaw(dir, {
        op: 'config-set',
        id: 'mcp',
        name: '@nexus/plugin-mcp',
        before: null,
        after,
      });
    const reset = () =>
      appendRaw(dir, {
        op: 'config-reset',
        id: 'mcp',
        name: '@nexus/plugin-mcp',
        before: null,
        after: null,
      });
    const live = () => published.at(-1)?.rows.find((row) => row.id === 'mcp')?.live;
    const breakJournal = () => writeJournalText(dir, '不是 JSON\n');
    return { front, leaf, set, reset, live, published, sources, breakJournal };
  }

  it('沒改過：那一版是 current', async () => {
    const { front, leaf, live } = await composition(A);
    await (await front()).bindElsewhere('t1', await leaf());
    expect(live()).toMatchObject([{ current: true, threads: ['t1'] }]);
  });

  it.each([
    ['只改網址', config(B)],
    ['改別的欄位', config(A, 'other')],
  ])('%s：舊 thread 那一版不是 current，新 thread 那一版是；改回來又是同一版', async (_, after) => {
    const { front, leaf, set, reset, live } = await composition(A);
    const list = await front();
    await list.bindElsewhere('old', await leaf());
    await set(after);
    await list.bindElsewhere('new', await leaf());
    expect(live()).toMatchObject([
      { current: false, threads: ['old'] },
      { current: true, threads: ['new'] },
    ]);
    await reset();
    await list.bindElsewhere('back', await leaf());
    expect(live()).toMatchObject([
      { current: true, threads: ['back', 'old'] },
      { current: false, threads: ['new'] },
    ]);
  });

  it('改了網址之後前台才重起、才綁上舊 thread：照樣不是 current', async () => {
    const { front, leaf, set, live } = await composition(A);
    const old = await leaf();
    await set(config(B));
    await (await front()).bindElsewhere('old', old);
    expect(live()).toMatchObject([{ current: false, threads: ['old'] }]);
  });

  it('綁的時候清單讀不起來：照前台啟動那一份判', async () => {
    const { front, leaf, set, live, breakJournal } = await composition(A);
    await set(config(B));
    const bindings = await leaf();
    const list = await front();
    breakJournal();
    await list.bindElsewhere('t1', bindings);
    expect(live()).toMatchObject([{ current: true, threads: ['t1'] }]);
  });

  it('不在組合模式的 MCP 列、組合模式裡別的列：簽章就是宣告本身，不帶序號', async () => {
    const { leaf, set, sources } = await composition(A);
    await set(config(B));
    const loaded = await loadDefaultPlugins(sources);
    const plain = liveBindingsOf({ loaded, plugins: loaded.plugins }, []);
    const signatureOf = (bindings: typeof plain, id: string) =>
      bindings.find((binding) => binding.id === id)?.signature;
    expect(signatureOf(plain, 'mcp')).toBe(
      declarationSignature('mcp', '@nexus/plugin-mcp', config(B)),
    );
    const todo = loaded.entries[loaded.ids.indexOf('todo')]!;
    expect(signatureOf(await leaf(), 'todo')).toBe(
      declarationSignature('todo', todo.name, todo.config),
    );
  });

  it('送出行程的簽章與寫進檔的快照不隨網址變：沒有網址，也沒有它的摘要', async () => {
    const seen = await Promise.all(
      [A, B].map(async (url) => {
        const { front, leaf, live, published } = await composition(url);
        const bindings = await leaf();
        await (await front()).bindElsewhere('t1', bindings);
        const written = JSON.stringify([bindings, published]);
        for (const piece of ['a.test', 'b.test', 'SECRET']) expect(written).not.toContain(piece);
        return { mcp: bindings.find(({ id }) => id === 'mcp'), live: live() };
      }),
    );
    expect(seen[0]?.live).toHaveLength(1);
    expect(seen[0]).toEqual(seen[1]);
  });
});

describe('configSeqOf', () => {
  const NAME = '@nexus/plugin-mcp';
  const record = (seq: number, body: JournalBody): JournalRecord =>
    ({
      v: 1,
      seq,
      at: '2026-10-13T00:00:00.000Z',
      actor: { kind: 'host-account', effective: 'test', invoker: null, invokerSource: null },
      ...body,
    }) as JournalRecord;
  const set = (after: Record<string, unknown>, id = 'mcp', name = NAME): JournalBody => ({
    op: 'config-set',
    id,
    name,
    before: null,
    after,
  });
  const reset = (id = 'mcp'): JournalBody => ({
    op: 'config-reset',
    id,
    name: NAME,
    before: null,
    after: null,
  });
  const patch = (value: Record<string, unknown>): JournalBody => ({ op: 'patch', patch: value });

  it.each<[string, JournalBody[], number]>([
    ['沒有紀錄', [], 0],
    ['改過', [set({ a: 1 })], 1],
    ['改兩次', [set({ a: 1 }), set({ a: 2 })], 2],
    ['改了又改回來是最早那一筆', [set({ a: 1 }), set({ a: 2 }), set({ a: 1 })], 1],
    ['別的列', [set({ a: 1 }, 'todo')], 0],
    ['模組名對不上', [set({ a: 1 }, 'mcp', 'other')], 0],
    ['恢復', [set({ a: 1 }), reset()], 0],
    ['別的列恢復', [set({ a: 1 }), reset('todo')], 1],
    ['停用不算', [{ op: 'disable', id: 'mcp', name: NAME, before: false, after: true }], 0],
    ['遷移來的覆蓋項', [patch({ id: 'mcp', config: { a: 1 } })], 1],
    ['遷移來的覆蓋項再恢復', [patch({ id: 'mcp', config: { a: 1 } }), reset()], 0],
    ['遷移來的、別的列', [patch({ id: 'todo', config: { a: 1 } })], 0],
    ['遷移來的、模組名對不上', [patch({ id: 'mcp', name: 'other', config: { a: 1 } })], 0],
    ['遷移來的、沒帶設定', [patch({ id: 'mcp', disabled: true })], 0],
    ['改過之後接一筆沒帶設定的覆蓋項', [set({ a: 1 }), patch({ id: 'mcp', disabled: true })], 1],
    ['遷移來的 insert', [patch({ insert: [{ id: 'mcp', name: NAME, config: { a: 1 } }] })], 0],
  ])('%s', (_, bodies, expected) => {
    const records = bodies.map((body, index) => record(index + 1, body));
    expect(configSeqOf(records, 'mcp', NAME)).toBe(expected);
  });
});
