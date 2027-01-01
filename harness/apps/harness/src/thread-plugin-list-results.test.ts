/**
 * 前台照對話行程回報的組裝結果改對照快照（`thread-plugin-list.ts` 的 `noteResults`）：先後、版本與哪些列算數。
 * 真的 `per-thread` 在 `per-thread.integration.plugin-recovers.test.ts`。
 *
 * 量具：前台與每個對話行程各是一支 `createThreadPluginList`，讀同一個家目錄，共用一個每問一次就往前走的鐘。樹照真的規矩演：
 * 同一個行程裡宣告沒變的列不重掛，所以 `apply` 的結果停在第一次讀到它的時候；組 thread 那一步每次都重跑。
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PluginEntry } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import type { AssemblyResults } from './assembly-results.js';
import { withMcpUrlsHeldByHost } from './composition-mcp-bridge.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins, mcpDeclarationDigest, mcpDigestsOnDisk } from './plugin-config.js';
import type { LoadedPluginConfig, StartupDrop } from './plugin-config.js';
import { appendRaw, seedHomePatch, writeJournalText } from './plugin-journal.fixture.js';
import { declarationSignature } from './plugin-row-state.js';
import type { PluginSnapshot } from './plugin-snapshot.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { createThreadPluginList } from './thread-plugin-list.js';
import type { ThreadPluginReader } from './thread-plugin-list.js';

const { tempDir } = useTempDirs();

/** 當成攔工具的列。 */
const INTERCEPTING = ['todo', 'skills', 'mcp'];
const MCP = '@nexus/plugin-mcp';

interface Process {
  readonly reader: ThreadPluginReader;
  /** 最近一次組裝交出來的。 */
  readonly sent: readonly AssemblyResults[];
  /** 組裝一條 thread；回這一次交出來的結果（還沒送到前台）。 */
  assemble(): Promise<AssemblyResults[]>;
}

function world(composition = false) {
  const dir = tempDir('nexus-results-', { mode: 0o700 });
  const overlay = join(dir, 'overlay.yml');
  const patch = (text: string) => writeFileSync(overlay, text, { mode: 0o600 });
  patch('[]\n');
  const sources = {
    serve: true,
    env: { [HARNESS_HOME_ENV]: dir },
    patches: [overlay],
    warn: () => {},
  };
  /** 現在外面壞著的：`tree` 是 `apply` 會拋，`thread` 是組 thread 時會掉，`off` 是插件自己停用。 */
  const broken = {
    tree: new Map<string, StartupDrop['stage']>(),
    thread: new Map<string, StartupDrop['stage']>(),
    off: new Set<string>(),
    /** 掉了而對話照開的：模組載不進來、設定驗不過。 */
    soft: new Map<string, StartupDrop['stage']>(),
  };
  let time = 0;
  let loads = 0;
  /** 下一次讀清單讀到一半時叫一次。 */
  let midLoad: (() => unknown) | undefined;
  const clock = () => (time += 1);

  /** `pending`：還沒推進內核，每一列都當起來了。 */
  function tree(kernel: boolean, pending = false) {
    const settled = new Map<string, StartupDrop['stage'] | 'off' | undefined>();
    const last = new Map<string, string>();
    const settledSoft = new Map<string, StartupDrop['stage'] | undefined>();
    return async (): Promise<LoadedPluginConfig> => {
      loads += 1;
      const loaded = await loadDefaultPlugins(sources);
      const rows = new Map(loaded.rows);
      const dropped = [...loaded.dropped];
      const plugins = loaded.plugins.map((entry): PluginEntry => {
        const row = loaded.rows.get(entry);
        if (row === undefined || !INTERCEPTING.includes(row.id) || entry.disabled === true) {
          return entry;
        }
        const signature = declarationSignature(row.id, row.module, entry.config);
        // 換了宣告就重掛，換回來也是；載入過的模組與它的設定格式留在快取裡（`settledSoft`）。
        if (last.get(row.id) !== signature) settled.delete(signature);
        last.set(row.id, signature);
        if (!settled.has(signature) || (kernel && settled.get(signature) !== undefined)) {
          const now = broken.off.has(row.id) ? 'off' : broken.tree.get(row.id);
          settled.set(signature, pending ? undefined : now);
        }
        const verdict = settled.get(signature);
        if (!settledSoft.has(signature)) settledSoft.set(signature, broken.soft.get(row.id));
        const soft = settledSoft.get(signature);
        if (verdict === undefined && soft === undefined) {
          rows.set(entry, { ...row, fatal: true });
          return entry;
        }
        const off = { ...entry, disabled: true };
        rows.set(off, row);
        if (soft !== undefined) {
          dropped.push({ ...row, stage: soft, message: '掉了', entry: off });
        } else if (verdict !== undefined && verdict !== 'off') {
          dropped.push({ ...row, stage: verdict, message: '掉了', fatal: true, entry: off });
        }
        return off;
      });
      const hook = midLoad;
      midLoad = undefined;
      await hook?.();
      return {
        ...loaded,
        rows,
        dropped,
        plugins,
        ...(kernel && {
          entries: withMcpUrlsHeldByHost(loaded.entries),
          mcpDeclarationDigests: loaded.entries.map(mcpDeclarationDigest),
        }),
      };
    };
  }

  /** 這一次組 thread 掉了的。 */
  const lateDrops = (loaded: LoadedPluginConfig, plugins: readonly PluginEntry[]) =>
    plugins.flatMap((entry) => {
      const row = loaded.rows.get(entry);
      const stage = row === undefined ? undefined : broken.thread.get(row.id);
      if (row === undefined || stage === undefined || entry.disabled === true) return [];
      return [{ ...row, stage, message: '掉了', entry, fatal: undefined }];
    });
  const common = {
    audit: { live: false },
    startupRead: [],
    log: () => {},
    clock,
    composition,
    mcpDigestsOnDisk: () => mcpDigestsOnDisk(sources),
  };

  async function startFront() {
    const load = tree(false);
    const startedAt = clock();
    const startup = await load();
    const startupTime = { startedAt, endedAt: clock() };
    const late = lateDrops(startup, startup.plugins);
    const published: PluginSnapshot[] = [];
    const reader = createThreadPluginList({
      ...common,
      load,
      startup,
      startupTime,
      trialDropped: late.map(({ entry }) => entry),
      trialDrops: late.map(({ id, stage }) => ({
        id,
        stage,
        ...(!unreachable && { fatal: true }),
      })),
      publishSnapshot: (snapshot) => void published.push(snapshot),
    });
    const stateIn = (snapshot: PluginSnapshot | undefined, id: string) =>
      snapshot?.rows.find((row) => row.id === id)?.saved.state;
    return {
      reader,
      published,
      /** 照先後送到前台，回這一列在快照上的狀態。 */
      async receive(...results: (readonly AssemblyResults[])[]): Promise<void> {
        for (const result of results.flat()) await reader.noteResults(result);
      },
      saved: (id = 'todo') => stateIn(published.at(-1) ?? reader.snapshot(), id),
      stage: (id = 'todo') => published.at(-1)?.rows.find((row) => row.id === id)?.saved.dropStage,
      /** 別的對話綁上、放掉，前台照磁碟重寫一次。 */
      async rewrite() {
        await (
          await reader.bindElsewhere('別的對話', [])
        )();
      },
    };
  }

  /** 掉了的是不是出貨的 mcp 連不上：對話照開。 */
  let unreachable = false;
  async function startConversation(): Promise<Process> {
    const load = tree(composition);
    const startedAt = clock();
    const sent: AssemblyResults[] = [];
    const reader = createThreadPluginList({
      ...common,
      load,
      startup: await (composition ? tree(true, true)() : load()),
      kernelRows: composition,
      startupTime: { startedAt, endedAt: clock() },
      trialDropped: [],
      onResults: (results) => sent.push(results),
    });
    return {
      reader,
      sent,
      async assemble() {
        sent.length = 0;
        const list = await reader.read().catch(() => undefined);
        if (list === undefined) return [...sent];
        const late = lateDrops(list.loaded, list.plugins);
        if (late.length > 0 && !unreachable) {
          await reader.noteAssemblyFailure(
            list,
            late.map((drop) => ({ ...drop, fatal: true })),
          );
        } else {
          reader.noteDropped(
            list,
            late.map(({ entry, stage, id }) => ({ entry, drop: { stage, origin: { id } } })),
          );
        }
        return [...sent];
      },
    };
  }

  return {
    dir,
    broken,
    patch,
    startFront,
    startConversation,
    /** 新起一個行程，馬上組一條。 */
    open: async () => (await startConversation()).assemble(),
    setUnreachable: () => (unreachable = true),
    onNextLoad: (run: () => unknown) => (midLoad = run),
    clock,
    loads: () => loads,
    now: () => time,
    /** 改 `todo` 的設定或開關，`seq` 跟著變。 */
    edit: (
      body: { op: 'config-set'; after: Record<string, unknown> } | { op: 'disable' | 'enable' },
    ) =>
      appendRaw(dir, {
        id: 'todo',
        name: '@nexus/plugin-todo',
        before: body.op === 'config-set' ? null : body.op === 'enable',
        after: body.op === 'disable',
        ...body,
      } as never),
  };
}

const STEPS = ['tree', 'thread'] as const;
const mounts = (results: readonly AssemblyResults[], id = 'todo') =>
  results.flatMap(({ rows }) => rows.filter((row) => row.id === id).map(({ kind }) => kind));

describe.each([false, true])('對話行程回報的組裝結果（組合模式 %s）', (composition) => {
  describe.each(STEPS)('掉在 %s', (step) => {
    /** 啟動時 `todo` 壞在這一步的一台。 */
    async function startedBroken() {
      const at = world(composition);
      at.broken[step].set('todo', 'apply');
      const front = await at.startFront();
      expect(front.saved()).toBe('dropped');
      return { ...at, front, fix: () => at.broken[step].delete('todo') };
    }

    it('壞、修好、又壞：dropped、mounted、dropped，中間別的對話重寫快照也不變', async () => {
      const { front, open, fix, broken } = await startedBroken();
      await front.receive(await open());
      expect(front.saved()).toBe('dropped');
      fix();
      await front.receive(await open());
      expect(front.saved()).toBe('mounted');
      await front.rewrite();
      expect(front.saved()).toBe('mounted');
      broken[step].set('todo', 'requires');
      await front.receive(await open());
      expect(front.saved()).toBe('dropped');
      await front.rewrite();
      expect(front.saved()).toBe('dropped');
      if (step === 'thread') expect(front.stage()).toBe('requires');
    });

    it('修好前就起的預熱行程，修好後才綁上、結果比新行程的晚到：照新行程的', async () => {
      const { front, open, startConversation, fix } = await startedBroken();
      const warm = await startConversation();
      fix();
      const fresh = await open();
      await front.receive(fresh);
      expect(front.saved()).toBe('mounted');
      const stale = await warm.assemble();
      // 只有 Cordis 樹上 `apply` 掉的會停在舊的失敗；其餘的綁上時重跑。
      expect(mounts(stale)).toEqual([step === 'tree' && !composition ? 'dropped' : 'mounted']);
      await front.receive(stale);
      expect(front.saved()).toBe('mounted');
    });

    it('預熱行程起來之後別條又掉了一次，修好才綁上：綁上時重跑的那一步算數', async () => {
      const { front, open, startConversation, fix } = await startedBroken();
      const warm = await startConversation();
      await front.receive(await open());
      fix();
      await front.receive(await warm.assemble());
      expect(front.saved()).toBe(step === 'tree' && !composition ? 'dropped' : 'mounted');
    });

    it('弄壞前就掛好的預熱行程，新行程掉了之後才綁上：不算又好了', async () => {
      const { front, open, startConversation, fix, broken } = await startedBroken();
      fix();
      const warm = await startConversation();
      const first = await warm.assemble();
      broken[step].set('todo', 'apply');
      await front.receive(first, await open());
      expect(front.saved()).toBe('dropped');
      await front.receive(await warm.assemble());
      expect(front.saved()).toBe('dropped');
    });

    it('同一份宣告，較早開始的成功與較晚的失敗：不論誰先到都是 dropped', async () => {
      for (const order of ['成功先到', '失敗先到']) {
        const { front, open, fix, broken } = await startedBroken();
        fix();
        const good = await open();
        broken[step].set('todo', 'apply');
        const bad = await open();
        await front.receive(...(order === '成功先到' ? [good, bad] : [bad, good]));
        expect(front.saved(), order).toBe('dropped');
      }
    });

    it('兩次成功之間有一次失敗，三個都反著到：照最後那次成功', async () => {
      const { front, open, fix, broken } = await startedBroken();
      fix();
      const first = await open();
      broken[step].set('todo', 'apply');
      const bad = await open();
      fix();
      await front.receive(await open(), first, bad);
      expect(front.saved()).toBe('mounted');
    });

    it('新設定的結果先到，舊設定的成功或失敗後到：照新設定的', async () => {
      const { front, open, edit, fix, broken } = await startedBroken();
      const oldBad = await open();
      fix();
      const oldGood = await open();
      await edit({ op: 'config-set', after: { allowParallelInProgress: false } });
      await front.receive(await open(), oldBad);
      expect(front.saved()).toBe('mounted');
      broken[step].set('todo', 'apply');
      await front.receive(await open(), oldGood);
      expect(front.saved()).toBe('dropped');
    });

    it('改成別的又改回來：改之前的結果不收', async () => {
      const { front, open, edit, fix } = await startedBroken();
      fix();
      const stale = await open();
      await edit({ op: 'config-set', after: { allowParallelInProgress: false } });
      await edit({ op: 'config-set', after: { allowParallelInProgress: true } });
      await front.receive(stale);
      await front.rewrite();
      expect(front.saved()).toBe('dropped');
    });

    it('只改 `--patch`（seq 不變）：舊宣告的結果不收，新宣告的收', async () => {
      const { front, open, patch, fix, broken } = await startedBroken();
      const stale = await open();
      fix();
      patch('- id: todo\n  config: { allowParallelInProgress: false }\n');
      await front.receive(await open());
      expect(front.saved()).toBe('mounted');
      await front.receive(stale);
      expect(front.saved()).toBe('mounted');
      broken[step].set('todo', 'apply');
      await front.receive(await open());
      expect(front.saved()).toBe('dropped');
    });

    it('兩次失敗反著到：夾在中間的成功不算', async () => {
      const { front, open, fix, broken } = await startedBroken();
      const first = await open();
      fix();
      const good = await open();
      broken[step].set('todo', 'apply');
      await front.receive(await open(), first, good);
      expect(front.saved()).toBe('dropped');
    });

    it('分不出先後就算掉了，不論誰先到', async () => {
      for (const order of ['成功先到', '失敗先到']) {
        const { front, open, fix, now } = await startedBroken();
        const at = now() + 1;
        fix();
        const [good] = await open();
        const todo = good?.rows.find(({ id }) => id === 'todo');
        if (good === undefined || todo?.kind !== 'mounted') throw new Error('沒有掛上的結果');
        const { id, digest } = todo;
        const tied = [{ ...good, rows: [{ ...todo, [step]: at }] }];
        const bad = [
          { ...good, rows: [{ id, digest, kind: 'dropped', step, stage: 'apply', at } as const] },
        ];
        await front.receive(...(order === '成功先到' ? [tied, bad] : [bad, tied]));
        expect(front.saved(), order).toBe('dropped');
      }
    });

    it('紀錄檔換掉之前的成功，序號比較大：不收', async () => {
      const { dir, front, open, edit, fix } = await startedBroken();
      fix();
      await edit({ op: 'config-set', after: { allowParallelInProgress: true } });
      const stale = await open();
      writeJournalText(dir, '');
      await front.receive(stale);
      await front.rewrite();
      expect(front.saved()).toBe('dropped');
    });

    it('紀錄檔換成序號比較小的：照磁碟現在這一份', async () => {
      const { dir, front, open, edit, fix } = await startedBroken();
      await edit({ op: 'config-set', after: { allowParallelInProgress: false } });
      const stale = await open();
      writeJournalText(dir, '');
      fix();
      await front.receive(await open(), stale);
      expect(front.saved()).toBe('mounted');
    });

    it('又壞之後前台重起：重起前的成功補送過來，還是 dropped；之後修好照樣更新', async () => {
      const { open, startFront, fix, broken } = await startedBroken();
      fix();
      const unacked = await open();
      broken[step].set('todo', 'apply');
      const again = await startFront();
      await again.receive(unacked);
      await again.rewrite();
      expect(again.saved()).toBe('dropped');
      fix();
      await again.receive(await open());
      expect(again.saved()).toBe('mounted');
    });

    it('停用、自己停用：快照不變成 mounted', async () => {
      const { front, open, edit, fix, broken } = await startedBroken();
      fix();
      broken.off.add('todo');
      const off = await open();
      expect(mounts(off)).toEqual(['dropped']);
      await front.receive(off);
      expect(front.saved()).toBe('dropped');
      broken.off.clear();
      await edit({ op: 'disable' });
      const disabled = await open();
      expect(mounts(disabled)).toEqual([]);
      await front.receive(disabled);
      await front.rewrite();
      expect(front.saved()).toBe('disabled');
    });

    it('只知道 A 掉了：沒有結果的 B 不變', async () => {
      const at = world(composition);
      at.broken[step].set('todo', 'apply').set('skills', 'apply');
      const front = await at.startFront();
      at.broken[step].clear();
      await front.receive(await at.open());
      expect([front.saved('todo'), front.saved('skills')]).toEqual(['mounted', 'mounted']);
      at.broken[step].set('todo', 'apply');
      const bad = await at.open();
      expect(mounts(bad, 'skills')).toEqual([]);
      await front.receive(bad);
      expect([front.saved('todo'), front.saved('skills')]).toEqual(['dropped', 'mounted']);
    });

    it('時間還沒到的結果不收：亂寫的時間蓋不住之後真的失敗與成功', async () => {
      const { front, open, fix, now } = await startedBroken();
      fix();
      const [good] = await open();
      const far = now() + 1_000_000;
      const todo = good?.rows.find(({ id }) => id === 'todo');
      if (good === undefined || todo?.kind !== 'mounted') throw new Error('沒有掛上的結果');
      for (const ahead of [{ tree: far }, { thread: far }]) {
        await front.receive([{ ...good, rows: [{ ...todo, ...ahead }] }]);
        expect(front.saved()).toBe('dropped');
      }
      const { id, digest } = todo;
      const bad = { id, digest, kind: 'dropped', step, stage: 'apply', at: far } as const;
      await front.receive([{ ...good, rows: [bad] }], await open());
      expect(front.saved()).toBe('mounted');
    });
  });

  it('失敗從它發生的時候算，不從那個行程起來的時候算', async () => {
    const at = world(composition);
    at.broken.thread.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.thread.clear();
    const warm = await at.startConversation();
    const good = await at.open();
    at.broken.thread.set('todo', 'apply');
    await front.receive(good, await warm.assemble());
    expect(front.saved()).toBe('dropped');
  });

  it('照舊宣告組裝的那條比新宣告的還晚失敗（`--patch`，seq 一樣）：不收', async () => {
    const at = world(composition);
    at.broken.thread.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.thread.clear();
    const { reader, sent } = await at.startConversation();
    const list = await reader.read();
    at.patch('- id: todo\n  config: { allowParallelInProgress: false }\n');
    await front.receive(await at.open());
    await reader.noteAssemblyFailure(list, [
      { id: 'todo', module: '', stage: 'apply', message: '', fatal: true },
    ]);
    expect(mounts(sent)).toEqual(['dropped']);
    await front.receive(sent);
    expect(front.saved()).toBe('mounted');
  });

  it('不是讀取器交出來的清單：不知道什麼時候開始組的，不回', async () => {
    const at = world(composition);
    const { reader, sent } = await at.startConversation();
    reader.noteDropped({ ...(await reader.read()) }, []);
    expect(sent.flatMap(({ rows }) => rows)).toEqual([]);
  });

  // Cordis 樹上 `apply` 掉的，同一個行程不會再試。
  it.each(composition ? STEPS : (['thread'] as const))(
    '同一個行程先失敗後成功（%s）：mounted',
    async (step) => {
      const at = world(composition);
      at.broken[step].set('todo', 'apply');
      const front = await at.startFront();
      const conversation = await at.startConversation();
      const bad = await conversation.assemble();
      at.broken[step].clear();
      await front.receive(bad, await conversation.assemble());
      expect(front.saved()).toBe('mounted');
    },
  );

  it('掉過的行程又被拒一次：內核會重掛的算新的失敗，停在舊結果的不算', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    const old = await at.startConversation();
    await front.receive(await old.assemble());
    at.broken.tree.clear();
    await front.receive(await at.open());
    expect(front.saved()).toBe('mounted');
    at.broken.tree.set('todo', 'apply');
    await front.receive(await old.assemble());
    expect(front.saved()).toBe(composition ? 'dropped' : 'mounted');
  });

  it('預熱之後改了設定：綁上時照新設定重掛，從那時算起', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    const warm = await at.startConversation();
    at.broken.tree.set('todo', 'apply');
    await at.edit({ op: 'config-set', after: { allowParallelInProgress: false } });
    await front.rewrite();
    expect(front.saved()).toBe('dropped');
    at.broken.tree.clear();
    await front.receive(await warm.assemble());
    expect(front.saved()).toBe('mounted');
  });

  it('改了設定，前台自己掛它時才壞：比那更早的成功不算', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    await at.edit({ op: 'config-set', after: { allowParallelInProgress: false } });
    const good = await at.open();
    at.broken.tree.set('todo', 'apply');
    await front.rewrite();
    await front.receive(good);
    expect(front.saved()).toBe('dropped');
  });

  it('缺服務的列又缺了之後前台重起：重起前的成功不算', async () => {
    const at = world(composition);
    const good = await at.open();
    at.broken.tree.set('todo', 'requires');
    const front = await at.startFront();
    await front.receive(good);
    expect(front.saved()).toBe('dropped');
  });

  it.each(['module', 'config', 'off'] as const)(
    '掛上過之後掉在 %s（對話照開）：快照寫回 dropped；再好就是 mounted',
    async (kind) => {
      const at = world(composition);
      at.broken.tree.set('todo', 'apply');
      const front = await at.startFront();
      at.broken.tree.clear();
      await front.receive(await at.open());
      expect(front.saved()).toBe('mounted');
      if (kind === 'off') at.broken.off.add('todo');
      else at.broken.soft.set('todo', kind);
      const bad = await at.open();
      expect(mounts(bad, 'skills')).toEqual(['mounted']);
      await front.receive(bad);
      expect(front.saved()).toBe('dropped');
      at.broken.soft.clear();
      at.broken.off.clear();
      await front.receive(await at.open());
      expect(front.saved()).toBe('mounted');
    },
  );

  it('啟動就自己停用的列：對話也停用它，快照還是 disabled', async () => {
    const at = world(composition);
    at.broken.off.add('todo');
    const front = await at.startFront();
    expect(front.saved()).toBe('disabled');
    await front.receive(await at.open());
    await front.rewrite();
    expect(front.saved()).toBe('disabled');
  });

  it('掉過的列換了設定之後自己停用：快照寫 disabled', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    at.broken.off.add('todo');
    await at.edit({ op: 'config-set', after: { allowParallelInProgress: false } });
    await front.receive(await at.open());
    await front.rewrite();
    expect(front.saved()).toBe('disabled');
  });

  it('還沒掛上過就有行程死了：更早的成功晚到，不收', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    const good = await at.open();
    await front.reader.noteLostProcess();
    await front.receive(good);
    expect(front.saved()).toBe('dropped');
  });

  it.each(['module', 'config'] as const)(
    '啟動時掉在 %s、改模組修好之後又改設定：前台快取著舊模組，第一條掛上的就是 mounted',
    async (stage) => {
      const at = world(composition);
      at.broken.soft.set('todo', stage);
      const front = await at.startFront();
      await at.edit({ op: 'config-set', after: { allowParallelInProgress: false } });
      await front.rewrite();
      at.broken.soft.clear();
      await at.edit({ op: 'config-set', after: { allowParallelInProgress: true } });
      await front.receive(await at.open());
      expect(front.saved()).toBe('mounted');
    },
  );

  it('啟動時模組載不進來：前台的行程不會再試，照對話行程回報的寫', async () => {
    const at = world(composition);
    at.broken.soft.set('todo', 'module');
    const front = await at.startFront();
    expect(front.saved()).toBe('dropped');
    at.broken.soft.clear();
    await front.receive(await at.open());
    expect(front.saved()).toBe('mounted');
  });

  it('對話行程沒回報就死了：掛上過的寫回 dropped，死之前的成功不收，之後的收', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    await front.receive(await at.open());
    const stale = await at.open();
    await front.reader.noteLostProcess();
    expect([front.saved(), front.saved('skills')]).toEqual(['dropped', 'mounted']);
    await front.receive(stale);
    expect(front.saved()).toBe('dropped');
    await front.receive(await at.open());
    expect(front.saved()).toBe('mounted');
  });

  it('死掉之前就預熱好的行程才綁上：照它掛上這一列的時間算', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    await front.receive(await at.open());
    const warm = await at.startConversation();
    await front.reader.noteLostProcess();
    await front.receive(await warm.assemble());
    expect(front.saved()).toBe(composition ? 'mounted' : 'dropped');
  });

  it('別的列讓對話開不起來時，對話照開的那種掉法也一起回', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    await front.receive(await at.open());
    at.broken.soft.set('todo', 'module');
    at.broken.thread.set('skills', 'apply');
    await front.receive(await at.open());
    expect(front.saved()).toBe('dropped');
  });

  it('讀清單讀到一半別條開始掛、這一條隨後掉了：分不出先後，算掉了', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    const [good] = await at.open();
    const todo = good?.rows.find(({ id }) => id === 'todo');
    if (good === undefined || todo?.kind !== 'mounted') throw new Error('沒有掛上的結果');
    at.broken.tree.set('todo', 'apply');
    let tree = 0;
    at.onNextLoad(() => (tree = at.clock()));
    const conversation = await at.startConversation();
    if (composition) at.onNextLoad(() => (tree = at.clock()));
    const bad = await conversation.assemble();
    await front.receive([{ ...good, rows: [{ ...todo, tree, thread: tree }] }], bad);
    expect(front.saved()).toBe('dropped');
  });

  it('掉過的列修好、換了設定，新設定的行程都沒回報就死：快照寫 dropped', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    await front.receive(await at.open());
    await at.edit({ op: 'config-set', after: { allowParallelInProgress: false } });
    await front.rewrite();
    await front.reader.noteLostProcess();
    await front.rewrite();
    expect(front.saved()).toBe('dropped');
  });

  it('行程死了，讀磁碟的時候之後的成功先到：不蓋掉它', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    at.onNextLoad(async () => front.receive(await at.open()));
    await front.reader.noteLostProcess();
    expect(front.saved()).toBe('mounted');
  });

  it('沒有列掉過時行程死了：不讀磁碟；讀不起來時不拋', async () => {
    const healthy = world(composition);
    const quiet = await healthy.startFront();
    const loads = healthy.loads();
    await quiet.reader.noteLostProcess();
    expect(healthy.loads()).toBe(loads);
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.patch('{ 壞掉');
    await front.reader.noteLostProcess();
    expect(front.published).toEqual([]);
  });

  it('在前台自己停用的列：行程死了、對話掛上它或真的掛不上，都寫 disabled', async () => {
    const at = world(composition);
    at.broken.off.add('todo');
    const front = await at.startFront();
    at.broken.off.clear();
    await front.receive(await at.open());
    expect(front.saved()).toBe('disabled');
    await front.reader.noteLostProcess();
    await front.rewrite();
    expect(front.saved()).toBe('disabled');
    await front.receive(await at.open());
    expect(front.saved()).toBe('disabled');
    at.broken.tree.set('todo', 'apply');
    await front.receive(await at.open());
    expect(front.saved()).toBe('disabled');
  });

  it('前台自己掛得起來的新設定，對話行程沒回報就死了：也寫 dropped', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    await at.edit({ op: 'config-set', after: { allowParallelInProgress: false } });
    await front.receive(await at.open());
    await front.reader.noteLostProcess();
    expect([front.saved(), front.stage()]).toEqual(['dropped', 'apply']);
  });

  it('改了別的列：已經好的列不退回 dropped', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.tree.clear();
    await front.receive(await at.open());
    await appendRaw(at.dir, {
      op: 'disable',
      id: 'skills',
      name: '@nexus/plugin-skills',
      before: false,
      after: true,
    } as never);
    await front.rewrite();
    expect(front.saved()).toBe('mounted');
  });

  it.each(STEPS)('讀清單讀到一半，別條掉在 %s：這一條算比它早開始', async (step) => {
    const at = world(composition);
    at.broken[step].set('todo', 'apply');
    const front = await at.startFront();
    at.broken[step].clear();
    const conversation = await at.startConversation();
    await at.edit({ op: 'config-set', after: { allowParallelInProgress: false } });
    let failedAt = 0;
    at.onNextLoad(() => (failedAt = at.clock()));
    const [good] = await conversation.assemble();
    const todo = good?.rows.find(({ id }) => id === 'todo');
    if (good === undefined || todo === undefined) throw new Error('沒有結果');
    const { id, digest } = todo;
    const bad = { id, digest, kind: 'dropped', step, stage: 'apply', at: failedAt } as const;
    await front.receive([good], [{ ...good, rows: [bad] }]);
    expect(front.saved()).toBe('dropped');
  });

  it('沒掉過的列收到回報：快照不變，也不讀磁碟', async () => {
    const at = world(composition);
    const front = await at.startFront();
    const good = await at.open();
    at.broken.thread.set('todo', 'apply');
    const bad = await at.open();
    expect([...mounts(good), ...mounts(bad)]).toEqual(['mounted', 'dropped']);
    const loads = at.loads();
    await front.receive(good, bad);
    expect(front.published).toEqual([]);
    expect(at.loads()).toBe(loads);
  });

  it('前台的樹缺只有對話行程才有的服務：對話行程掛上了就是 mounted，紀錄有別的改動也一樣', async () => {
    const at = world(composition);
    at.broken.tree.set('todo', 'requires');
    const front = await at.startFront();
    at.broken.tree.clear();
    await front.receive(await at.open());
    expect(front.saved()).toBe('mounted');
    await appendRaw(at.dir, {
      op: 'disable',
      id: 'skills',
      name: '@nexus/plugin-skills',
      before: false,
      after: true,
    } as never);
    // 換了一份清單：對話行程回報之前，照前台自己的樹說。
    const good = await at.open();
    await front.rewrite();
    expect(front.saved()).toBe('dropped');
    await front.receive(good);
    expect(front.saved()).toBe('mounted');
  });

  it('磁碟讀不起來：不收，也不拋', async () => {
    const at = world(composition);
    at.broken.thread.set('todo', 'apply');
    const front = await at.startFront();
    at.broken.thread.clear();
    const good = await at.open();
    at.patch('{ 壞掉');
    await front.receive(good);
    expect(front.published).toEqual([]);
  });
});

describe.each([false, true])('MCP 列（組合模式 %s）', (composition) => {
  const row = (url: string) =>
    `- insert:\n    - id: mcp\n      name: '${MCP}'\n      config: ${JSON.stringify({
      serverName: 'notes',
      connection: { transport: 'http', url },
    })}\n`;
  const A = row('https://a.test/mcp?token=SECRET-A');
  const B = row('https://b.test/mcp?token=SECRET-B');

  it('修好是 mounted；交出去的沒有網址', async () => {
    const at = world(composition);
    at.patch(A);
    at.broken.thread.set('mcp', 'apply');
    const front = await at.startFront();
    await front.receive(await at.open());
    expect(front.saved('mcp')).toBe('dropped');
    at.broken.thread.clear();
    const good = await at.open();
    expect(JSON.stringify(good)).not.toMatch(/SECRET|a\.test/u);
    await front.receive(good);
    expect(front.saved('mcp')).toBe('mounted');
  });

  it('只改網址：舊網址的結果不收（改在紀錄裡靠 seq）', async () => {
    const at = world(composition);
    seedHomePatch(at.dir, A);
    at.broken.thread.set('mcp', 'apply');
    const front = await at.startFront();
    const bad = await at.open();
    at.broken.thread.clear();
    await appendRaw(at.dir, {
      op: 'config-set',
      id: 'mcp',
      name: MCP,
      before: null,
      after: { serverName: 'notes', connection: { transport: 'http', url: 'https://b.test/mcp' } },
    });
    await front.receive(await at.open(), bad);
    expect(front.saved('mcp')).toBe('mounted');
  });

  it('組裝到一半 `--patch` 的網址換了：對話行程不回舊網址的結果', async () => {
    const at = world(composition);
    at.patch(A);
    at.broken.thread.set('mcp', 'apply');
    const front = await at.startFront();
    at.broken.thread.clear();
    const { reader, sent } = await at.startConversation();
    const list = await reader.read();
    at.patch(B);
    reader.noteDropped(list, []);
    expect(mounts(sent, 'mcp')).toEqual([]);
    // 改成另一份還沒試過的：照舊先寫掛上；改回來時，舊網址那次的結果沒有收過。
    await front.receive(sent);
    at.patch(A);
    await front.rewrite();
    expect(front.saved('mcp')).toBe('dropped');
  });

  it.each([
    ['新網址好了，舊網址的失敗晚到', true],
    ['新網址壞了，舊網址的成功晚到', false],
  ])('只改 `--patch` 的網址，%s：照新網址的', async (_, good) => {
    const at = world(composition);
    at.patch(A);
    at.broken.thread.set('mcp', 'apply');
    const front = await at.startFront();
    if (!good) at.broken.thread.clear();
    const old = await at.startConversation();
    const list = await old.reader.read();
    at.patch(B);
    if (good) at.broken.thread.clear();
    else at.broken.thread.set('mcp', 'apply');
    await front.receive(await at.open());
    const expected = good ? 'mounted' : 'dropped';
    expect(front.saved('mcp')).toBe(expected);
    const entry = list.plugins.find((each) => list.loaded.rows.get(each)?.id === 'mcp');
    if (entry === undefined) throw new Error('清單上沒有 mcp');
    const late = { entry, drop: { stage: 'apply', origin: { id: 'mcp' } } } as const;
    old.reader.noteDropped(list, good ? [late] : []);
    await front.receive([...old.sent]);
    expect(front.saved('mcp')).toBe(expected);
  });

  it('server 連不上（對話照開）：算掉了，不變成 mounted；連上之後才是', async () => {
    const at = world(composition);
    at.patch(A);
    at.setUnreachable();
    at.broken.thread.set('mcp', 'apply');
    const front = await at.startFront();
    expect(front.saved('mcp')).toBe('dropped');
    const bad = await at.open();
    expect(mounts(bad, 'mcp')).toEqual(['dropped']);
    await front.receive(bad);
    await front.rewrite();
    expect(front.saved('mcp')).toBe('dropped');
    at.broken.thread.clear();
    await front.receive(await at.open());
    expect(front.saved('mcp')).toBe('mounted');
  });
});
