/**
 * 主機端寫入口的命令列：輸出、命令參數不收設定值、輸出不印設定值，以及驗不過時非零結束、告訴人記了哪一筆。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { journalPathOf, seedHomePatch } from './plugin-journal.fixture.js';
import { readJournal } from './plugin-journal.js';
import { runPluginCli } from './plugin-cli.js';
import { defaultSources, loadPluginConfig } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { buildPluginSnapshot, pluginSnapshotPath } from './plugin-snapshot.js';
import type { SnapshotSource } from './plugin-snapshot.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

function home(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = temps.tempDir('nexus-plugin-cli-', { mode: 0o700 });
  return { dir, env: { [HARNESS_HOME_ENV]: dir, SUDO_USER: 'alice' } };
}

async function run(
  argv: string[],
  env: NodeJS.ProcessEnv,
  stdin?: string,
): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runPluginCli({
    argv,
    env,
    ...(stdin !== undefined && { stdin: () => stdin }),
    printer: { log: (line) => out.push(line), error: (line) => err.push(line) },
  });
  return { code, out, err };
}

const TAKEOVER = '要重啟 serve 才會連到自己的網址';

describe('輸出', () => {
  it('停用：印紀錄檔的完整路徑、序號、操作者（sudo 前的標自報）、改了哪些欄位、什麼時候生效', async () => {
    const { dir, env } = home();
    const { code, out } = await run(['disable', 'todo'], env);
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain(journalPathOf(dir));
    expect(text).toContain('第 1 筆');
    expect(text).toContain('disable');
    expect(text).toContain('sudo 前自報為 alice');
    expect(text).toContain('不是身分認證');
    expect(text).toContain('改了：disabled');
    expect(text).toContain('新對話生效');
  });

  it('起動期讀的列：回報待重啟', async () => {
    const { env } = home();
    const secret = 'secret-9f3a1c';
    const { code, out, err } = await run(
      ['config', 'set', 'thread-title', '--file', '-'],
      env,
      `maxWords: 3\nmaxBytes: 40\n`,
    );
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('待重啟');
    expect(out.join('\n')).toContain('改了：maxTitleBytes、maxWords');
    expect([...out, ...err].join('\n')).not.toContain(secret);
  });

  it('沒有 plugin-snapshot.json：警告但不擋，結束碼 0', async () => {
    const { env } = home();
    const { code, err } = await run(['enable', 'todo'], env);
    expect(code).toBe(0);
    expect(err.join('\n')).toContain('plugin-snapshot.json');
  });
});

describe('命令參數不收設定值（加 6）', () => {
  it('多給的位置參數：拒絕、不寫、用法錯的結束碼 2', async () => {
    const { dir, env } = home();
    const { code, err } = await run(['config', 'set', 'todo', '{"a":1}'], env);
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('不收');
    expect(() => readFileSync(journalPathOf(dir))).toThrow();
  });

  it('--config／--value 這種把值放在命令列上的旗標：不認得', async () => {
    const { env } = home();
    for (const flag of ['--config', '--value', '--set']) {
      const { code, err } = await run(['config', 'set', 'todo', flag, '{"a":1}'], env);
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('命令參數不收設定值');
    }
  });

  it('config set 沒給 --file：拒絕', async () => {
    const { env } = home();
    const { code } = await run(['config', 'set', 'todo'], env);
    expect(code).toBe(2);
  });

  it('--file 給檔案路徑：照樣讀得到；不是一張表的拒絕', async () => {
    const { dir, env } = home();
    const file = join(dir, 'new-config.yml');
    writeFileSync(file, '{"allowParallelInProgress": false}\n');
    expect((await run(['config', 'set', 'todo', '--file', file], env)).code).toBe(0);
    expect((await run(['config', 'set', 'todo', '--file', '-'], env, '- 1\n- 2\n')).code).toBe(2);
    expect((await run(['config', 'set', 'todo', '--file', join(dir, 'nope.yml')], env)).code).toBe(
      2,
    );
  });
});

describe('輸出與紀錄日誌不印設定值（加 7）', () => {
  it('成功與拒絕的輸出都沒有那份設定的值，只有欄位名', async () => {
    const { env } = home();
    const secret = 'sk-live-0123456789abcdef';
    const set = await run(
      ['config', 'set', 'live-model', '--file', '-'],
      env,
      `baseUrl: https://${secret}.example.invalid/v1\n`,
    );
    expect(set.code).toBe(0);
    expect([...set.out, ...set.err].join('\n')).not.toContain(secret);
    expect(set.out.join('\n')).toContain('baseUrl');

    const bad = await run(
      ['config', 'set', 'todo', '--file', '-'],
      env,
      `allowParallelInProgress: ${secret}\n`,
    );
    expect(bad.code).toBe(1);
    expect([...bad.out, ...bad.err].join('\n')).not.toContain(secret);
  });
});

describe('--workspace（#2073）', () => {
  it('帶到寫入前的試掛：要它才起得來的列，沒帶拒收、帶了照收；空字串是用法錯', async () => {
    const { dir, env } = home();
    writeFileSync(
      join(dir, 'ws-probe.ts'),
      "export default { name: 'ws-probe', apply(registry) { if (registry.services.get('workspaceRoot') === undefined) throw new Error('要 --workspace'); } };\n",
      { mode: 0o600 },
    );
    seedHomePatch(
      dir,
      "- insert:\n    - id: ws-probe\n      name: './ws-probe.ts'\n      config:\n        n: 1\n",
    );
    const config = JSON.stringify({ n: 2 });
    const without = await run(['config', 'set', 'ws-probe', '--file', '-'], env, config);
    expect(without.code).not.toBe(0);
    expect(without.err.join('\n')).toContain('要 --workspace');

    const workspace = temps.tempDir('nexus-plugin-cli-ws-');
    const withFlag = await run(
      ['config', 'set', 'ws-probe', '--file', '-', '--workspace', workspace],
      env,
      config,
    );
    expect(withFlag.code).toBe(0);

    expect((await run(['disable', 'todo', '--workspace', ''], env)).code).toBe(2);
  });
});

describe('驗不過', () => {
  it('不存在的 id、必掛的列：非零結束、訊息指名原因，告訴人紀錄多了哪一筆 rejected（#1414）', async () => {
    const { dir, env } = home();
    await run(['disable', 'skills'], env);
    const ids = ['no-such-row', 'browser-session', 'approval-gate'];
    for (const [index, id] of ids.entries()) {
      const { code, err } = await run(['disable', id], env);
      expect(code).toBe(1);
      const text = err.join('\n');
      expect(text).toContain('拒絕');
      expect(text).toContain(`第 ${String(index + 2)} 筆 rejected`);
      expect(text).not.toContain('紀錄沒有動');
    }
    const records = readJournal(journalPathOf(dir))?.records ?? [];
    expect(records.map((entry) => entry.op)).toEqual([
      'disable',
      'rejected',
      'rejected',
      'rejected',
    ]);
  });

  it('還沒形成一筆變更的錯（參數、--file 讀不到、不是一張表）與沒有改變任何東西：紀錄逐位元組不變（#1414 驗收 B）', async () => {
    const { dir, env } = home();
    await run(['disable', 'skills'], env);
    const before = readFileSync(journalPathOf(dir));
    expect((await run(['disable'], env)).code).toBe(2);
    expect((await run(['frobnicate'], env)).code).toBe(2);
    expect((await run(['config', 'set', 'todo'], env)).code).toBe(2);
    expect((await run(['config', 'set', 'todo', '--file', join(dir, 'nope.yml')], env)).code).toBe(
      2,
    );
    expect((await run(['config', 'set', 'todo', '--file', '-'], env, '- 1\n- 2\n')).code).toBe(2);
    const noop = await run(['disable', 'skills'], env);
    expect(noop.code).toBe(0);
    expect(noop.out.join('\n')).toContain('沒有寫入');
    expect(readFileSync(journalPathOf(dir)).equals(before)).toBe(true);
  });

  it('--help 與不認得的命令', async () => {
    const { env } = home();
    expect((await run(['--help'], env)).code).toBe(0);
    expect((await run(['frobnicate'], env)).code).toBe(2);
  });
});

describe('--patch 與工作區（#2162）', () => {
  it('在工作區裡：不寫紀錄，也不試掛', async () => {
    const { dir, env } = home();
    const workspace = temps.tempDir('nexus-2162-ws-');
    const patch = join(workspace, 'p.yml');
    writeFileSync(patch, '[]\n');
    const { code, err } = await run(
      ['disable', 'todo', '--workspace', workspace, '--patch', patch],
      env,
    );
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('不能在 --workspace 底下');
    expect(existsSync(join(dir, 'plugin-journal.jsonl'))).toBe(false);
  });
});

describe('MCP 列的生效時機（#4181）', () => {
  const MCP_ROW = [
    '- insert:',
    '    - id: mcp',
    "      name: '@nexus/plugin-mcp'",
    "      config: { serverName: notes, connection: { transport: http, url: 'http://127.0.0.1:1/a' } }",
    '',
  ].join('\n');
  const NEW_CONFIG = `serverName: notes\nconnection: { transport: http, url: 'http://127.0.0.1:1/b' }\n`;
  const COMPOSITION = '組合模式下 MCP 只照 serve 啟動時的名單連';

  /** 依序做 `disable`、`enable`、`config set`、`config reset`，回每一步的「生效」那一行。 */
  async function effects(patch?: string): Promise<string[]> {
    const { dir, env } = home();
    seedHomePatch(dir, MCP_ROW);
    const flags: string[] = [];
    if (patch !== undefined) {
      const file = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
      writeFileSync(file, patch);
      flags.push('--patch', file);
    }
    const lines: string[] = [];
    for (const argv of [
      ['disable', 'mcp'],
      ['enable', 'mcp'],
      ['config', 'set', 'mcp', '--file', '-'],
      ['config', 'reset', 'mcp'],
    ]) {
      const { code, out, err } = await run([...argv, ...flags], env, NEW_CONFIG);
      expect(code, err.join('\n')).toBe(0);
      expect([...out, ...err].join('\n')).not.toContain('127.0.0.1');
      lines.push(out.find((line) => line.startsWith('  生效：')) ?? '');
    }
    return lines;
  }

  const NEXT = '  生效：新對話生效（下一條 thread 起）；開著的對話不變';

  it('出貨設定開著組合模式：停用是新對話生效，啟用、改設定、恢復要重啟並講明照設定判斷', async () => {
    const [disabled, ...rest] = await effects();
    expect(disabled).toBe(NEXT);
    for (const line of rest) {
      expect(line).toContain(COMPOSITION);
      expect(line).toContain('--process-model');
      expect(line).not.toContain('新對話生效');
    }
  });

  it.each([
    ['composition 關著', 'mode: per-thread'],
    ['single', 'mode: single\n    composition: true'],
    // 寫壞時 serve 起不來；這裡當組合模式沒開。
    ['那一列寫壞', 'mode: bogus\n    composition: true'],
  ])('--patch 把組合模式關掉（%s）：四種都是新對話生效', async (_name, config) => {
    expect(await effects(`- id: process-model\n  config:\n    ${config}\n`)).toEqual(
      Array<string>(4).fill(NEXT),
    );
  });

  const twinRow = (serverName: string): string =>
    MCP_ROW.replace('id: mcp', 'id: mcp2')
      .replace('serverName: notes', `serverName: ${serverName}`)
      .replace('- insert:\n', '');
  const thirdRow = twinRow('notes').replace('id: mcp2', 'id: mcp3');

  async function disableFirst(rows: string, patch?: string): Promise<string> {
    const { dir, env } = home();
    seedHomePatch(dir, rows);
    const flags: string[] = [];
    if (patch !== undefined) {
      const file = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
      writeFileSync(file, patch);
      flags.push('--patch', file);
    }
    const { code, out, err } = await run(['disable', 'mcp', ...flags], env);
    expect(code, err.join('\n')).toBe(0);
    const text = [...out, ...err].join('\n');
    expect(text).not.toContain('127.0.0.1');
    return text;
  }

  it('停用同名的第一列：講另一列要重啟才會連到自己的網址', async () => {
    const text = await disableFirst(MCP_ROW + twinRow('notes'));
    expect(text).toContain(TAKEOVER);
    expect(text).toContain('"mcp2" 與停用的');
  });

  it('三列同名連停兩列：講的是啟動時收的不是接手那一列的話', async () => {
    const { dir, env } = home();
    seedHomePatch(dir, MCP_ROW + twinRow('notes') + thirdRow);
    await run(['disable', 'mcp'], env);
    const { out, err } = await run(['disable', 'mcp2'], env);
    const text = [...out, ...err].join('\n');
    expect(text).toContain('啟動時收的不是 "mcp3" 的話');
    expect(text).toContain(TAKEOVER);
  });

  it('接手的列沒寫 id：警告用模組名稱呼它', async () => {
    const text = await disableFirst(
      MCP_ROW + twinRow('notes').replace('- id: mcp2\n      name', '- name'),
    );
    expect(text).toContain('"@nexus/plugin-mcp" 與停用的 "mcp"');
    expect(text).toContain('啟動時收的不是 "@nexus/plugin-mcp" 的話');
    expect(text).not.toContain('undefined');
  });

  it('改掉第一列的 serverName 讓另一列接手：沒有停用任何列，不印接手的警告', async () => {
    const { dir, env } = home();
    seedHomePatch(dir, MCP_ROW + twinRow('notes'));
    const { code, out, err } = await run(
      ['config', 'set', 'mcp', '--file', '-'],
      env,
      NEW_CONFIG.replace('serverName: notes', 'serverName: other'),
    );
    expect(code, err.join('\n')).toBe(0);
    expect([...out, ...err].join('\n')).not.toContain(TAKEOVER);
  });

  it.each<[string, string, string?]>([
    ['沒有同名的列', MCP_ROW + twinRow('other')],
    ['composition 關著', MCP_ROW + twinRow('notes'), 'mode: per-thread'],
  ])('停用第一列，%s：不提重啟', async (_name, rows, config) => {
    const patch =
      config === undefined ? undefined : `- id: process-model\n  config:\n    ${config}\n`;
    expect(await disableFirst(rows, patch)).not.toContain(TAKEOVER);
  });

  it('組合模式開著，不是 MCP 的列改設定照舊是新對話生效', async () => {
    const { env } = home();
    const { code, out } = await run(
      ['config', 'set', 'todo', '--file', '-'],
      env,
      'allowParallelInProgress: false\n',
    );
    expect(code).toBe(0);
    expect(out).toContain(NEXT);
  });

  it('組合模式開著，啟用被 --patch 蓋掉的 MCP 列：講被蓋掉，不講要重啟', async () => {
    const { dir, env } = home();
    seedHomePatch(dir, MCP_ROW);
    const file = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
    writeFileSync(file, '- id: mcp\n  disabled: true\n');
    const { out } = await run(['enable', 'mcp', '--patch', file], env);
    expect(out).toContain('  生效：被 --patch 蓋掉：紀錄已寫入，但清單上的效果不變');
  });

  it('設定關著、--patch 打開：照開著講', async () => {
    const { dir, env } = home();
    seedHomePatch(dir, `${MCP_ROW}- id: process-model\n  config:\n    mode: single\n`);
    const file = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
    writeFileSync(
      file,
      '- id: process-model\n  config:\n    mode: per-thread\n    composition: true\n',
    );
    const { out } = await run(
      ['config', 'set', 'mcp', '--file', '-', '--patch', file],
      env,
      NEW_CONFIG,
    );
    expect(out.join('\n')).toContain(COMPOSITION);
  });
});

describe('process-model 待重啟時 MCP 列的生效時機（#4672）', () => {
  const MCP_ROW = [
    '- insert:',
    '    - id: mcp',
    "      name: '@nexus/plugin-mcp'",
    "      config: { serverName: notes, connection: { transport: http, url: 'http://127.0.0.1:1/a' } }",
    '',
  ].join('\n');
  const MCP_B = `serverName: notes\nconnection: { transport: http, url: 'http://127.0.0.1:1/b' }\n`;
  const ON = 'mode: per-thread\ncomposition: true\n';
  const OFF = 'mode: per-thread\ncomposition: false\n';
  const SINGLE = 'mode: single\ncomposition: true\n';
  const PENDING = '已儲存，何時生效要看對照快照';

  const load = (env: NodeJS.ProcessEnv) => loadPluginConfig(defaultSources({ serve: true, env }));
  const sourceOf = (loaded: LoadedPluginConfig): SnapshotSource => ({
    ...loaded,
    drops: loaded.dropped,
  });

  /** serve 寫對照快照的那一刻：`running` 是它啟動時讀的，已儲存的是現在磁碟上的。 */
  async function publish(env: NodeJS.ProcessEnv, running: LoadedPluginConfig): Promise<void> {
    const snapshot = buildPluginSnapshot({
      running: sourceOf(running),
      saved: sourceOf(await load(env)),
      generatedAt: new Date(),
    });
    writeFileSync(pluginSnapshotPath(env), JSON.stringify(snapshot));
  }

  async function set(env: NodeJS.ProcessEnv, id: string, config: string): Promise<string> {
    const { code, out, err } = await run(['config', 'set', id, '--file', '-'], env, config);
    expect(code, err.join('\n')).toBe(0);
    expect([...out, ...err].join('\n')).not.toContain('127.0.0.1');
    return out.find((line) => line.startsWith('  生效：')) ?? '';
  }

  const TWIN = MCP_ROW.replace('- insert:\n', '').replace('id: mcp', 'id: mcp2');

  /** serve 照 `started` 起來、寫了第一份快照。 */
  async function serving(started: string, rows: string = MCP_ROW) {
    const { dir, env } = home();
    seedHomePatch(dir, rows);
    if (started !== ON) await set(env, 'process-model', started);
    const running = await load(env);
    await publish(env, running);
    return { env, running };
  }

  it.each([
    ['組合模式跑著、改成 single', ON, SINGLE],
    ['組合模式關著跑、打開 composition', OFF, ON],
  ])('%s：開新對話前後都講要看對照快照', async (_name, started, saved) => {
    const { env, running } = await serving(started);
    await set(env, 'process-model', saved);
    expect(await set(env, 'mcp', MCP_B)).toContain(PENDING);
    await publish(env, running);
    const { code, out } = await run(['config', 'reset', 'mcp'], env);
    expect(code).toBe(0);
    expect(out.join('\n')).toContain(PENDING);
    // 停用在哪個模式都是新對話生效；沒有同名的列接手，不多講看快照。
    const disabled = await run(['disable', 'mcp'], env);
    const text = [...disabled.out, ...disabled.err].join('\n');
    expect(text).toContain('新對話生效');
    expect(text).not.toContain(PENDING);
  });

  it.each([
    ['組合模式跑著、改成 single', ON, SINGLE],
    ['組合模式跑著、關掉 composition', ON, OFF],
    ['組合模式關著跑、打開 composition', OFF, ON],
  ])('停用同名的第一列，%s：接手警告換成看對照快照', async (_name, started, saved) => {
    const { env } = await serving(started, MCP_ROW + TWIN);
    await set(env, 'process-model', saved);
    const { code, out, err } = await run(['disable', 'mcp'], env);
    expect(code, err.join('\n')).toBe(0);
    const text = [...out, ...err].join('\n');
    expect(text).toContain(`"mcp2" 接手。${PENDING}`);
    expect(text).not.toContain(TAKEOVER);
    expect(text).not.toContain('127.0.0.1');
  });

  it('待重啟時接手的列沒寫 id：用模組名稱呼它', async () => {
    const { env } = await serving(ON, MCP_ROW + TWIN.replace('- id: mcp2\n      name', '- name'));
    await set(env, 'process-model', OFF);
    const { out, err } = await run(['disable', 'mcp'], env);
    expect([...out, ...err].join('\n')).toContain(`"@nexus/plugin-mcp" 接手。${PENDING}`);
  });

  it('停用時帶的 --patch 蓋住 process-model：紀錄改了沒有效果，不講看快照', async () => {
    const { env } = await serving(ON, MCP_ROW + TWIN);
    await set(env, 'process-model', SINGLE);
    const patch = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
    writeFileSync(patch, PIN);
    const { code, out, err } = await run(['disable', 'mcp', '--patch', patch], env);
    expect(code, err.join('\n')).toBe(0);
    const text = [...out, ...err].join('\n');
    expect(text).not.toContain(PENDING);
    expect(text).not.toContain(TAKEOVER);
  });

  it.each<[string, string, boolean]>([
    ['組合模式開著', ON, true],
    ['組合模式關著', OFF, false],
  ])('停用同名的第一列，%s、重啟過：接手警告照舊', async (_name, started, warned) => {
    const { env } = await serving(started, MCP_ROW + TWIN);
    const { out, err } = await run(['disable', 'mcp'], env);
    const text = [...out, ...err].join('\n');
    expect(text.includes(TAKEOVER)).toBe(warned);
    expect(text).not.toContain(PENDING);
  });

  it.each([
    ['組合模式開著', ON, '組合模式下 MCP 只照 serve 啟動時的名單連'],
    ['組合模式關著', OFF, '新對話生效'],
  ])('%s、重啟過：照舊', async (_name, started, expected) => {
    const { env } = await serving(started);
    expect(await set(env, 'mcp', MCP_B)).toContain(expected);
  });

  it('process-model 改了又改回來、serve 沒開過新對話：照舊', async () => {
    const { env } = await serving(OFF);
    await set(env, 'process-model', ON);
    await set(env, 'process-model', OFF);
    expect(await set(env, 'mcp', MCP_B)).toContain('新對話生效');
  });

  it.each([
    ['組合模式開著起', ON, SINGLE],
    ['組合模式關著起', OFF, ON],
  ])('%s、改了開過對話又改回來：照舊', async (_name, started, changed) => {
    const { env, running } = await serving(started);
    await set(env, 'process-model', changed);
    await publish(env, running);
    await set(env, 'process-model', started);
    expect(await set(env, 'mcp', MCP_B)).not.toContain(PENDING);
  });

  it('停用 process-model 又啟用：照舊；只停用：要看快照', async () => {
    const { env } = await serving(OFF);
    expect((await run(['disable', 'process-model'], env)).code).toBe(0);
    expect(await set(env, 'mcp', MCP_B)).toContain(PENDING);
    expect((await run(['enable', 'process-model'], env)).code).toBe(0);
    expect((await run(['config', 'reset', 'mcp'], env)).out.join('\n')).toContain('新對話生效');
  });

  it('--patch 檔改了 process-model、serve 開過新對話：要看快照，之後無關的紀錄不改變這一點', async () => {
    // 啟動前紀錄就有 process-model 那一筆。
    const { env, running } = await serving(OFF);
    const patch = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
    writeFileSync(patch, '- id: process-model\n  config:\n    mode: single\n');
    const loaded = await loadPluginConfig(defaultSources({ serve: true, env, patches: [patch] }));
    const snapshot = buildPluginSnapshot({
      running: sourceOf(running),
      saved: sourceOf(loaded),
      generatedAt: new Date(),
    });
    writeFileSync(pluginSnapshotPath(env), JSON.stringify(snapshot));
    const rejected = await run(
      ['config', 'set', 'process-model', '--file', '-'],
      env,
      'mode: bogus\n',
    );
    expect(rejected.code).toBe(1);
    await set(env, 'todo', 'allowParallelInProgress: false\n');
    expect(await set(env, 'mcp', MCP_B)).toContain(PENDING);
  });

  it('快照讀不懂：照舊，不拋錯', async () => {
    const { env } = await serving(OFF);
    await set(env, 'process-model', ON);
    writeFileSync(pluginSnapshotPath(env), '{"rows":');
    expect(await set(env, 'mcp', MCP_B)).toContain('組合模式下 MCP 只照 serve 啟動時的名單連');
  });

  it('待重啟時：不是 MCP 的列照舊；被 --patch 蓋掉的 MCP 列講被蓋掉', async () => {
    const { env } = await serving(OFF);
    await set(env, 'process-model', ON);
    expect(await set(env, 'todo', 'allowParallelInProgress: false\n')).toContain('新對話生效');
    expect((await run(['disable', 'mcp'], env)).code).toBe(0);
    const patch = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
    writeFileSync(patch, '- id: mcp\n  disabled: true\n');
    const { out } = await run(['enable', 'mcp', '--patch', patch], env);
    expect(out.join('\n')).toContain('被 --patch 蓋掉');
  });

  const PIN = '- id: process-model\n  config:\n    mode: per-thread\n    composition: false\n';

  it.each([
    ['開過新對話', true],
    ['還沒開新對話', false],
  ])('--patch 蓋住 process-model，紀錄改了沒有效果（%s）：照舊', async (_name, opened) => {
    const { dir, env } = home();
    seedHomePatch(dir, MCP_ROW);
    const patch = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
    writeFileSync(patch, PIN);
    const pinned = () => loadPluginConfig(defaultSources({ serve: true, env, patches: [patch] }));
    const running = await pinned();
    const snapshot = async () =>
      writeFileSync(
        pluginSnapshotPath(env),
        JSON.stringify(
          buildPluginSnapshot({
            running: sourceOf(running),
            saved: sourceOf(await pinned()),
            generatedAt: new Date(),
          }),
        ),
      );
    await snapshot();
    await set(env, 'process-model', SINGLE);
    if (opened) await snapshot();
    const { out } = await run(
      ['config', 'set', 'mcp', '--file', '-', '--patch', patch],
      env,
      MCP_B,
    );
    expect(out.join('\n')).not.toContain(PENDING);
  });

  /** 舊版 serve 寫的快照沒有 `runningJournalSeq`。 */
  function dropRunningSeq(env: NodeJS.ProcessEnv): void {
    const snapshot = JSON.parse(readFileSync(pluginSnapshotPath(env), 'utf8')) as object;
    writeFileSync(
      pluginSnapshotPath(env),
      JSON.stringify({ ...snapshot, runningJournalSeq: undefined }),
    );
  }

  it('舊快照、沒有待重啟的改動：照舊', async () => {
    const { env } = await serving(OFF);
    dropRunningSeq(env);
    expect(await set(env, 'mcp', MCP_B)).toContain('新對話生效');
  });

  it('舊快照、改了開過新對話：要看快照', async () => {
    const { env, running } = await serving(OFF);
    await set(env, 'process-model', ON);
    await publish(env, running);
    dropRunningSeq(env);
    expect(await set(env, 'mcp', MCP_B)).toContain(PENDING);
  });

  it('啟動時紀錄是空的，改了開過新對話又改回來：照舊', async () => {
    const { dir, env } = home();
    const running = await load(env);
    seedHomePatch(dir, MCP_ROW);
    await set(env, 'process-model', SINGLE);
    await publish(env, running);
    expect((await run(['config', 'reset', 'process-model'], env)).code).toBe(0);
    expect(await set(env, 'mcp', MCP_B)).toContain('組合模式下');
  });

  it('舊快照、之後恢復成出貨值還沒開新對話：要看快照', async () => {
    const { env } = await serving(OFF);
    dropRunningSeq(env);
    expect((await run(['config', 'reset', 'process-model'], env)).code).toBe(0);
    expect(await set(env, 'mcp', MCP_B)).toContain(PENDING);
  });

  it('舊快照待重啟、之後又改了一次還沒開新對話：要看快照', async () => {
    const { env, running } = await serving(ON);
    await set(env, 'process-model', SINGLE);
    await publish(env, running);
    dropRunningSeq(env);
    await set(env, 'process-model', OFF);
    expect(await set(env, 'mcp', MCP_B)).toContain(PENDING);
  });

  it('舊快照待重啟（恢復成出貨值、開過新對話）：要看快照，不講成確定的待重啟', async () => {
    const { env, running } = await serving(OFF);
    expect((await run(['config', 'reset', 'process-model'], env)).code).toBe(0);
    await publish(env, running);
    dropRunningSeq(env);
    expect(await set(env, 'mcp', MCP_B)).toContain(PENDING);
  });

  it.each([
    ['紀錄改了又改回來、沒開新對話', false],
    ['紀錄改了開過新對話、又改回來，指令帶同一個 --patch', true],
  ])('--patch 檔改了 process-model（快照 restart），%s：要看快照', async (_name, opened) => {
    const { env, running } = await serving(ON);
    const patch = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
    writeFileSync(patch, PIN);
    const snapshot = async () =>
      writeFileSync(
        pluginSnapshotPath(env),
        JSON.stringify(
          buildPluginSnapshot({
            running: sourceOf(running),
            saved: sourceOf(
              await loadPluginConfig(defaultSources({ serve: true, env, patches: [patch] })),
            ),
            generatedAt: new Date(),
          }),
        ),
      );
    await snapshot();
    await set(env, 'process-model', SINGLE);
    if (opened) await snapshot();
    expect((await run(['config', 'reset', 'process-model'], env)).code).toBe(0);
    const flags = opened ? ['--patch', patch] : [];
    const { out } = await run(['config', 'set', 'mcp', '--file', '-', ...flags], env, MCP_B);
    expect(out.join('\n')).toContain(PENDING);
  });

  it.each([
    [
      '釘 config、紀錄停用',
      ON,
      '- id: process-model\n  config:\n    mode: per-thread\n    composition: true\n',
      ['disable', 'process-model'],
      undefined,
    ],
    [
      '只寫 disabled: false、紀錄改 config',
      OFF,
      '- id: process-model\n  disabled: false\n',
      ['config', 'set', 'process-model', '--file', '-'],
      ON,
    ],
  ])('--patch 只蓋住一部分：%s', async (_name, started, text, change, stdin) => {
    const { dir, env } = home();
    seedHomePatch(dir, MCP_ROW);
    if (started !== ON) await set(env, 'process-model', started);
    const patch = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
    writeFileSync(patch, text);
    const running = await loadPluginConfig(defaultSources({ serve: true, env, patches: [patch] }));
    const snapshot = buildPluginSnapshot({
      running: sourceOf(running),
      saved: sourceOf(running),
      generatedAt: new Date(),
    });
    writeFileSync(pluginSnapshotPath(env), JSON.stringify(snapshot));
    expect((await run([...change, '--patch', patch], env, stdin)).code).toBe(0);
    const { out } = await run(
      ['config', 'set', 'mcp', '--file', '-', '--patch', patch],
      env,
      MCP_B,
    );
    expect(out.join('\n')).toContain(PENDING);
  });

  const BOOL = [true, false];
  const CELLS = BOOL.flatMap((restart) =>
    BOOL.flatMap((changed) =>
      BOOL.flatMap((hasRunning) =>
        BOOL.map((patched) => ({ restart, changed, hasRunning, patched })),
      ),
    ),
  );

  it.each(CELLS)(
    '逐格：restart=$restart changed=$changed hasRunning=$hasRunning patched=$patched',
    async ({ restart, changed, hasRunning, patched }) => {
      const { dir, env } = await serving(OFF).then(({ env }) => ({
        env,
        dir: env[HARNESS_HOME_ENV]!,
      }));
      const seen = readJournal(journalPathOf(dir))!.records.at(-1)!.seq;
      writeFileSync(
        pluginSnapshotPath(env),
        JSON.stringify({
          rows: [{ id: 'process-model', sync: restart ? 'restart' : 'same' }],
          layers: { journal: { lastSeq: seen } },
          ...(hasRunning && { runningJournalSeq: seen }),
        }),
      );
      if (changed) await set(env, 'process-model', ON);
      const patch = join(temps.tempDir('nexus-plugin-cli-patch-'), 'p.yml');
      writeFileSync(patch, PIN);
      const flags = patched ? ['--patch', patch] : [];
      const { out } = await run(['config', 'set', 'mcp', '--file', '-', ...flags], env, MCP_B);
      const pending = patched || !changed ? restart : true;
      expect(out.join('\n').includes(PENDING)).toBe(pending);
    },
  );
});
