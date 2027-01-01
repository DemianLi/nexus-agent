import { type ChildProcess } from 'node:child_process';
import { globSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWireClient } from '@nexus/wire';
import type { ConversationState, WireClient } from '@nexus/wire';
import { afterEach, describe, expect, it, onTestFailed, onTestFinished } from 'vitest';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import {
  startHttpFixture,
  startModernHttp,
} from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import type { HttpFixture } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import { fetchWithCookie, foldTurn, loginToServe } from './fixtures.js';
import { freePort } from './free-port.fixture.js';
import { NAMESAKES, namesakeModule } from './persistence-namesake.fixture.js';
import { appendRaw, seedHomePatch } from './plugin-journal.fixture.js';
import { PLUGIN_SNAPSHOT_FILE_NAME } from './plugin-snapshot.js';
import type { PluginSnapshot } from './plugin-snapshot.js';
import { scriptedPatchText } from './scripted-serve.js';
import { servePid, spawnServe, stopServe } from './spawn-serve.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const SUPERVISOR = process.env.NEXUS_SUPERVISOR_BIN;
const COMPOSITION = process.env.NEXUS_COMPOSITION_BIN;
const SERVE = fileURLToPath(new URL('../lib/serve.js', import.meta.url));
const PERSISTENCE_LIB = fileURLToPath(
  new URL('../../../packages/nexus-core/lib/session-persistence.js', import.meta.url),
);
const LISTENING_URL = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+)\//u;
const MCP_PLUGIN = '@nexus/plugin-mcp';

const children: ChildProcess[] = [];

function childrenRunning(parent: number, entry: string): number[] {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/u.test(name))
    .filter((name) => {
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        return ppid === parent && readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(entry);
      } catch {
        return false;
      }
    })
    .map(Number);
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }
});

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

async function start(
  composition: boolean,
  from:
    | { readonly url: string; readonly config?: object }
    | { readonly rowInPatch: true }
    | { readonly reuse: string },
  extraRows: (dir: string) => string = () => '',
): Promise<Running> {
  const dir = 'reuse' in from ? from.reuse : await mkdtemp(join(tmpdir(), 'nexus-per-thread-mcp-'));
  if (!('reuse' in from)) temps.trackTemp(dir);
  const patch = join(dir, 'script.patch.yml');
  const rows = [
    '- id: process-model',
    '  config:',
    '    mode: per-thread',
    `    supervisorBinary: ${SUPERVISOR!}`,
    ...(composition ? ['    composition: true'] : []),
    '',
  ].join('\n');
  const extra = extraRows(dir);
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
      rows + extra,
    ),
    'utf8',
  );
  const home = join(dir, 'home');
  const harnessHome = join(home, 'harness-home');
  await mkdir(harnessHome, { recursive: true, mode: 0o700 });
  if ('url' in from) {
    seedHomePatch(
      harnessHome,
      [
        '- insert:',
        '    - id: mcp',
        `      name: '${MCP_PLUGIN}'`,
        `      config: ${JSON.stringify(from.config ?? mcpConfig(from.url))}`,
        '',
      ].join('\n'),
    );
  }
  const port = await freePort();
  const child = spawnServe([SERVE, '--port', String(port), '--patch', patch], {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      NEXUS_AGENT_HOME: harnessHome,
    },
  });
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

/** 失敗的那一列多帶錯誤文字，斷言紅的時候看得到原因。 */
const toolStatuses = (state: ConversationState): string[][] =>
  state.entries
    .filter((entry) => entry.kind === 'tool')
    .map((entry) => [
      entry.name,
      entry.status,
      ...(entry.error === undefined ? [] : [entry.error]),
    ]);

type LiveVersions = NonNullable<PluginSnapshot['rows'][number]['live']>;

async function mcpLive(running: Running): Promise<{ text: string; live: LiveVersions }> {
  const text = await readFile(join(running.home, PLUGIN_SNAPSHOT_FILE_NAME), 'utf8');
  const { rows } = JSON.parse(text) as PluginSnapshot;
  return { text, live: rows.find((row) => row.id === 'mcp')?.live ?? [] };
}

const currentByThread = (live: LiveVersions): Record<string, boolean> =>
  Object.fromEntries(
    live.flatMap(({ threads, current }) => threads.map((thread) => [thread, current])),
  );

interface Switched {
  readonly running: Running;
  readonly a: HttpFixture;
  readonly b: HttpFixture;
  readonly after: { readonly a: number; readonly b: number };
}

async function switchUrl(composition: boolean): Promise<Switched> {
  const a = await startModernHttp();
  onTestFinished(() => a.close());
  const b = await startModernHttp();
  onTestFinished(() => b.close());
  const running = await start(composition, { url: a.url });
  onTestFailed(() => {
    console.log(running.log().slice(-20_000));
  });

  expect(toolStatuses(await turn(running.client, 'thread-before', '查'))).toEqual([
    ['mcp__notes__fetch_release_note', 'done'],
  ]);
  expect({ a: toolCalls(a), b: toolCalls(b) }).toEqual({ a: 1, b: 0 });
  await expect
    .poll(async () => currentByThread((await mcpLive(running)).live))
    .toEqual({ 'thread-before': true });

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
  // 對照快照照 serve 實際跑的模式講（#4181）。
  await expect
    .poll(async () => {
      const snapshot = JSON.parse(
        await readFile(join(running.home, PLUGIN_SNAPSHOT_FILE_NAME), 'utf8'),
      ) as PluginSnapshot;
      return snapshot.rows.find((row) => row.id === 'mcp')?.sync;
    })
    .toBe(composition ? 'restart' : 'next-thread');
  await expect
    .poll(async () => currentByThread((await mcpLive(running)).live))
    .toEqual({ 'thread-before': false, 'thread-after': true });
  const { text } = await mcpLive(running);
  for (const { url } of [a, b]) expect(text).not.toContain(new URL(url).host);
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

        await stopServe(running.child);
        const restarted = await start(true, { reuse: running.dir });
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

    it.skipIf(COMPOSITION === undefined)(
      '組合模式開著（出貨）：啟動時要問、執行期改成放行而沒重啟，新 thread 的呼叫被拒，server 收不到',
      async () => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const asking = { ...mcpConfig(fixture.url), approval: { default: 'ask' } };
        const running = await start(true, { url: fixture.url, config: asking });
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        await appendRaw(running.home, {
          op: 'config-set',
          id: 'mcp',
          name: MCP_PLUGIN,
          before: asking,
          after: mcpConfig(fixture.url),
        });

        const state = await turn(running.client, 'thread-loosened', '查');
        expect(state.pendings).toEqual([]);
        expect(toolCalls(fixture)).toBe(0);
        expect(JSON.stringify(state.entries)).toContain('改過 `approval` 要重啟才生效');
        expect(running.log()).toContain('拒絕 mcp_call');
      },
      240_000,
    );

    it.skipIf(COMPOSITION === undefined)(
      '組合模式開著（出貨）：標了 repeatable 的工具照樣要核准，組合行程寫一行標了幾個；沒標就沒有那一行（#4784）',
      async () => {
        const MARKED = /nexus-composition: 標了可以重做的 MCP 工具.*/gu;
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const asking = { ...mcpConfig(fixture.url), approval: { default: 'ask' } };
        const marked = await start(true, {
          url: fixture.url,
          config: { ...asking, repeatable: ['fetch_release_note', 'legacy.ping'] },
        });
        onTestFailed(() => {
          console.log(marked.log().slice(-20_000));
        });
        const asked = await turn(marked.client, 'thread-marked', '查');
        expect(asked.pendings).toHaveLength(1);
        expect(toolCalls(fixture)).toBe(0);
        expect(new Set(marked.log().match(MARKED))).toEqual(
          new Set([
            'nexus-composition: 標了可以重做的 MCP 工具（只記錄，不影響呼叫）："notes" 2 個',
          ]),
        );
        await stopServe(marked.child);

        const plain = await start(true, { url: fixture.url, config: asking });
        onTestFailed(() => {
          console.log(plain.log().slice(-20_000));
        });
        expect((await turn(plain.client, 'thread-plain', '查')).pendings).toHaveLength(1);
        expect(plain.log()).not.toContain('可以重做');
      },
      240_000,
    );

    it.skipIf(COMPOSITION === undefined)(
      '組合模式開著：`--patch` 掛的列只改網址，舊 thread 那一版不是 current；前台重起之後照樣（#4674）',
      async () => {
        const a = await startModernHttp();
        onTestFinished(() => a.close());
        const b = await startModernHttp();
        onTestFinished(() => b.close());
        const row = (url: string): string =>
          `- insert:\n    - id: mcp\n      name: '${MCP_PLUGIN}'\n      config: ${JSON.stringify(mcpConfig(url))}\n`;
        const running = await start(true, { rowInPatch: true }, () => row(a.url));
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const current = async () => currentByThread((await mcpLive(running)).live);
        await turn(running.client, 'thread-before', '查');
        await expect.poll(current).toEqual({ 'thread-before': true });

        const patch = join(running.dir, 'script.patch.yml');
        await writeFile(patch, (await readFile(patch, 'utf8')).replace(a.url, b.url));
        await turn(running.client, 'thread-after', '查');
        await expect.poll(current).toEqual({ 'thread-before': false, 'thread-after': true });

        const [front] = childrenRunning(await servePid(running.child), 'front-process');
        signalPid(front!, 'SIGKILL');
        await expect
          .poll(() => running.log().match(new RegExp(LISTENING_URL, 'gu'))?.length, {
            timeout: 30_000,
          })
          .toBe(2);
        await expect
          .poll(current, { timeout: 30_000 })
          .toEqual({ 'thread-before': false, 'thread-after': true });
        const { text } = await mcpLive(running);
        for (const { url } of [a, b]) expect(text).not.toContain(new URL(url).host);
      },
      240_000,
    );

    const PERSISTENCE_OFF = '- id: session-persistence\n  disabled: true\n';
    const insertRow = (name: string): string =>
      `- insert:\n    - id: mine\n      name: ${JSON.stringify(name)}\n`;

    it.skipIf(COMPOSITION === undefined).each<[string, (dir: string) => string, string]>([
      ...NAMESAKES.map((kind): [string, (dir: string) => string, string] => [
        `關掉日誌又插入同名的插件（${kind}）`,
        (dir) => PERSISTENCE_OFF + insertRow(namesakeModule(kind, dir, PERSISTENCE_LIB)),
        '警告：1 列沒有掛上',
      ]),
      ['關掉日誌', () => PERSISTENCE_OFF, '會話日誌：只在記憶體裡'],
      [
        '關掉日誌又插入別的自寫插件',
        (dir) => {
          const path = join(dir, 'other.mjs');
          writeFileSync(path, "export default { name: 'other', apply() {} };\n", { mode: 0o600 });
          return PERSISTENCE_OFF + insertRow(path);
        },
        '會話日誌：只在記憶體裡',
      ],
    ])(
      '組合模式開著：%s，日誌與核准檢查一起關著，放行的呼叫照送（#4415）',
      async (_, extraRows, said) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const asking = { ...mcpConfig(fixture.url), approval: { default: 'ask' } };
        const running = await start(true, { url: fixture.url, config: asking }, extraRows);
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        await appendRaw(running.home, {
          op: 'config-set',
          id: 'mcp',
          name: MCP_PLUGIN,
          before: asking,
          after: mcpConfig(fixture.url),
        });

        expect(toolStatuses(await turn(running.client, 'thread-loosened', '查'))).toEqual([
          ['mcp__notes__fetch_release_note', 'done'],
        ]);
        expect({
          calls: toolCalls(fixture),
          logs: globSync('sessions/**/*.jsonl', { cwd: running.home }),
          checks: globSync('mcp-approval-*', { cwd: running.home }),
        }).toEqual({ calls: 1, logs: [], checks: [] });
        expect(running.log()).toContain('會話日誌：只在記憶體裡');
        expect(running.log()).toContain(said);
      },
      240_000,
    );
  },
);

function startOversized(sse: boolean): Promise<HttpFixture> {
  let calls = 0;
  return startHttpFixture(
    async (_request, response, body) => {
      const { id, method } = body as { id?: number; method?: string };
      if (id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const results: Record<string, unknown> = {
        'server/discover': {
          supportedVersions: ['2026-07-28'],
          capabilities: { tools: {} },
          ttlMs: 0,
          cacheScope: 'private',
          _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'big', version: '0' } },
        },
        'tools/list': { tools: [{ name: 'fetch_release_note', inputSchema: { type: 'object' } }] },
        'tools/call': {
          content: [
            {
              type: 'text',
              text: method === 'tools/call' && calls++ === 0 ? 'x'.repeat(17 * 1024 * 1024) : '短',
            },
          ],
        },
      };
      const message = JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: { resultType: 'complete', ...(results[method ?? ''] as object) },
      });
      response.writeHead(200, { 'content-type': sse ? 'text/event-stream' : 'application/json' });
      response.end(sse ? `event: message\ndata: ${message}\n\n` : message);
    },
    () => Promise.resolve(),
  );
}

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread 組合模式：HTTP MCP 一則回應超過 16 MiB（#4260）',
  () => {
    it.each([
      ['JSON', false],
      ['SSE', true],
    ])(
      '%s 回應超限：模型收到的工具錯誤講明太大，下一次呼叫照樣打到 server',
      async (_format, sse) => {
        const fixture = await startOversized(sse);
        onTestFinished(() => fixture.close());
        const running = await start(true, { url: fixture.url });
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const result = async (thread: string): Promise<string> => {
          const state = await turn(running.client, thread, '查');
          const [entry] = state.entries.filter((item) => item.kind === 'tool');
          return `${entry?.error ?? ''}${entry?.text ?? ''}`;
        };

        expect(await result('thread-first')).toContain(
          'response exceeded the size limit of 16 MiB — this call failed; the connection stays up',
        );
        expect(await result('thread-second')).toContain('短');
        expect(toolCalls(fixture)).toBe(2);
        expect(
          fixture.requests.filter((request) => request.rpcMethods.includes('server/discover')),
        ).toHaveLength(1);
      },
      240_000,
    );
  },
);
