/**
 * echo 在 Cordis 樹上，走 serve 的真路徑（[#1416](https://github.com/DemianLi/nexus-agent/issues/1416) PR 2 review ①）：
 * 出貨的行程模式加真的 wire client，驗收 E、F、C 各一組。`echo-on-tree.test.ts` 量的是組裝那一層；這裡量的是「從啟動試組、
 * 每條 thread 重讀清單到模型實際叫得到工具」整條線。
 *
 * 「這一條 thread 有沒有 echo」看的是線上那一輪：出貨清單的腳本假模型第一輪就呼叫 `echo`
 * （`message: 'CLI 接線測試'`），所以工具卡的結果文字就是 `<前綴>：CLI 接線測試`；沒有 echo 時那張卡是失敗的。
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolEntry } from '@nexus/wire';
import { afterEach, expect, it } from 'vitest';

import { echoScriptPatchText, foldTurn, serveClient } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { changePlugin } from './plugin-change.js';
import { shippedConfigPath } from './plugin-config.js';
import { installTreeListing } from './install-tree.fixture.js';
import { appendRaw, readJournalText, seedHomePatch } from './plugin-journal.fixture.js';
import { bothWarned, describeShipped, startShippedServe } from './shipped-serve.fixture.js';
import type { ShippedServe } from './shipped-serve.fixture.js';

const temporary: string[] = [];
let running: ShippedServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-serve-echo-tree-'));
  chmodSync(dir, 0o700);
  temporary.push(dir);
  return { dir, env: { [HARNESS_HOME_ENV]: dir } };
}

async function enableEcho(env: NodeJS.ProcessEnv): Promise<void> {
  expect(await changePlugin({ op: 'enable', id: 'echo' }, { env })).toMatchObject({
    outcome: 'recorded',
  });
}

async function start(
  env: NodeJS.ProcessEnv,
  lines: string[] = [],
  extra: readonly string[] = [],
): Promise<ShippedServe> {
  const scriptDir = mkdtempSync(join(tmpdir(), 'nexus-serve-echo-script-'));
  chmodSync(scriptDir, 0o700);
  temporary.push(scriptDir);
  const script = join(scriptDir, 'echo-script.patch.yml');
  writeFileSync(script, echoScriptPatchText(), { mode: 0o600 });
  const server = (await startShippedServe({
    argv: ['--port', '0', '--patch', script, ...extra],
    log: (line) => lines.push(line),
    env,
  })) as ShippedServe;
  running = server;
  return server;
}

interface EchoOutcome {
  /** 建不起來的錯誤訊息。 */
  readonly error?: string;
  /** 那一輪裡 `echo` 的工具卡；這條 thread 沒有 echo 時是失敗的那一張，或根本沒有。 */
  readonly card?: ToolEntry;
}

/** 開一條 thread、說一句（讓它組裝並跑第一輪）、回 echo 那張卡。 */
async function openAndSay(server: ShippedServe, thread: string): Promise<EchoOutcome> {
  const client = await serveClient(server);
  const events = await client.openEvents(thread).catch((error: unknown) => error as Error);
  if (events instanceof Error) return { error: events.message };
  try {
    const started = await client.runStart(thread, '說點什麼');
    if (started.type === 'error') return { error: started.message };
    const state = await foldTurn(events);
    const card = state.entries.find(
      (entry): entry is ToolEntry => entry.kind === 'tool' && entry.name === 'echo',
    );
    return card === undefined ? {} : { card };
  } finally {
    await events.return?.(undefined);
  }
}

/** echo 在這條 thread 上叫得到：卡成功、文字是 `<前綴>：CLI 接線測試`。 */
const echoed = (outcome: EchoOutcome): string | undefined =>
  outcome.card?.status === 'done' ? outcome.card.text : undefined;

/** thread 開得起來、答得完，只是沒有 echo；光看叫不到 echo，開不起來也會過。 */
async function openedWithoutEcho(server: ShippedServe, thread: string): Promise<boolean> {
  const outcome = await openAndSay(server, thread);
  return outcome.error === undefined && echoed(outcome) === undefined;
}

const journalLines = (dir: string): number =>
  readJournalText(dir).split('\n').filter(Boolean).length;

describeShipped('E：寫入口停用 echo，serve 的下一條 thread 沒有它，啟用就回來', () => {
  it('紀錄 +1 行、出貨檔位元組不變；寫入之後立刻開的 thread 就看到新狀態', async () => {
    const { dir, env } = home();

    await enableEcho(env);
    const shipped = readFileSync(shippedConfigPath(), 'utf8');
    const installBefore = installTreeListing();
    const server = await start(env);
    expect(echoed(await openAndSay(server, 'a'))).toBe('回聲：CLI 接線測試');
    const before = journalLines(dir);

    expect(await changePlugin({ op: 'disable', id: 'echo' }, { env })).toMatchObject({
      outcome: 'recorded',
      effect: 'next-thread',
    });
    expect(journalLines(dir)).toBe(before + 1);
    const off = await openAndSay(server, 'b');
    expect(off.error).toBeUndefined();
    expect(echoed(off)).toBeUndefined();

    await enableEcho(env);
    expect(echoed(await openAndSay(server, 'c'))).toBe('回聲：CLI 接線測試');
    expect(readFileSync(shippedConfigPath(), 'utf8')).toBe(shipped);
    // 安裝樹沒有多出任何檔：serve 起來、跑了三條 thread，Loader 也沒有在裡面建 `.cordis/`。
    expect(installTreeListing()).toEqual(installBefore);
  });
});

describeShipped('F：改前綴，serve 的下一條 thread 是新值', () => {
  it('改了就是新值、還原就回舊值；寫入之後立刻開的 thread 就看到', async () => {
    const { env } = home();

    await enableEcho(env);
    const server = await start(env);
    expect(echoed(await openAndSay(server, 'a'))).toBe('回聲：CLI 接線測試');
    await changePlugin({ op: 'config-set', id: 'echo', config: { prefix: '聽到了' } }, { env });
    expect(echoed(await openAndSay(server, 'b'))).toBe('聽到了：CLI 接線測試');
    await changePlugin({ op: 'config-reset', id: 'echo' }, { env });
    expect(echoed(await openAndSay(server, 'c'))).toBe('回聲：CLI 接線測試');
  });
});

describeShipped('C：echo 在啟動試組就掉了', () => {
  it('設定驗不過：不重試的那一列，用寫入口改回合法值後下一條 thread 重試、echo 回來，樹上那一列不會回不來', async () => {
    const { dir, env } = home();

    await enableEcho(env);
    // 寫入口不會放行這個值；驗證之後才壞掉的設定（手動改了紀錄、或下一版收緊了格式）用 raw 造。
    await appendRaw(dir, {
      op: 'config-set',
      id: 'echo',
      name: '@nexus/plugin-echo',
      before: null,
      after: { prefix: 123 },
    });
    const lines: string[] = [];
    const server = await start(env, lines);
    // 啟動時就掉了：可少掛，所以 serve 照常起來，警告指名那一列與原因。
    await bothWarned(lines, /echo（@nexus\/plugin-echo）設定驗不過/u);
    const dropped = await openAndSay(server, 'a');
    expect(dropped.error).toBeUndefined();
    expect(echoed(dropped)).toBeUndefined();
    // 同一個宣告第二條 thread 也不重試（#1405 Q2）：還是沒有。
    expect(await openedWithoutEcho(server, 'a2')).toBe(true);

    const fixed = await changePlugin(
      { op: 'config-set', id: 'echo', config: { prefix: '好了' } },
      { env },
    );
    expect(fixed).toMatchObject({ outcome: 'recorded' });
    // 宣告變了，下一條 thread 重試，echo 回來。
    expect(echoed(await openAndSay(server, 'b'))).toBe('好了：CLI 接線測試');

    // 樹上那一列沒有卡在「被 patch 停用」的狀態：之後的停用、啟用、改設定照常來回。
    await changePlugin({ op: 'config-set', id: 'echo', config: { prefix: '再改' } }, { env });
    expect(echoed(await openAndSay(server, 'c'))).toBe('再改：CLI 接線測試');
    await changePlugin({ op: 'disable', id: 'echo' }, { env });
    expect(await openedWithoutEcho(server, 'd')).toBe(true);
    await enableEcho(env);
    expect(echoed(await openAndSay(server, 'e'))).toBe('再改：CLI 接線測試');
  });

  it('設定改回「原來的」宣告（還原成繼承值）也能重試：紀錄裡的覆蓋拿掉後 echo 回來', async () => {
    const { dir, env } = home();

    await enableEcho(env);
    await appendRaw(dir, {
      op: 'config-set',
      id: 'echo',
      name: '@nexus/plugin-echo',
      before: null,
      after: { prefix: 123 },
    });
    const server = await start(env);
    expect(await openedWithoutEcho(server, 'a')).toBe(true);
    await changePlugin({ op: 'config-reset', id: 'echo' }, { env });
    expect(echoed(await openAndSay(server, 'b'))).toBe('回聲：CLI 接線測試');
  });

  it('試組在 apply 掉了（設定驗得過）：不重試，寫入口改了宣告後下一條 thread 重試、echo 回來', async () => {
    const { dir, env } = home();
    // 對話行程寫不到 home 那一層，見證檔放在它寫得到的 `cache/`。
    const cache = join(dir, 'cache');
    mkdirSync(cache, { mode: 0o700 });
    const witness = join(cache, 'applied.txt');
    const module = join(dir, 'flaky-echo.mjs');
    writeFileSync(
      module,
      `import { appendFileSync } from 'node:fs';
import * as real from ${JSON.stringify(import.meta.resolve('@nexus/plugin-echo'))};
export const { manifest } = real;
export function apply(handles, config, signal) {
  appendFileSync(${JSON.stringify(witness)}, process.pid + ' ' + config.prefix + '\\n');
  if (config.prefix === '壞') throw new Error('故意在 apply 裡壞掉');
  return real.apply(handles, config, signal);
}
`,
      { mode: 0o600 },
    );
    chmodSync(module, 0o600);
    // patch 改不了一列的 `name`（對不上就跳過），所以停用出貨的 echo、插一列同形的 `echo-flaky` 頂替。
    // 走家目錄的 patch（寫入口認得的那一份），不用 `--patch`：寫入口看不到命令列的 overlay。
    seedHomePatch(
      dir,
      `- id: echo\n  disabled: true\n- insert:\n    - id: echo-flaky\n      name: 'file://${module}'\n      config:\n        prefix: 壞\n`,
    );
    const applied = (): string[] =>
      existsSync(witness) ? readFileSync(witness, 'utf8').split('\n').filter(Boolean) : [];

    const server = await start(env);
    expect(echoed(await openAndSay(server, 'a'))).toBeUndefined();
    expect(echoed(await openAndSay(server, 'a2'))).toBeUndefined();
    await server.warmed(2);
    // 出貨版這兩條 thread 連開都開不起來（#4819），所以上面兩句看不出有沒有重試，要看次數。
    // 前台與 a、a2 的對話行程各試一次：之後讀清單都沒有再試（#1405 Q2）。預熱的那一個要綁上對話才試。
    const pids = applied().map((line) => line.split(' ')[0]);
    expect(pids).toHaveLength(3);
    expect(new Set(pids).size).toBe(3);
    expect(applied().every((line) => line.endsWith(' 壞'))).toBe(true);

    expect(
      await changePlugin(
        { op: 'config-set', id: 'echo-flaky', config: { prefix: '好了' } },
        { env },
      ),
    ).toMatchObject({ outcome: 'recorded' });
    expect(echoed(await openAndSay(server, 'b'))).toBe('好了：CLI 接線測試');
    expect(applied().map((line) => line.split(' ')[1])).toContain('好了');

    // 樹上那一列沒有卡在停用：之後改設定與停用、啟用照常來回。
    await changePlugin({ op: 'config-set', id: 'echo-flaky', config: { prefix: '再改' } }, { env });
    expect(echoed(await openAndSay(server, 'c'))).toBe('再改：CLI 接線測試');
    await changePlugin({ op: 'disable', id: 'echo-flaky' }, { env });
    expect(await openedWithoutEcho(server, 'd')).toBe(true);
    await changePlugin({ op: 'enable', id: 'echo-flaky' }, { env });
    expect(echoed(await openAndSay(server, 'e'))).toBe('再改：CLI 接線測試');
  });

  it('契約不相容：那一列在啟動就掉在 requires，日誌指名原因，echo 與 serve 其餘照常', async () => {
    const { dir, env } = home();

    await enableEcho(env);
    // 一列要 `tools ^3.0.0` 的函式插件，插在出貨的 cordis.yml 旁（`--patch` 的 insert）。Include 讀的是出貨檔，
    // 所以這一列走的是「上不了樹」那條路（`cordis.yml` 沒有它）；契約不相容的那一條由 `echo-on-tree-edges.test.ts`
    // 用暫存的出貨檔量，這裡量的是 serve 把這一類的掉列講出來、不拖累其餘的列。
    const module = join(dir, 'needs-v3.mjs');
    writeFileSync(
      module,
      `import { z } from ${JSON.stringify(import.meta.resolve('zod'))};
export const name = 'needs-v3';
export const inject = { tools: { range: '^3.0.0' } };
export const Config = z.strictObject({});
export const manifest = { id: 'needs-v3', version: '1.0.0', owner: 't', provides: [], consumes: [{ token: 'tools', range: '^3.0.0' }], config: Config, reload: { code: 'restart', config: 'next-thread' }, capabilities: [] };
export function apply() {}
`,
      { mode: 0o600 },
    );
    chmodSync(module, 0o600);
    const patch = join(dir, 'overlay.yml');
    writeFileSync(patch, `- insert:\n    - id: needs-v3\n      name: '${module}'\n`, {
      mode: 0o600,
    });
    chmodSync(patch, 0o600);
    const lines: string[] = [];
    const server = await start(env, lines, ['--patch', patch]);
    const text = lines.join('\n');
    expect(text).toMatch(/needs-v3（[^\n]*要的服務 tools 是 \^3\.0\.0/u);
    expect(echoed(await openAndSay(server, 'a'))).toBe('回聲：CLI 接線測試');
  });
});
