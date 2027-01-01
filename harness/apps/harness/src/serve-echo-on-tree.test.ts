/**
 * 一列在試組的 `apply` 掉了就不重試，改了宣告才重試、回得來：行程內的單一 server，`apply` 次數是整台合計。出貨模式的那一份在
 * `per-thread.integration.serve-echo-on-tree.test.ts`：那裡前台與每個對話行程各試一次，而且內核整份退回，改好之前的 thread 開不起來。
 *
 * 「這一條 thread 有沒有 echo」看的是線上那一輪：腳本假模型第一輪就呼叫 `echo`（`message: 'CLI 接線測試'`），
 * 所以工具卡的結果文字就是 `<前綴>：CLI 接線測試`；沒有 echo 時那張卡是失敗的。
 */

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolEntry } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { echoScriptPatchText, foldTurn, serveClient } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { changePlugin } from './plugin-change.js';
import { seedHomePatch } from './plugin-journal.fixture.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';

const temporary: string[] = [];
let running: RunningServe | undefined;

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

async function start(
  env: NodeJS.ProcessEnv,
  lines: string[] = [],
  extra: readonly string[] = [],
): Promise<RunningServe> {
  const scriptDir = mkdtempSync(join(tmpdir(), 'nexus-serve-echo-script-'));
  chmodSync(scriptDir, 0o700);
  temporary.push(scriptDir);
  const script = join(scriptDir, 'echo-script.patch.yml');
  writeFileSync(script, echoScriptPatchText(), { mode: 0o600 });
  const server = (await runServe({
    argv: ['--port', '0', '--patch', script, ...extra],
    log: (line) => lines.push(line),
    env,
  })) as RunningServe;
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
async function openAndSay(server: RunningServe, thread: string): Promise<EchoOutcome> {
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

describe('C：echo 在啟動試組就掉了', () => {
  it('試組在 apply 掉了（設定驗得過）：不重試，寫入口改了宣告後下一條 thread 重試、echo 回來', async () => {
    const { dir, env } = home();
    const witness = join(dir, 'applied.txt');
    const module = join(dir, 'flaky-echo.mjs');
    writeFileSync(
      module,
      `import { appendFileSync } from 'node:fs';
import * as real from ${JSON.stringify(import.meta.resolve('@nexus/plugin-echo'))};
export const { manifest } = real;
export function apply(handles, config, signal) {
  appendFileSync(${JSON.stringify(witness)}, config.prefix + '\\n');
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
    expect(applied()).toEqual(['壞']);
    expect(echoed(await openAndSay(server, 'a'))).toBeUndefined();
    expect(echoed(await openAndSay(server, 'a2'))).toBeUndefined();
    // 兩條 thread 都沒有重新 apply 那一列：不重試（#1405 Q2）。
    expect(applied()).toEqual(['壞']);

    expect(
      await changePlugin(
        { op: 'config-set', id: 'echo-flaky', config: { prefix: '好了' } },
        { env },
      ),
    ).toMatchObject({ outcome: 'recorded' });
    expect(echoed(await openAndSay(server, 'b'))).toBe('好了：CLI 接線測試');
    expect(applied().at(-1)).toBe('好了');

    // 樹上那一列沒有卡在停用：之後改設定與停用、啟用照常來回。
    await changePlugin({ op: 'config-set', id: 'echo-flaky', config: { prefix: '再改' } }, { env });
    expect(echoed(await openAndSay(server, 'c'))).toBe('再改：CLI 接線測試');
    await changePlugin({ op: 'disable', id: 'echo-flaky' }, { env });
    expect(echoed(await openAndSay(server, 'd'))).toBeUndefined();
    await changePlugin({ op: 'enable', id: 'echo-flaky' }, { env });
    expect(echoed(await openAndSay(server, 'e'))).toBe('再改：CLI 接線測試');
  }, 120000);
});
