/**
 * 快照裡「活著的設定版本」：出貨的行程模式加真的 wire client——開幾條 thread、在中間用 home 層改設定，讀 home 底下那份 JSON 檔。
 *
 * 清單的單元層（哪些列綁、表怎麼增減、`current` 怎麼算）在 `plugin-live-versions.test.ts`。這一檔只問端到端：
 * 兩版並存（樹上的列與相容層的列各一次）、改回來是同一版、不綁的情況、秘密不進檔、只看歷史也算、子代理只綁 root、
 * 開機後快照不變。
 */

import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { sessionDirectoryName } from '@nexus/core';
import { afterEach, expect, it } from 'vitest';

import { serveClient, useCleanup } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import {
  aiDone,
  driveServes,
  idleWithContent,
  waitForMainCalls,
} from './log-derived-history.fixture.js';
import type { Body, DriverCtx, Reply, Script } from './log-derived-history.fixture.js';
import { liveThreadsOf } from './per-thread.fixture.js';
import { seedHomePatch, writeJournalText } from './plugin-journal.fixture.js';
import { OPTIONAL_ROWS_PATCH } from './fixtures.js';
import { changePlugin } from './plugin-change.js';
import { loadDefaultPlugins } from './plugin-config.js';
import { declarationSignature } from './plugin-row-state.js';
import { PLUGIN_SNAPSHOT_FILE_NAME } from './plugin-snapshot.js';
import type { PluginSnapshot, PluginSnapshotRow } from './plugin-snapshot.js';
import { describeShipped, snapshotAfter, startShippedServe } from './shipped-serve.fixture.js';
import type { ShippedServe } from './shipped-serve.fixture.js';
import { hmacHashOf, loadConfigHashKey } from './session-header-metadata.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { FIXTURE_PATCH_DIR_PREFIX, sayOrError as say } from './serve-under-test.fixture.js';

const { tempDir } = useTempDirs();
let running: ShippedServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});
const { defer } = useCleanup();

interface Home {
  readonly env: NodeJS.ProcessEnv;
  readonly dir: string;
  readonly snapshotPath: string;
  /** 把 home 層整份換成這份設定（測試專用，同 `serve-plugin-snapshot.test.ts`）。 */
  patch(body: string): void;
  snapshot(): PluginSnapshot;
  /** 這條對話綁上之後的那一份。 */
  after(thread: string): Promise<PluginSnapshot>;
  /** 檔案原文：比「沒有被重寫」用。 */
  text(): string;
}

function home(): Home {
  const dir = tempDir('nexus-live-versions-serve-');
  chmodSync(dir, 0o700);
  const snapshotPath = join(dir, PLUGIN_SNAPSHOT_FILE_NAME);
  return {
    env: { [HARNESS_HOME_ENV]: dir },
    dir,
    snapshotPath,
    patch(body) {
      seedHomePatch(dir, body);
    },
    snapshot: () => JSON.parse(readFileSync(snapshotPath, 'utf8')) as PluginSnapshot,
    after: (thread) => snapshotAfter(dir, thread),
    text: () => readFileSync(snapshotPath, 'utf8'),
  };
}

async function start(
  env: NodeJS.ProcessEnv,
  { journalOnly = false }: { journalOnly?: boolean } = {},
): Promise<ShippedServe> {
  const server = (await startShippedServe({
    argv: ['--port', '0', ...(journalOnly ? [] : ['--patch', OPTIONAL_ROWS_PATCH])],
    log: () => undefined,
    env,
  })) as ShippedServe;
  running = server;
  return server;
}

const rowOf = (snapshot: PluginSnapshot, id: string): PluginSnapshotRow => {
  const row = snapshot.rows.find((candidate) => candidate.id === id);
  if (row === undefined) throw new Error(`快照上沒有 ${id}`);
  return row;
};

const ECHO_X = [
  '- id: echo',
  '  config:',
  '    prefix: x',
  '- id: todo',
  '  config:',
  '    allowParallelInProgress: false',
  '',
].join('\n');

describeShipped('活著的設定版本（#1442）', () => {
  it('兩版並存、改回來是同一版：樹上的列（echo、todo）各做一次（驗收 A、B）', async () => {
    const h = home();
    const server = await start(h.env);
    expect(await say(server, 't1')).toBeUndefined();
    expect(await say(server, 't2')).toBeUndefined();

    const first = await h.after('t2');
    for (const id of ['echo', 'todo']) {
      const live = rowOf(first, id).live;
      expect(live, id).toHaveLength(1);
      expect(live?.[0]).toMatchObject({ current: true, threads: ['t1', 't2'] });
      expect(live?.[0]?.version).toMatch(/^hmac-sha256:[0-9a-f]{16}$/u);
    }
    // 遷上樹的 skills 也是掛上的列、next-thread 那一類：自動進表。
    expect(rowOf(first, 'skills').live?.[0]).toMatchObject({
      current: true,
      threads: ['t1', 't2'],
    });
    // feedback 同一類：樹上的列、掛上、next-thread。
    expect(rowOf(first, 'feedback').live?.[0]).toMatchObject({
      current: true,
      threads: ['t1', 't2'],
    });
    // ask-user 也一樣：樹上的列、掛上、next-thread。
    expect(rowOf(first, 'ask-user').live?.[0]).toMatchObject({
      current: true,
      threads: ['t1', 't2'],
    });
    // agent-instructions 也一樣：樹上的列、掛上、next-thread，兩條 thread 各綁一次。
    expect(rowOf(first, 'agent-instructions').live?.[0]).toMatchObject({
      current: true,
      threads: ['t1', 't2'],
    });
    // system-prompt 也一樣：樹上的列、掛上、next-thread，兩條 thread 各綁一次。
    expect(rowOf(first, 'system-prompt').live?.[0]).toMatchObject({
      current: true,
      threads: ['t1', 't2'],
    });
    const oldVersion = {
      echo: rowOf(first, 'echo').live![0]!.version,
      todo: rowOf(first, 'todo').live![0]!.version,
    };

    await server.warmed(2);
    // 改設定之後、開下一條 thread 之前：檔沒有被重寫，`current` 的時間點同 `saved`，還指著舊版。
    const before = h.text();
    h.patch(ECHO_X);
    expect(h.text()).toBe(before);

    expect(await say(server, 't3')).toBeUndefined();
    const second = await h.after('t3');
    for (const id of ['echo', 'todo'] as const) {
      const live = rowOf(second, id).live;
      expect(live, id).toEqual([
        { version: oldVersion[id], current: false, threads: ['t1', 't2'] },
        {
          version: expect.stringMatching(/^hmac-sha256:[0-9a-f]{16}$/u),
          current: true,
          threads: ['t3'],
        },
      ]);
      expect(live?.[1]?.version).not.toBe(oldVersion[id]);
    }

    await server.warmed(3);
    // 改回原值：下一條綁在舊版那一項，舊版變回 current，新版變成不是。
    h.patch('[]\n');
    expect(await say(server, 't4')).toBeUndefined();
    const third = await h.after('t4');
    for (const id of ['echo', 'todo'] as const) {
      const live = rowOf(third, id).live;
      expect(
        live?.map((entry) => entry.threads),
        id,
      ).toEqual([['t1', 't2', 't4'], ['t3']]);
      expect(
        live?.map((entry) => entry.current),
        id,
      ).toEqual([true, false]);
      expect(live?.[0]?.version).toBe(oldVersion[id]);
    }
  });

  it('不綁的情況：起動期讀的列、停用的列、掉了的列；讀不起來而建不起來的 thread 也不綁（驗收 C）', async () => {
    const h = home();
    h.patch(
      [
        '- id: goal',
        '  disabled: true',
        '- id: todo',
        '  config:',
        "    allowParallelInProgress: '不是布林'",
        '',
      ].join('\n'),
    );
    expect(await changePlugin({ op: 'enable', id: 'echo' }, { env: h.env })).toMatchObject({
      outcome: 'recorded',
    });
    const server = await start(h.env, { journalOnly: true });
    expect(await say(server, 'ok')).toBeUndefined();
    const snapshot = await h.after('ok');
    // 起動期讀的列：生效的是啟動那一份，不進表。
    for (const id of ['thread-title', 'live-model', 'browser-session']) {
      expect(rowOf(snapshot, id).live, id).toBeUndefined();
    }
    // 停用的列、設定驗不過掉了的列：這條 thread 沒掛上它們。
    expect(rowOf(snapshot, 'goal').live).toBeUndefined();
    expect(rowOf(snapshot, 'todo').live).toBeUndefined();
    // 掛上的列綁了。
    expect(rowOf(snapshot, 'echo').live?.[0]?.threads).toEqual(['ok']);

    await server.warmed(1);
    // 組裝失敗（紀錄壞了讀不起來）的 thread：沒有綁，檔也沒被它改。
    writeJournalText(h.dir, '{這不是 JSON\n');
    const before = h.text();
    expect(await say(server, 'broken')).toContain('這條 thread 建不起來');
    // 前台自己也會讀：問 broken 綁著哪幾列，以及 broken-2 的行程起不來之後重讀清單。都晚一點才做，所以等到第三條也被拒。
    for (const thread of ['broken-2', 'broken-3']) {
      expect(await say(server, thread)).toContain('下行被拒');
    }
    expect(h.text()).toBe(before);
    expect(h.text()).not.toContain('broken');
  });

  it('組裝時才掉的列（apply 拋）：這條 thread 不綁它，先前掛上的 thread 還握著舊版', async () => {
    const h = home();
    // 一顆假插件：設定沒有 `ok: true` 就在 `apply` 裡拋（同 `serve-thread-reread.test.ts` 的 probe）。
    const module = join(h.dir, 'probe.ts');
    writeFileSync(
      module,
      [
        'export default {',
        "  name: 'probe',",
        '  apply(_registry, config) {',
        "    if (config?.ok !== true) throw new Error('故意在 apply 裡壞掉');",
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    chmodSync(module, 0o600);
    const probe = (ok: boolean): string =>
      [
        '- insert:',
        '    - id: probe',
        "      name: './probe.ts'",
        '      config:',
        `        ok: ${String(ok)}`,
        '',
      ].join('\n');
    h.patch(probe(true));
    const server = await start(h.env);
    expect(await say(server, 't1')).toBeUndefined();
    expect(rowOf(await h.after('t1'), 'probe').live).toMatchObject([
      { current: true, threads: ['t1'] },
    ]);
    await server.warmed(1);

    h.patch(probe(false));
    // 這一條照樣建得起來（那一列可少掛），只是 probe 這一列在 `apply` 掉了。
    expect(await say(server, 't2')).toBeUndefined();
    const after = await h.after('t2');
    const live = rowOf(after, 'probe').live;
    expect(live?.flatMap((entry) => entry.threads)).toEqual(['t1']);
    expect(live?.[0]?.current).toBe(false);
    // 沒掉的列照綁。
    expect(rowOf(after, 'todo').live?.[0]?.threads).toEqual(['t1', 't2']);
  });

  it('停用之後開出下一條 thread：舊版沒有任何一版是 current，列得出還握著它的 thread（PM 審查第 3 項）', async () => {
    const h = home();
    for (const id of ['echo', 'goal']) {
      expect(await changePlugin({ op: 'enable', id }, { env: h.env })).toMatchObject({
        outcome: 'recorded',
      });
    }
    const server = await start(h.env, { journalOnly: true });
    expect(await say(server, 't1')).toBeUndefined();
    expect(rowOf(await h.after('t1'), 'todo').live).toMatchObject([
      { current: true, threads: ['t1'] },
    ]);
    await server.warmed(1);

    // 兩種「列不再掛上」：todo 是相容層的列、echo 是樹上的列，各停用一次。
    for (const id of ['todo', 'echo']) {
      expect(await changePlugin({ op: 'disable', id }, { env: h.env })).toMatchObject({
        outcome: 'recorded',
      });
    }
    expect(await say(server, 't2')).toBeUndefined();
    const snapshot = await h.after('t2');
    for (const id of ['todo', 'echo']) {
      const live = rowOf(snapshot, id).live;
      // t2 沒掛上這一列，所以沒有新的一版；t1 握著的那一版不是下一條新對話會拿到的。
      expect(live, id).toMatchObject([{ current: false, threads: ['t1'] }]);
      // docs/operations/plugins.md 的 jq：`select(.current | not) | .threads[]`。
      expect(
        live?.filter((entry) => !entry.current).flatMap((entry) => entry.threads),
        id,
      ).toEqual(['t1']);
    }
    // 沒停用的列不受影響。
    expect(rowOf(snapshot, 'goal').live?.[0]).toMatchObject({
      current: true,
      threads: ['t1', 't2'],
    });
  });

  it('設定值不進檔：版本是帶鍵雜湊，秘密字串找不到（驗收 E）', async () => {
    const h = home();
    const secret = 'secret-prefix-1442-9f3a';
    h.patch(['- id: echo', '  config:', `    prefix: '${secret}'`, ''].join('\n'));
    const server = await start(h.env);
    expect(await say(server, 'a')).toBeUndefined();
    await h.after('a');
    const text = h.text();
    expect(text).not.toContain(secret);
    const live = rowOf(JSON.parse(text) as PluginSnapshot, 'echo').live;
    expect(live?.[0]?.version).toMatch(/^hmac-sha256:[0-9a-f]{16}$/u);
    // 鍵的檔案是 serve 自己建的那一把（跟會話日誌 header 的 `configHash` 同一把）：
    // 版本就是「那一列宣告的簽章」用 `config-hash-key.json` 那把鍵算出來的帶鍵雜湊，換一把鍵就對不上。
    const key = await loadConfigHashKey({ env: h.env, cwd: process.cwd() });
    const loaded = await loadDefaultPlugins({ serve: true, env: h.env, warn: () => {} });
    const index = loaded.ids.indexOf('echo');
    const declared = loaded.entries[index]!;
    expect(live?.[0]?.version).toBe(
      hmacHashOf(declarationSignature('echo', declared.name, declared.config), key),
    );
    expect(live?.[0]?.version).not.toBe(
      hmacHashOf(
        declarationSignature('echo', declared.name, declared.config),
        Buffer.from('另一把鍵'),
      ),
    );
  });

  it('只看歷史、沒跑過一輪的 thread 也綁（驗收 F）', async () => {
    const h = home();
    const server = await start(h.env);
    const client = await serveClient(server);
    const events = await client.openEvents('only-read');
    defer(() => events.return?.(undefined));
    expect(rowOf(await h.after('only-read'), 'todo').live?.[0]?.threads).toEqual(['only-read']);
  });

  it('開機後、還沒組裝任何 thread：快照每一列都沒有 live，鍵與以前相同（驗收 G）', async () => {
    const h = home();
    await start(h.env, { journalOnly: true });
    const snapshot = h.snapshot();
    expect(snapshot.rows.length).toBeGreaterThan(40);
    for (const row of snapshot.rows) {
      expect(Object.keys(row).sort(), row.id).toEqual([
        'id',
        'module',
        'running',
        'saved',
        'sync',
        // 起 serve 的工具自己疊的那一層 `--patch` 指到它。
        ...(row.id === 'process-model' ? ['unaudited'] : []),
      ]);
    }
    expect(snapshot.layers?.overlays).toEqual([
      {
        file: expect.stringContaining(FIXTURE_PATCH_DIR_PREFIX) as string,
        rows: ['process-model'],
      },
    ]);
    expect(Object.keys(snapshot).sort()).toEqual([
      'generatedAt',
      'layers',
      'rows',
      'runningJournalSeq',
      'summary',
      'version',
    ]);
  });

  it('落盤關掉的啟動：不取鍵、不建鍵檔、快照照舊沒有 live', async () => {
    const h = home();
    h.patch('- id: session-persistence\n  disabled: true\n');
    const server = await start(h.env);
    expect(await say(server, 'a')).toBeUndefined();
    await server.warmed(1);
    expect(JSON.stringify(h.snapshot())).not.toContain('"live"');
    expect(() => readFileSync(join(h.dir, 'config-hash-key.json'))).toThrow();
  });
});

// ── 子代理只綁 root────────────────────────────────────────────────────────────

const markerOf = (body: Body): string => {
  const first = body.messages.find((message) => message.role === 'user');
  return /CHILD-[A-Z0-9]+/.exec(JSON.stringify(first?.content ?? ''))?.[0] ?? 'ROOT';
};

const subagentCall = (id: string, description: string, tool = 'subagent'): Reply => ({
  tools: [{ id, name: tool, args: { description, subagent_type: 'general-purpose' } }],
});

/** 標題這類不帶工具的呼叫回固定字串；root 在第一次派工，子代理一次就做完。 */
const script = (tool: string): Script => {
  const counters = new Map<string, number>();
  return (_index, body) => {
    if ((body.tools?.length ?? 0) === 0) return { content: '標題' };
    const mark = markerOf(body);
    const k = counters.get(mark) ?? 0;
    counters.set(mark, k + 1);
    if (mark === 'ROOT') return k === 0 ? subagentCall('call_sub', 'CHILD-LV 做完回報', tool) : {};
    return { content: '子任務完成。' };
  };
};

/**
 * alpha 底下子代理那一份的會話目錄名前綴：子代理的 id 是 `alpha/<runId>`，目錄名逐字編碼，所以以 `alpha/` 編出來的那一段開頭
 * （root 的目錄名是 `alpha` 編出來的，不含它）。
 */
const ALPHA_CHILD_PREFIX = sessionDirectoryName('alpha/');

describeShipped('子代理只綁 root（#1442 驗收 F2）', () => {
  /** 開著的時候對照快照列的 thread：行程收掉就不列了，所以在 driver 裡讀。 */
  async function run(tool: string, driver: (ctx: DriverCtx) => Promise<void>, patchExtra = '') {
    let live: string[] = [];
    const { logs } = await driveServes(
      (options) =>
        startShippedServe({
          ...options,
          env: { ...options.env, NVIDIA_API_KEY: 'nvapi-fake-for-live-versions' },
        }),
      async (ctx) => {
        await driver(ctx);
        await snapshotAfter(ctx.home, 'alpha');
        live = await liveThreadsOf(ctx.home);
      },
      script(tool),
      patchExtra,
    );
    // 日誌裡確實有子代理那一份，不然這條什麼也沒量到。
    expect(logs.some((log) => log.file.includes(ALPHA_CHILD_PREFIX))).toBe(true);
    return live;
  }

  it('背景子代理：派出去、跑完之後，`live` 裡只有 root 的 thread id', async () => {
    const live = await run('subagent', async (ctx) => {
      await ctx.client.runStart('alpha', '派一個子代理');
      // root 派工、收到「派出去了」、子代理做完被叫醒，各一次。
      const calls = { ROOT: 3, 'CHILD-LV': 1 };
      expect(await waitForMainCalls(ctx.bodies, calls, markerOf, 60_000)).toBe(true);
      await ctx.fold(idleWithContent);
    });
    expect(live).toEqual(['alpha']);
  });

  it('前景子代理（task，one-shot）：同樣只有 root', async () => {
    const live = await run(
      'task',
      async (ctx) => {
        await ctx.client.runStart('alpha', '派前景');
        await ctx.fold(aiDone(2));
      },
      [
        '- id: background-subagents',
        '  config:',
        '    backgroundMode: one-shot',
        '    maxActiveSubagents: 8',
      ].join('\n'),
    );
    expect(live).toEqual(['alpha']);
  });
});
