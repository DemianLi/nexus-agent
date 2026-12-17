/**
 * macOS 原生 serve 的開發路徑（#3958）：子行程把平台換成 `darwin`、擋掉 Cordis 的模組解析（`serve-composition.fixture.ts`），
 * 用出貨的 `process-model` 列、不加旗標起 serve，模型換成腳本，登入、跑一輪、SIGTERM 收尾。
 * 要 `NEXUS_COMPOSITION_BIN`（宿主取它旁邊的 `nexus-host`）；沒設就跳過。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWireClient } from '@nexus/wire';
import type { AiEntry, ConversationState } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { fetchWithCookie, foldTurn, loginToServe } from './fixtures.js';
import { DEV_ONLY_NOTICE } from './process-launcher.js';
import { scriptedPatchText } from './scripted-serve.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const COMPOSITION = process.env.NEXUS_COMPOSITION_BIN;
const FIXTURE = fileURLToPath(new URL('./serve-composition.fixture.ts', import.meta.url));
const TSX = import.meta.resolve('tsx');
const LISTENING_URL = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+)\//u;
const CORDIS_LOADED = '[模組圖] 載到 Cordis';

const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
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

interface Started {
  readonly child: ChildProcess;
  readonly home: string;
  readonly dir: string;
  log(): string;
  readonly exited: Promise<number | null>;
}

async function start(
  serveArgs: readonly string[] = [],
  composition: string | undefined = COMPOSITION,
): Promise<Started> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-serve-composition-'));
  temps.trackTemp(dir);
  const patch = join(dir, 'script.patch.yml');
  await writeFile(patch, scriptedPatchText([{ content: '組合路徑答得出來。' }]), 'utf8');
  const home = join(dir, 'home', 'harness-home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const port = await freePort();
  const child = spawn(
    process.execPath,
    ['--import', TSX, FIXTURE, '--port', String(port), '--patch', patch, ...serveArgs],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: join(dir, 'home'),
        NEXUS_AGENT_HOME: home,
        NEXUS_COMPOSITION_BIN: composition,
        NEXUS_HOST_BIN: join(dirname(COMPOSITION ?? ''), 'nexus-host'),
        ...(process.env.TMPDIR !== undefined && { TMPDIR: process.env.TMPDIR }),
        ...(process.env.TSX_TSCONFIG_PATH !== undefined && {
          TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH,
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  let log = '';
  child.stdout?.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  return { child, home, dir, log: () => log, exited };
}

async function urlOf(started: Started): Promise<string> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const found = LISTENING_URL.exec(started.log())?.[1];
    if (found !== undefined) return found;
    if (started.child.exitCode !== null) throw new Error(`serve 結束了：\n${started.log()}`);
    if (Date.now() > deadline) throw new Error(`90 秒內沒看到網址：\n${started.log()}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const replies = (state: ConversationState): string[] =>
  state.entries
    .filter((entry): entry is AiEntry => entry.kind === 'ai' && !entry.streaming)
    .map((entry) => entry.text);

describe.skipIf(COMPOSITION === undefined)('macOS 原生 serve：單一組合行程加宿主（#3958）', () => {
  it('出貨列、不加旗標：Cordis 擋掉照樣起得來、跑完一輪、日誌落盤；起動講明不能部署；SIGTERM 收尾回 0', async () => {
    const started = await start();
    const url = await urlOf(started);
    const cookie = await loginToServe({ url, home: started.home });
    const client = createWireClient({ baseUrl: url, fetch: fetchWithCookie(cookie) });
    const events = await client.openEvents('thread-a');
    await client.runStart('thread-a', '你好');
    const state = await foldTurn(events);
    await events.return?.(undefined);

    expect(replies(state)).toEqual(['組合路徑答得出來。']);
    expect(started.log()).toContain(DEV_ONLY_NOTICE);
    expect(DEV_ONLY_NOTICE).toContain('不能拿來部署');
    expect(DEV_ONLY_NOTICE).toContain('Docker');
    expect(started.log()).not.toContain(CORDIS_LOADED);
    const sessions = join(started.home, 'sessions');
    const logged = readdirSync(sessions, { recursive: true }).map(String);
    expect(logged.some((path) => path.includes('thread-a'))).toBe(true);

    started.child.kill('SIGTERM');
    expect(await started.exited).toBe(0);
  }, 180_000);

  it('擋法抓得到 Cordis：同一個子行程明講 --process-model single 就起不來', async () => {
    const started = await start(['--process-model', 'single']);
    expect(await started.exited).toBe(1);
    expect(started.log()).toContain(CORDIS_LOADED);
  }, 120_000);

  it('找不到組合行程：serve 起動就停、以 1 結束，訊息講要編好的兩支或明講 single', async () => {
    const started = await start([], join(tmpdir(), 'no-such-dir', 'nexus-composition'));
    expect(await started.exited).toBe(1);
    expect(started.log()).toContain('macOS 原生 serve 要 nexus-composition 與 nexus-host');
    expect(started.log()).toContain('--process-model single');
  }, 120_000);
});
