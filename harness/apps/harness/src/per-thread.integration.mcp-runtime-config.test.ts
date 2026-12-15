/**
 * per-thread 執行期改一列 MCP 的設定，新對話連到哪一份（[#4160](https://github.com/DemianLi/nexus-agent/issues/4160)）：
 * 真的監督行程起 serve，第一條 thread 叫一次工具，變更紀錄把那一列的網址從 A 改到 B，再開一條新 thread 叫一次，看哪台收到 `tools/call`。
 *
 * 只在 Linux 跑，`NEXUS_SUPERVISOR_BIN` 指到 `nexus-supervisor`；組合模式那一支另要 `NEXUS_COMPOSITION_BIN`。沒設就跳過。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWireClient } from '@nexus/wire';
import type { ConversationState, WireClient } from '@nexus/wire';
import { afterEach, describe, expect, it, onTestFailed, onTestFinished } from 'vitest';

import { startModernHttp } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import type { HttpFixture } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import { fetchWithCookie, foldTurn, loginToServe } from './fixtures.js';
import { appendRaw, seedHomePatch } from './plugin-journal.fixture.js';
import { scriptedPatchText } from './scripted-serve.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const SUPERVISOR = process.env.NEXUS_SUPERVISOR_BIN;
const COMPOSITION = process.env.NEXUS_COMPOSITION_BIN;
const SERVE = fileURLToPath(new URL('./serve.ts', import.meta.url));
const TSX = import.meta.resolve('tsx');
const SOURCE_PATHS =
  process.env.TSX_TSCONFIG_PATH === undefined
    ? {}
    : { TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH };
const LISTENING_URL = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+)\//u;
const MCP_PLUGIN = '@nexus/plugin-mcp';

const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() =>
        resolve(typeof address === 'object' && address !== null ? address.port : 0),
      );
    });
  });
}

const mcpConfig = (url: string): Record<string, unknown> => ({
  serverName: 'notes',
  approval: { default: 'allow' },
  connection: { transport: 'http', url },
});

interface Running {
  readonly dir: string;
  readonly home: string;
  readonly child: ChildProcess;
  readonly client: WireClient;
  log(): string;
}

/**
 * 起一台 per-thread serve：模型換成腳本，MCP 那一列放在 home 層（變更紀錄改得動它，`--patch` 層的會蓋掉紀錄）。
 *
 * @param reuse - 沿用這個目錄（同一個 home、同一份變更紀錄）重起整台；省略是開新的，MCP 列指 `url`。
 */
async function start(composition: boolean, url: string, reuse?: string): Promise<Running> {
  const dir = reuse ?? (await mkdtemp(join(tmpdir(), 'nexus-per-thread-mcp-')));
  if (reuse === undefined) temps.trackTemp(dir);
  const patch = join(dir, 'script.patch.yml');
  const rows = [
    '- id: process-model',
    '  config:',
    '    mode: per-thread',
    `    supervisorBinary: ${SUPERVISOR!}`,
    ...(composition ? ['    composition: true'] : []),
    '',
  ].join('\n');
  await writeFile(
    patch,
    scriptedPatchText(
      [
        {
          content: '',
          toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic: '甲' } }],
        },
        { content: '收工' },
      ],
      rows,
    ),
    'utf8',
  );
  const home = join(dir, 'home');
  const harnessHome = join(home, 'harness-home');
  await mkdir(harnessHome, { recursive: true, mode: 0o700 });
  if (reuse === undefined) {
    seedHomePatch(
      harnessHome,
      [
        '- insert:',
        '    - id: mcp',
        `      name: '${MCP_PLUGIN}'`,
        `      config: ${JSON.stringify(mcpConfig(url))}`,
        '',
      ].join('\n'),
    );
  }
  const port = await freePort();
  const child = spawn(
    process.execPath,
    ['--import', TSX, SERVE, '--port', String(port), '--patch', patch],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        NEXUS_AGENT_HOME: harnessHome,
        ...SOURCE_PATHS,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  let log = '';
  const origin = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`60 秒內沒看到網址：\n${log}`)), 60_000);
    const onData = (chunk: Buffer): void => {
      log += chunk.toString('utf8');
      const found = LISTENING_URL.exec(log)?.[1];
      if (found === undefined) return;
      clearTimeout(timer);
      resolve(found);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`監督行程結束了（exit ${String(code)}）：\n${log}`));
    });
  });
  const cookie = await loginToServe({ url: origin, home: harnessHome }, { fresh: true });
  const client = createWireClient({ baseUrl: origin, fetch: fetchWithCookie(cookie) });
  return { dir, home: harnessHome, child, client, log: () => log };
}

async function turn(client: WireClient, thread: string, text: string): Promise<ConversationState> {
  const events = await client.openEvents(thread);
  await client.runStart(thread, text);
  const state = await foldTurn(events);
  await events.return?.(undefined);
  return state;
}

const toolCalls = (fixture: HttpFixture): number =>
  fixture.requests.filter((request) => request.rpcMethods.includes('tools/call')).length;

const toolStatuses = (state: ConversationState): [string, string][] =>
  state.entries.filter((entry) => entry.kind === 'tool').map((entry) => [entry.name, entry.status]);

async function stop(running: Running): Promise<void> {
  const { child } = running;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await exited;
}

interface Switched {
  readonly running: Running;
  readonly a: HttpFixture;
  readonly b: HttpFixture;
  readonly after: { readonly a: number; readonly b: number };
}

/** 第一條 thread 打到 A，變更紀錄把網址改到 B，再開一條新 thread 叫一次；回改了之後 A、B 各收到的 `tools/call` 總數。 */
async function switchUrl(composition: boolean): Promise<Switched> {
  const a = await startModernHttp();
  onTestFinished(() => a.close());
  const b = await startModernHttp();
  onTestFinished(() => b.close());
  const running = await start(composition, a.url);
  onTestFailed(() => {
    console.log(running.log().slice(-20_000));
  });

  expect(toolStatuses(await turn(running.client, 'thread-before', '查'))).toEqual([
    ['mcp__notes__fetch_release_note', 'done'],
  ]);
  expect({ a: toolCalls(a), b: toolCalls(b) }).toEqual({ a: 1, b: 0 });

  await appendRaw(running.home, {
    op: 'config-set',
    id: 'mcp',
    name: MCP_PLUGIN,
    before: mcpConfig(a.url),
    after: mcpConfig(b.url),
  });

  expect(toolStatuses(await turn(running.client, 'thread-after', '查'))).toEqual([
    ['mcp__notes__fetch_release_note', 'done'],
  ]);
  return { running, a, b, after: { a: toolCalls(a), b: toolCalls(b) } };
}

describe.skipIf(SUPERVISOR === undefined)(
  'per-thread：執行期改 MCP 那一列，新對話連到哪一份（#4160）',
  () => {
    it('組合模式關著：變更紀錄把網址從 A 改到 B，新 thread 的工具呼叫打到 B', async () => {
      expect((await switchUrl(false)).after).toEqual({ a: 1, b: 1 });
    }, 180_000);

    it.skipIf(COMPOSITION === undefined)(
      '組合模式開著（出貨）：改了之後新 thread 仍打到 A（宿主的表是啟動時寫的）；重起 serve 之後新 thread 才打到 B',
      async () => {
        const { running, a, b, after } = await switchUrl(true);
        expect(after).toEqual({ a: 2, b: 0 });

        await stop(running);
        const restarted = await start(true, a.url, running.dir);
        onTestFailed(() => {
          console.log(restarted.log().slice(-20_000));
        });
        expect(toolStatuses(await turn(restarted.client, 'thread-restarted', '查'))).toEqual([
          ['mcp__notes__fetch_release_note', 'done'],
        ]);
        expect({ a: toolCalls(a), b: toolCalls(b) }).toEqual({ a: 2, b: 1 });
      },
      240_000,
    );
  },
);
