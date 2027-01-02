/**
 * 試組掉在 `requires` 的列，依賴的列回來之後不必重啟也能回來：出貨的行程模式。
 *
 * 量具：B（`dep-b`）提供一個能力、在紀錄裡有自己的一筆遷移 `insert`，所以寫入口關得掉也開得回；A（`dep-a`）靠
 * `--patch` 覆蓋層插進來、需要那個能力。**A 自己在紀錄裡沒有任何一筆**，所以 A 的宣告從頭到尾沒變。
 *
 * **怎麼判斷 A 有沒有被試過**：A 的 `apply` 每跑一次就記一筆。相容層的 `requires` 檢查排在 `apply` 之後
 * （`harness/packages/nexus-core/src/load.ts`），所以「試一次」就是真的跑一次 `apply` 再撤掉。前台與每個對話行程各試組一次、
 * 各自記得掉了的列（docs/internals/process-model.md〈插件模組與試組〉），所以次數照行程分開看：第一、二個是前台與第一條對話的行程
 * （誰先跑不一定，都只有一次），之後照對話的先後，最後一個是還沒綁對話的預熱行程。整台只有一份記憶時的次數在 `serve-requires-retry.test.ts`。
 * 「這一條沒掛上」的日誌行（`[組裝] thread "<id>" 這一條沒掛上`）是組裝時掉了的證據；試了又沒有那一行，就是掛上了。
 */

import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { changePlugin } from './plugin-change.js';
import type { PluginChange } from './plugin-change.js';
import { journalPathOf, seedHomePatch } from './plugin-journal.fixture.js';
import { readJournal } from './plugin-journal.js';
import {
  applyCounter,
  bothWarned,
  describeShipped,
  startShippedServe,
} from './shipped-serve.fixture.js';
import type { ShippedServe } from './shipped-serve.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { sayOrError as say } from './serve-under-test.fixture.js';

const { tempDir } = useTempDirs();
let running: ShippedServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

const CAPABILITY = 'dep-cap';

interface Home {
  readonly env: NodeJS.ProcessEnv;
  readonly dir: string;
  readonly overlay: string;
  /** 這個檔在的時候，A 的 `apply` 就拋。 */
  readonly failing: string;
  /** A 的 `apply` 在每個行程各跑了幾次。 */
  attempts(): number[];
  change(change: PluginChange): Promise<number | undefined>;
}

function home(): Home {
  const dir = tempDir('nexus-requires-retry-');
  chmodSync(dir, 0o700);
  const counter = applyCounter(dir);
  const failing = join(dir, 'dep-a-fails');
  const write = (name: string, lines: string[]): string => {
    const file = join(dir, name);
    writeFileSync(file, `${lines.join('\n')}\n`);
    chmodSync(file, 0o600);
    return file;
  };
  write('dep-b.ts', [
    'export default {',
    "  name: 'dep-b',",
    `  apply(registry) { registry.capabilities.provide('${CAPABILITY}'); },`,
    '};',
  ]);
  write('dep-a.ts', [
    "import { appendFileSync, existsSync } from 'node:fs';",
    'export default {',
    "  name: 'dep-a',",
    `  requires: ['${CAPABILITY}'],`,
    '  apply() {',
    `    ${counter.statement}`,
    `    if (existsSync(${JSON.stringify(failing)})) throw new Error('故意在 dep-a 的 apply 裡壞掉');`,
    '  },',
    '};',
  ]);
  const overlay = write('dep-overlay.yml', [
    '- insert:',
    '    - id: dep-a',
    "      name: './dep-a.ts'",
  ]);
  seedHomePatch(dir, "- insert:\n    - id: dep-b\n      name: './dep-b.ts'\n");
  const env = { [HARNESS_HOME_ENV]: dir };
  return {
    env,
    dir,
    overlay,
    failing,
    attempts: () => counter.byProcess(),
    change: async (change) => (await changePlugin(change, { env })).record?.seq,
  };
}

async function start(h: Home, lines: string[]): Promise<ShippedServe> {
  const server = (await startShippedServe({
    argv: ['--port', '0', '--patch', h.overlay],
    log: (line) => lines.push(line),
    env: h.env,
  })) as ShippedServe;
  running = server;
  return server;
}

/** A 掉在 `requires` 的那一行。只找列名的話，`--patch` 覆蓋到哪幾列的那一行也有它，健康時照樣過。 */
const NO_PROVIDER = /dep-a（[^\n]*需要能力 "dep-cap"，沒有人提供/u;

/** 這一條 thread 組裝時 A 沒掛上的日誌行。 */
function assemblyDropLines(lines: readonly string[], thread: string): string[] {
  return lines.filter(
    (line) => line.includes(`thread "${thread}" 這一條沒掛上`) && line.includes('dep-a'),
  );
}

function journalOps(dir: string): string[] {
  return (readJournal(journalPathOf(dir))?.records ?? []).map((entry) => entry.op);
}

/** 收掉 serve：這之後日誌與紀錄都到齊了，「沒有多出來」才說得準。 */
async function stop(): Promise<void> {
  await running?.close();
  running = undefined;
}

describeShipped('per-thread：試組掉在 requires 的列，依賴的列回來後不必重啟（#1426）', () => {
  it('A 重現、B 回來：B 一開始就關著，打開它之後的下一條 thread，A 試一次、掛上', async () => {
    const h = home();
    // B 在啟動之前就關著（seq 2）；A 的宣告從頭到尾沒變。
    expect(await h.change({ op: 'disable', id: 'dep-b' })).toBe(2);
    const lines: string[] = [];
    const server = await start(h, lines);
    // 啟動試組：A 試了一次、掉在 requires。
    expect(h.attempts()).toEqual([1, 1]);
    await bothWarned(lines, NO_PROVIDER);
    expect(await say(server, 'a')).toBeUndefined();
    await server.warmed(1);
    // 沒有新的寫入：不重試。
    expect(h.attempts()).toEqual([1, 1, 1]);

    // 用寫入口打開 B（seq 3），開一條新的 thread。
    expect(await h.change({ op: 'enable', id: 'dep-b' })).toBe(3);
    expect(await say(server, 'b')).toBeUndefined();
    // A 回來了：b 的行程重試了一次。
    expect(h.attempts().slice(0, 3)).toEqual([1, 1, 2]);
    // 之後的 thread 照常掛它：不再是「已知掉了」。
    expect(await say(server, 'c')).toBeUndefined();
    await stop();
    expect(assemblyDropLines(lines, 'b')).toEqual([]);
    expect(assemblyDropLines(lines, 'c')).toEqual([]);
    // 紀錄裡沒有被多記一筆 failed：A 這一路沒有「新掉」。
    expect(journalOps(h.dir)).not.toContain('failed');
  });

  it('C 不每條重試：B 關著、沒有新的寫入，連開三條 thread，A 只在啟動試組那一次被試過', async () => {
    const h = home();
    expect(await h.change({ op: 'disable', id: 'dep-b' })).toBe(2);
    const lines: string[] = [];
    const server = await start(h, lines);
    await bothWarned(lines, NO_PROVIDER);
    expect(h.attempts()).toEqual([1, 1]);
    for (const thread of ['t1', 't2', 't3']) {
      expect(await say(server, thread)).toBeUndefined();
    }
    await server.warmed(3);
    expect(h.attempts()).toEqual([1, 1, 1, 1, 1]);
    await stop();
    // 日誌只印啟動試組那一次，三條 thread 各自都沒有「沒掛上」的行。
    for (const thread of ['t1', 't2', 't3']) expect(assemblyDropLines(lines, thread)).toEqual([]);
  });

  it('D 不相干的寫入只多試一次：B 還關著，改一筆別的列，下一條 thread A 試一次、又掉；再開一條不再試', async () => {
    const h = home();
    expect(await h.change({ op: 'disable', id: 'dep-b' })).toBe(2);
    const lines: string[] = [];
    const server = await start(h, lines);
    expect(await say(server, 'a')).toBeUndefined();
    await server.warmed(1);
    expect(h.attempts()).toEqual([1, 1, 1]);

    // 一筆不相干的、被接受的改動（seq 3）。
    expect(await h.change({ op: 'disable', id: 'skills' })).toBe(3);
    expect(await say(server, 'b')).toBeUndefined();
    await server.warmed(2);
    expect(h.attempts()).toEqual([1, 1, 2, 1]);

    // 再開一條：它的行程在那一筆之後才試組，不再試。
    expect(await say(server, 'c')).toBeUndefined();
    await server.warmed(3);
    expect(h.attempts()).toEqual([1, 1, 2, 1, 1]);
    await stop();
    expect(assemblyDropLines(lines, 'b')).toHaveLength(1);
    expect(assemblyDropLines(lines, 'c')).toEqual([]);
    // 重試又掉不算「新掉」（它啟動時就掉了）：不另外記 failed。
    expect(journalOps(h.dir)).not.toContain('failed');
  });

  it('E 其他階段不變：試組掉在 apply 的列，有新的寫入也不重試（照 #1405 Q2）', async () => {
    const h = home();
    writeFileSync(h.failing, '');
    const lines: string[] = [];
    // B 開著：A 的 requires 過得了，掉的原因是 apply。
    const server = await start(h, lines);
    await bothWarned(lines, /dep-a（[^\n]*故意在 dep-a 的 apply 裡壞掉/u);
    expect(h.attempts()).toEqual([1, 1]);
    expect(await say(server, 'a')).toBeUndefined();
    await server.warmed(1);
    expect(h.attempts()).toEqual([1, 1, 1]);

    expect(await h.change({ op: 'disable', id: 'skills' })).toBe(2);
    expect(await say(server, 'b')).toBeUndefined();
    expect(await say(server, 'c')).toBeUndefined();
    await server.warmed(3);
    // 紀錄有了新的被接受的改動，A 掉在 apply：不重試。
    expect(h.attempts()).toEqual([1, 1, 1, 1, 1]);
    await stop();
    expect(assemblyDropLines(lines, 'b')).toEqual([]);
  });
});
