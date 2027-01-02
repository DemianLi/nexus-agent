/**
 * 插件自己停用了自己，寫進變更紀錄、止住閃動：出貨的行程模式。各項驗收的對照見 `self-disable-journal.test.ts`。
 *
 * 量具：一顆函式插件，`apply` 裡記一次、`ctx.fiber.dispose()`。只有前台有 Cordis 樹，所以停用與那一筆 `self-disabled` 都出在前台；
 * 對話行程的葉子掛不了這種插件，把同一列判成掛不上、另記一筆 `failed`，「沒有 `failed`」那一句因此只在 `self-disable-journal.test.ts`。
 *
 * 寫入口的試掛在這裡換成不掛：它在測試行程裡跑 `apply`，會算進同一個計數。
 */

import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { changePlugin } from './plugin-change.js';
import type { PluginChange } from './plugin-change.js';
import { journalPathOf, seedHomePatch } from './plugin-journal.fixture.js';
import { readJournal } from './plugin-journal.js';
import type { JournalRecord } from './plugin-journal.js';
import { sayOrError as say } from './serve-under-test.fixture.js';
import {
  applyCounter,
  describeShipped,
  snapshotAfter,
  startShippedServe,
} from './shipped-serve.fixture.js';
import type { ShippedServe } from './shipped-serve.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const { tempDir } = useTempDirs();
let running: ShippedServe | undefined;

afterEach(stop);

async function stop(): Promise<void> {
  await running?.close();
  running = undefined;
}

interface Home {
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;
  change(change: PluginChange): Promise<number | undefined>;
}

function home(): Home {
  const dir = tempDir('nexus-self-disable-');
  chmodSync(dir, 0o700);
  const env = { [HARNESS_HOME_ENV]: dir };
  return {
    dir,
    env,
    change: async (change) =>
      (await changePlugin(change, { env, trial: async () => [] })).record?.seq,
  };
}

/** 一個 harness home，裡面有一顆自己停用自己的函式插件（`quitter`），寫進紀錄當成 `insert` 的列。 */
function quitterHome(): Home & {
  readonly module: string;
  /** `apply` 跑過幾次，所有行程合計。 */
  applied(): number;
} {
  const h = home();
  const counter = applyCounter(h.dir);
  const module = join(h.dir, 'quitter.mjs');
  writeFileSync(
    module,
    `import { appendFileSync } from 'node:fs';
import { z } from ${JSON.stringify(import.meta.resolve('zod'))};
export const name = 'quitter';
export const inject = { tools: { range: '^2.0.0' } };
export const Config = z.strictObject({ n: z.number().optional() });
export const manifest = {
  id: 'quitter', version: '1.0.0', owner: 't',
  provides: [], consumes: [{ token: 'tools', range: '^2.0.0' }],
  config: Config, reload: { code: 'restart', config: 'next-thread' }, capabilities: [],
};
export function apply(ctx) {
  ${counter.statement}
  ctx.fiber.dispose();
}
`,
    { mode: 0o600 },
  );
  chmodSync(module, 0o600);
  seedHomePatch(h.dir, `- insert:\n    - id: quitter\n      name: 'file://${module}'\n`);
  return { ...h, module, applied: () => counter.byProcess().reduce((sum, n) => sum + n, 0) };
}

async function start(env: NodeJS.ProcessEnv, lines: string[] = []): Promise<ShippedServe> {
  const server = (await startShippedServe({
    argv: ['--port', '0'],
    log: (line) => lines.push(line),
    env,
  })) as ShippedServe;
  running = server;
  return server;
}

type SelfDisabled = Extract<JournalRecord, { op: 'self-disabled' }>;

function selfDisabledOf(dir: string): SelfDisabled[] {
  return (readJournal(journalPathOf(dir))?.records ?? []).filter(
    (entry): entry is SelfDisabled => entry.op === 'self-disabled',
  );
}

/** 等到紀錄裡有 `count` 筆 `self-disabled`。 */
async function untilSelfDisabled(dir: string, count: number): Promise<void> {
  await expect.poll(() => selfDisabledOf(dir).length, { timeout: 10_000 }).toBe(count);
}

describeShipped('自我停用只記一筆、只掛一次（驗收 A、B）', () => {
  it('開三條 thread：apply 只跑一次；紀錄多一筆 self-disabled（id、name、actor serve）；快照判成 disabled', async () => {
    const h = quitterHome();
    const lines: string[] = [];
    const server = await start(h.env, lines);
    // 啟動那一刻樹上掛了一次，插件自己停用。
    expect(h.applied()).toBe(1);
    for (const thread of ['a', 'b', 'c']) expect(await say(server, thread)).toBeUndefined();
    expect(h.applied()).toBe(1);

    await untilSelfDisabled(h.dir, 1);
    expect(await say(server, 'd')).toBeUndefined();
    const row = (await snapshotAfter(h.dir, 'd')).rows.find((entry) => entry.id === 'quitter');
    expect(row?.running.state).toBe('disabled');
    expect(row?.saved.state).toBe('disabled');
    await stop();
    // 再開幾條也不會多記。
    const records = selfDisabledOf(h.dir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      op: 'self-disabled',
      seq: 2,
      id: 'quitter',
      name: `file://${h.module}`,
      actor: { kind: 'serve' },
    });
    expect(lines.some((line) => line.includes('quitter') && line.includes('這一列沒掛上'))).toBe(
      false,
    );
  });
});

describeShipped('宣告改了才重試（驗收 C）', () => {
  it('改它自己的設定：下一條 thread 重掛、又停用，再記一筆；改別的列不會讓它重試', async () => {
    const h = quitterHome();
    const server = await start(h.env);
    expect(await say(server, 'warm')).toBeUndefined();
    await server.warmed(1);
    expect(h.applied()).toBe(1);
    await untilSelfDisabled(h.dir, 1);

    // 改**樹上別的列**（echo）：宣告沒變的 quitter 不重掛（#1424 補件）。
    expect(
      await h.change({ op: 'config-set', id: 'echo', config: { prefix: 'other' } }),
    ).toBeGreaterThan(1);
    expect(await say(server, 'other-row')).toBeUndefined();
    await snapshotAfter(h.dir, 'other-row');
    await server.warmed(2);
    expect(h.applied()).toBe(1);
    expect(selfDisabledOf(h.dir)).toHaveLength(1);

    // 改它自己的設定：宣告變了，重試一次。
    await h.change({ op: 'config-set', id: 'quitter', config: { n: 1 } });
    expect(await say(server, 'own-row')).toBeUndefined();
    await untilSelfDisabled(h.dir, 2);
    expect(h.applied()).toBe(2);
    // 重試完又穩住了：再開不會再掛。
    expect(await say(server, 'after-retry')).toBeUndefined();
    await snapshotAfter(h.dir, 'after-retry');
    await stop();
    expect(h.applied()).toBe(2);
    expect(selfDisabledOf(h.dir)).toHaveLength(2);
  });
});

describeShipped('重啟之後那一列重新試一次（驗收 D）', () => {
  it('重啟：apply 又跑一次、又自己停用，記一筆新的', async () => {
    const h = quitterHome();
    const first = await start(h.env);
    expect(await say(first, 'a')).toBeUndefined();
    await untilSelfDisabled(h.dir, 1);
    await stop();

    const second = await start(h.env);
    expect(h.applied()).toBe(2);
    expect(await say(second, 'b')).toBeUndefined();
    await untilSelfDisabled(h.dir, 2);
    expect(h.applied()).toBe(2);
  });
});

describeShipped('關機不誤寫（驗收 E）', () => {
  it('serve 正常關機：紀錄逐位元組不變', async () => {
    const h = quitterHome();
    const server = await start(h.env);
    expect(await say(server, 'a')).toBeUndefined();
    await untilSelfDisabled(h.dir, 1);
    // 對話行程判成掛不上的那一筆也到了，關機前就沒有還沒寫的。
    await expect
      .poll(() => readJournal(journalPathOf(h.dir))?.records.map(({ op }) => op), {
        timeout: 10_000,
      })
      .toContain('failed');
    await server.warmed(1);
    const before = readFileSync(journalPathOf(h.dir));
    await stop();
    expect(readFileSync(journalPathOf(h.dir)).equals(before)).toBe(true);
  });
});

describeShipped('只有自己停用才有事件（驗收 H）', () => {
  it('寫入口的 disable（樹上的 echo）：不產生 self-disabled；紀錄與快照的存檔那一側都是 disabled', async () => {
    const h = home();
    expect(await h.change({ op: 'enable', id: 'echo' })).toBeGreaterThan(0);
    const server = await start(h.env);
    const echoAfter = async (thread: string) =>
      (await snapshotAfter(h.dir, thread)).rows.find((entry) => entry.id === 'echo');

    expect(await say(server, 'a')).toBeUndefined();
    expect((await echoAfter('a'))?.saved.state).toBe('mounted');
    await server.warmed(1);
    await h.change({ op: 'disable', id: 'echo' });
    expect(await say(server, 'b')).toBeUndefined();
    // 動作真的生效：存檔那一側是 disabled（running 是啟動時試組的結果，重啟才換——快照語意）。
    const row = await echoAfter('b');
    expect(row?.saved.state).toBe('disabled');
    expect(row?.running.state).toBe('mounted');
    await stop();
    expect(selfDisabledOf(h.dir)).toEqual([]);
  });
});
