import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWireClient } from '@nexus/wire';
import { afterEach, describe, expect, it, onTestFailed } from 'vitest';

import { fetchWithCookie, foldTurn, loginToServe } from './fixtures.js';
import { freePort } from './free-port.fixture.js';
import { until } from './kernel-composition-testkit.js';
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
const ECHO_PLUGIN = '@nexus/plugin-echo';

const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }
});

async function start() {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-per-thread-prewarm-'));
  temps.trackTemp(dir);
  const patch = join(dir, 'script.patch.yml');
  await writeFile(
    patch,
    scriptedPatchText(
      [
        { content: '', toolCalls: [{ name: 'echo', args: { message: '話' } }] },
        { content: '收工' },
      ],
      [
        '- id: process-model',
        '  config:',
        '    mode: per-thread',
        `    supervisorBinary: ${SUPERVISOR!}`,
        '    composition: true',
        '',
      ].join('\n'),
    ),
    'utf8',
  );
  const home = join(dir, 'home');
  const harnessHome = join(home, 'harness-home');
  await mkdir(harnessHome, { recursive: true, mode: 0o700 });
  seedHomePatch(
    harnessHome,
    ['- id: echo', '  disabled: false', `  config: ${JSON.stringify({ prefix: '甲' })}`, ''].join(
      '\n',
    ),
  );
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
  return { home: harnessHome, client, log: () => log };
}

const lines = (log: string, needle: string): number => log.split(needle).length - 1;

// macOS 的 serve 不起監督行程，沒有預熱葉子可驗。
describe.skipIf(
  process.platform !== 'linux' || SUPERVISOR === undefined || COMPOSITION === undefined,
)('per-thread：預熱好的葉子綁定之前沒送過清單，預熱之後改的設定是第一次填樹（#4353）', () => {
  it(
    '預熱之後改 echo 的設定：第一條對話拿到新設定，沒有舊列可收',
    { timeout: 90_000 },
    async () => {
      const running = await start();
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      await until(
        '預熱的那一對握好手',
        () => running.log().includes('葉子握手成功'),
        () => running.log(),
      );
      await appendRaw(running.home, {
        op: 'config-set',
        id: 'echo',
        name: ECHO_PLUGIN,
        before: { prefix: '甲' },
        after: { prefix: '乙' },
      });

      const events = await running.client.openEvents('thread-after');
      await running.client.runStart('thread-after', '說');
      const state = await foldTurn(events);
      await events.return?.(undefined);

      const card = state.entries.find((entry) => entry.kind === 'tool' && entry.name === 'echo');
      expect(card).toMatchObject({ status: 'done', text: '乙：話' });
      expect(running.log()).toContain('內核：echo Loading → Active');
      expect(lines(running.log(), '內核：echo Active → Unloading')).toBe(0);
    },
  );
});
