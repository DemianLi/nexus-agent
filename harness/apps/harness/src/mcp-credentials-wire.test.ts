/**
 * **MCP 設定以憑證名引用受管憑證檔**（[#1989](https://github.com/DemianLi/nexus-agent/issues/1989)）的接線：值從 harness 的憑證服務來，
 * 跟模型 key 同一條規則。plugin 那一側的機制（代入、prefix、失敗訊息）在 `harness/packages/nexus-plugin-mcp/src/credentials.test.ts`，池鍵在 `harness/packages/nexus-mcp-pool/src/pool.test.ts`。
 *
 * | 入口 | 量什麼 | 拿掉哪一處會紅 |
 * | --- | --- | --- |
 * | 組裝根（`createCliAgent`）＋ store 的憑證服務 | 夾具 server 的 `read_env` 讀到受管檔的值 | `assembly-root.ts` 交 `mcp:credentials` 那一格、`connection.ts` 的代入 |
 * | 同上，受管檔 0644、名字不存在 | 那一列沒有工具，警告指名憑證、不帶值 | `credentials.ts`（harness）`stored()` 的權限檢查 |
 * | 同上，帶池、受管值換了 | 下一條 thread 拿到新值（開著的照舊在 plugin 那一側量） | `pool.ts` 鍵裡的指紋 |
 * | `runCli`（沒帶 `--live`） | 啟動環境的值到得了子行程；受管檔的值到不了（不讀它） | `cli.ts` 交憑證服務那一格 |
 * | `runCli --dump-config` | 只有憑證名 | — |
 * | `runServe`（沒帶 `--live`） | 受管檔的值到得了子行程，server 日誌沒有值；受管檔 0644 時 serve 照樣起來、那一列連不上 | `serve-run.ts` 交憑證服務那一格 |
 *
 * **零憑證、零外部連線**：值是假的，server 是 stdio 子行程。
 */

import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import type { BaseMessage } from '@langchain/core/messages';
import type { PluginEntry } from '@nexus/core';
import { McpConnectionPool } from '@nexus/mcp-pool';
import type { McpPluginOptions } from '@nexus/plugin-mcp';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCliAgent } from './assembly-root.js';
import { mcpRows } from './mcp-rows.fixture.js';
import { runCli } from './cli.js';
import { CREDENTIALS_FILE, createCredentialService } from './credentials.js';
import { bodyLog, foldTurn, serveClient, shippedPlugins, withScriptedModel } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { processLaunchEnv } from './launch-env.js';
import { toAgentInvocation } from './messages.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedTurn } from './scripted-model.js';
import { scriptedPatchText } from './scripted-serve.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';

const FIXTURE_SERVER = fileURLToPath(
  new URL('../../../packages/nexus-plugin-mcp/src/fixture-server.ts', import.meta.url),
);

/** 兩個假值：前 6 個字元各自獨特，掃日誌時找片段。 */
const FROM_FILE = 'zq7file-managed-0123456789';
const FROM_ENV = 'zq7envr-process-0123456789';
const NAME = 'NEXUS_TEST_MCP_PAT';

const temporary: string[] = [];
let running: RunningServe | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  vi.unstubAllEnvs();
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-mcp-credentials-'));
  chmodSync(dir, 0o700);
  temporary.push(dir);
  return dir;
}

function managedFile(home: string, value: string, mode = 0o600): void {
  const file = join(home, CREDENTIALS_FILE);
  writeFileSync(file, `version: 1\nrefs:\n  ${NAME}: ${value}\n`, { mode });
  chmodSync(file, mode);
}

/** 一列 stdio MCP：`MCP_TOKEN` 引用 {@link NAME}。夾具只回資料，所以核准整台設 allow，這一輪不停下來問人。 */
const ROW: McpPluginOptions = {
  serverName: 'srv',
  connection: {
    transport: 'stdio',
    command: process.execPath,
    args: ['--import', 'tsx', FIXTURE_SERVER],
    env: { MCP_TOKEN: { credential: NAME } },
  },
  approval: { default: 'allow' },
};

/** 叫一次 `read_env` 再收尾的腳本。 */
const TURNS: readonly ScriptedTurn[] = [
  { content: '', toolCalls: [{ name: 'mcp__srv__read_env', args: { names: ['MCP_TOKEN'] } }] },
  { content: '好。' },
];

/** 模型收到的最後一則工具結果（`read_env` 的 JSON）。 */
function lastToolResult(prompts: readonly (readonly BaseMessage[])[]): string | undefined {
  return prompts
    .flat()
    .filter((message) => message.getType() === 'tool')
    .map((message) => message.text)
    .at(-1);
}

/** 走組裝根跑一輪，回模型收到的工具結果與這次組裝的警告。`launch` 是憑證服務看到的啟動環境。 */
async function assembleAndRun(
  home: string,
  session: { readonly mcpPool?: McpConnectionPool } = {},
  launch: NodeJS.ProcessEnv = {},
  row: McpPluginOptions = ROW,
): Promise<{ result: string | undefined; warnings: string[] }> {
  const credentials = createCredentialService({
    home,
    launchEnv: processLaunchEnv(launch),
    store: true,
    warn: () => {},
  });
  const plugins: PluginEntry[] = [
    ...withScriptedModel(await shippedPlugins(), TURNS),
    ...(await mcpRows(row)),
  ];
  const built = await createCliAgent(
    { live: false, credentials },
    plugins,
    home,
    session.mcpPool === undefined ? {} : { mcpPool: session.mcpPool },
  );
  // log 是產品預設，第一次 invoke 前要有日誌接著（#2814）。
  const detach = built.attachSession(built.sessions);
  try {
    await built.agent.invoke(toAgentInvocation('看一下'), {
      configurable: { thread_id: 'mcp-credentials' },
    });
    return {
      result: lastToolResult((built.model as ScriptedChatModel).prompts),
      warnings: built.warnings.map(({ message }) => message),
    };
  } finally {
    detach();
    await built.dispose();
  }
}

describe('組裝根交憑證服務（serve 的規則：受管檔最優先）', () => {
  it('子行程讀到受管檔的值；啟動環境同名也輪不到它', async () => {
    const home = scratch();
    managedFile(home, FROM_FILE);
    const { result } = await assembleAndRun(home, {}, { [NAME]: FROM_ENV });
    expect(result).toContain(`"MCP_TOKEN":"${FROM_FILE}"`);
  }, 60_000);

  it.each([
    ['受管檔 0644', 0o644, '讀不到'],
    ['名字不存在', undefined, '沒有值'],
  ] as const)(
    '%s：那一列沒有工具，警告指名憑證、不帶值',
    async (_, mode, reason) => {
      const home = scratch();
      if (mode !== undefined) managedFile(home, FROM_FILE, mode);
      const { result, warnings } = await assembleAndRun(home);
      expect(result).not.toContain(FROM_FILE);
      const warning = warnings.find((line) => line.includes('MCP 伺服器 "srv"'));
      expect(warning).toContain(`connection.env.MCP_TOKEN 引用的憑證 "${NAME}"`);
      expect(warning).toContain(reason);
      for (const line of warnings) expect(line).not.toContain(FROM_FILE.slice(0, 6));
    },
    60_000,
  );

  it('帶池、受管值換了：下一條 thread 拿到新值', async () => {
    const home = scratch();
    const pool = new McpConnectionPool({ log: () => {} });
    try {
      managedFile(home, FROM_FILE);
      expect((await assembleAndRun(home, { mcpPool: pool })).result).toContain(FROM_FILE);
      // 長度不同：受管檔的重讀看 stat 簽章（含大小），同一個 mtime 粒度裡寫入也看得出換了。
      managedFile(home, `${FROM_FILE}-rotated`);
      expect((await assembleAndRun(home, { mcpPool: pool })).result).toContain(
        `${FROM_FILE}-rotated`,
      );
    } finally {
      await pool.close();
    }
  }, 60_000);
});

describe('交給 MCP 之前先過值的檢查（#2667）', () => {
  /** 受管檔原文：值照 `text` 原樣寫進 YAML（可以是 `|` 區塊或雙引號跳脫）。 */
  function managedText(home: string, text: string): void {
    const file = join(home, CREDENTIALS_FILE);
    writeFileSync(file, `version: 1\nrefs:\n  ${NAME}: ${text}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }

  it('env：`|` 區塊值的尾端換行修掉，中間的空白與非 ASCII 字元照收', async () => {
    const home = scratch();
    managedText(home, `|\n    ${FROM_FILE} 密碼`);
    const { result } = await assembleAndRun(home);
    expect(result).toContain(`"MCP_TOKEN":"${FROM_FILE} 密碼"`);
  }, 60_000);

  it('env：只有空白的值拒絕，那一列沒有工具，警告指名憑證與來源層、不帶值', async () => {
    const home = scratch();
    managedText(home, '"   "');
    const { result, warnings } = await assembleAndRun(home);
    expect(result).not.toContain('"MCP_TOKEN"');
    const warning = warnings.find((line) => line.includes('MCP 伺服器 "srv"'));
    expect(warning).toContain(`connection.env.MCP_TOKEN 引用的憑證 "${NAME}"`);
    expect(warning).toContain('是空白的');
    expect(warning).toContain('受管憑證檔');
  }, 60_000);

  it('header：值裡有 CR LF，拒絕訊息不含值，請求根本沒送到 fetch', async () => {
    const home = scratch();
    managedText(home, `"${FROM_FILE}\\r\\nX-Injected: ${FROM_ENV}"`);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const { warnings } = await assembleAndRun(
        home,
        {},
        {},
        {
          serverName: 'srv',
          connection: {
            transport: 'http',
            url: 'http://127.0.0.1:9/mcp',
            headers: { Authorization: { credential: NAME, prefix: 'Bearer ' } },
          },
          approval: { default: 'allow' },
        },
      );
      const warning = warnings.find((line) => line.includes('MCP 伺服器 "srv"'));
      expect(warning).toContain(`connection.headers.Authorization 引用的憑證 "${NAME}"`);
      expect(warning).toContain('HTTP header 放不下的字元');
      for (const line of warnings) {
        expect(line).not.toContain(FROM_FILE.slice(0, 6));
        expect(line).not.toContain(FROM_ENV.slice(0, 6));
      }
      const toServer = fetchSpy.mock.calls.filter(([input]) =>
        String(input instanceof Request ? input.url : input).startsWith('http://127.0.0.1:9'),
      );
      expect(toServer).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  }, 60_000);
});

/** 一份 patch：腳本模型、一列引用憑證的 MCP。 */
function cliPatch(dir: string): string {
  const patch = join(dir, 'patch.yml');
  const row = JSON.stringify({ ...ROW, connection: { ...ROW.connection } });
  writeFileSync(
    patch,
    scriptedPatchText(
      TURNS,
      `- insert:\n    - id: mcp-srv\n      name: '@nexus/plugin-mcp'\n      config: ${row}\n`,
    ),
  );
  return patch;
}

async function cli(argv: string[], home: string) {
  const printed: string[] = [];
  const errors: string[] = [];
  await runCli({
    argv,
    env: { [HARNESS_HOME_ENV]: home },
    cwd: home,
    input: new PassThrough(),
    output: new PassThrough(),
    printer: { log: (line) => printed.push(line), error: (line) => errors.push(line) },
  });
  return { printed, errors };
}

/** home 底下每一份會話日誌接起來。 */
function sessionLogs(home: string): string {
  const root = join(home, 'sessions');
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');
}

describe('runCli（沒帶 --live）：不讀受管檔，從啟動環境解析', () => {
  it('啟動環境有值：子行程讀到它；受管檔那一份（0644 也一樣）不讀', async () => {
    const home = scratch();
    managedFile(home, FROM_FILE, 0o644);
    vi.stubEnv(NAME, FROM_ENV);
    const { errors } = await cli(['--patch', cliPatch(home), '看一下'], home);
    const logs = sessionLogs(home);
    expect(logs).toContain(`\\"MCP_TOKEN\\":\\"${FROM_ENV}\\"`);
    expect(logs).not.toContain(FROM_FILE);
    for (const line of errors) expect(line).not.toContain(FROM_ENV.slice(0, 6));
  }, 60_000);

  it('只有受管檔有值：那一列連不上，警告指名憑證、不帶值', async () => {
    const home = scratch();
    managedFile(home, FROM_FILE);
    const { errors } = await cli(['--patch', cliPatch(home), '看一下'], home);
    const warning = errors.find((line) => line.includes('MCP 伺服器 "srv"'));
    expect(warning).toContain(`引用的憑證 "${NAME}" 沒有值`);
    expect(sessionLogs(home)).not.toContain(FROM_FILE);
    for (const line of errors) expect(line).not.toContain(FROM_FILE.slice(0, 6));
  }, 60_000);

  it('--dump-config 只印憑證名', async () => {
    const home = scratch();
    managedFile(home, FROM_FILE);
    vi.stubEnv(NAME, FROM_ENV);
    const { printed } = await cli(['--dump-config', '--patch', cliPatch(home)], home);
    const dumped = printed.join('\n');
    expect(dumped).toContain(`credential: ${NAME}`);
    expect(dumped).not.toContain(FROM_FILE.slice(0, 6));
    expect(dumped).not.toContain(FROM_ENV.slice(0, 6));
  }, 60_000);
});

describe('runServe（沒帶 --live）：受管檔最優先，日誌只有名字', () => {
  async function serve(home: string, lines: string[]): Promise<RunningServe> {
    return (await runServe({
      argv: ['--port', '0', '--patch', cliPatch(home)],
      log: bodyLog(lines),
      env: { [HARNESS_HOME_ENV]: home },
      cwd: home,
    })) as RunningServe;
  }

  async function oneTurn(server: RunningServe): Promise<void> {
    const client = await serveClient(server);
    const events = await client.openEvents('t1');
    await client.runStart('t1', '看一下');
    await foldTurn(events);
    await events.return?.(undefined);
  }

  it('子行程讀到受管檔的值，啟動環境同名輪不到它；server 日誌找不到兩個值', async () => {
    const home = scratch();
    managedFile(home, FROM_FILE);
    vi.stubEnv(NAME, FROM_ENV);
    const lines: string[] = [];
    running = await serve(home, lines);
    await oneTurn(running);
    await running.close();
    running = undefined;

    expect(sessionLogs(home)).toContain(`\\"MCP_TOKEN\\":\\"${FROM_FILE}\\"`);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(FROM_FILE.slice(0, 6));
      expect(line).not.toContain(FROM_ENV.slice(0, 6));
    }
  }, 60_000);

  it('受管檔 0644：serve 照樣起來，那一列連不上，日誌指名憑證、不帶值', async () => {
    const home = scratch();
    managedFile(home, FROM_FILE, 0o644);
    const lines: string[] = [];
    running = await serve(home, lines);

    const warning = lines.find((line) => line.includes('MCP 伺服器 "srv"'));
    expect(warning).toContain(`connection.env.MCP_TOKEN 引用的憑證 "${NAME}" 讀不到`);
    for (const line of lines) expect(line).not.toContain(FROM_FILE.slice(0, 6));
  }, 60_000);
});
