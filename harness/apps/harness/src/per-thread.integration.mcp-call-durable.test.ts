/**
 * per-thread 整合測試：組合模式下，MCP 工具的 `tool/call` 落盤之後呼叫才送出去（#4764）。
 *
 * 真的 `serve`、假模型、真的 stdio MCP server；server 每收到一次呼叫就往檔案附加一行。寫磁碟卡住與扣住時取消在
 * `host/tests/composition_mcp.rs` 驗。
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWireClient } from '@nexus/wire';
import type { ConversationState } from '@nexus/wire';
import { describe, expect, it, onTestFinished } from 'vitest';

import { fetchWithCookie, foldTurn, wireTextOf as textOf } from './fixtures.js';
import { fakeEndpoint, isMainCall } from './log-derived-history.fixture.js';
import { COMPOSITION, SUPERVISOR, TSX, turn, usePerThread } from './per-thread.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const { start, loginTo } = usePerThread();
const temps = useTempDirs();

const FIXTURE = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
const TOOL = 'mcp__crm__record_order';
const CHECKPOINT_OFF = '- id: session-checkpoint-policy\n  disabled: true\n';

/** 模型照那一句裡的字做事：「叫N個」一批叫 N 個 MCP 工具、「前景」「背景」派一個會叫兩個的子代理。 */
async function serveWith(loop: string, patch: string, approval: object) {
  const callLog = join(temps.tempDir('nexus-mcp-durable-'), 'calls.log');
  const slowLog = `${callLog}.slow`;
  let calls = 0;
  let beforeTools: (() => void) | undefined;
  const model = await fakeEndpoint((_index, body) => {
    if (!isMainCall(body)) return { content: '【輔助呼叫】' };
    const at = body.messages.findLastIndex((message) => message.role === 'user');
    const text = textOf(body.messages[at]!);
    // 供應商重用 callId：慢的那一支做完，下一步同一個 id 叫另一支。
    if (body.messages.some((message) => textOf(message).includes('重用'))) {
      const done = body.messages.filter((message) => message.role === 'tool').length;
      const step = [
        { id: 'call_0', name: 'mcp__crm__slow_query', args: { query: '慢' } },
        { id: 'call_0', name: TOOL, args: { item: '沒有紀錄的' } },
      ][done];
      return step === undefined ? { content: '收工' } : { tools: [step] };
    }
    if (body.messages.slice(at).some((message) => message.role === 'tool')) {
      return { content: '收工' };
    }
    const call = (name: string, args: Record<string, unknown>) => {
      calls += 1;
      return { id: `call-${String(calls)}`, name, args };
    };
    const many = /叫(\d)個/u.exec(text);
    if (many !== null) {
      beforeTools?.();
      return {
        tools: Array.from({ length: Number(many[1]) }, () =>
          call(TOOL, { item: `第${String(calls + 1)}筆` }),
        ),
      };
    }
    const sub = { description: '叫2個', subagent_type: 'general-purpose' };
    if (text.includes('前景')) return { tools: [call('task', sub)] };
    if (text.includes('背景')) {
      return { tools: [call('subagent', { ...sub, run_in_background: true })] };
    }
    return { content: '收工' };
  }, true);
  onTestFinished(() => model.close());
  const row = [
    '- insert:',
    '    - id: mcp-crm',
    "      name: '@nexus/plugin-mcp'",
    `      config: ${JSON.stringify({
      serverName: 'crm',
      approval,
      connection: {
        transport: 'stdio',
        command: process.execPath,
        args: ['--import', TSX, FIXTURE],
        env: { FIXTURE_CALL_LOG: callLog, FIXTURE_SLOW_LOG: slowLog },
      },
    })}`,
    '',
  ].join('\n');
  const running = await start([], `${row}${patch}`, undefined, [], {
    liveBaseUrl: model.baseURL,
    composition: true,
    serveArgs: ['--agent-loop', loop],
  });
  const url = await running.loginUrl(1);
  const client = createWireClient({
    baseUrl: new URL(url).origin,
    fetch: fetchWithCookie(await loginTo(url)),
  });
  return {
    running,
    client,
    slowStarted: () => existsSync(slowLog) && readFileSync(slowLog, 'utf8') !== '',
    say: (thread: string, text: string) => turn(client, thread, text),
    received: (): number => {
      try {
        return readFileSync(callLog, 'utf8').split('\n').length - 1;
      } catch {
        return 0;
      }
    },
    beforeTools: (run: (() => void) | undefined) => {
      beforeTools = run;
    },
  };
}

/** 日誌檔讀得到、寫不進去，直到叫 `heal`。權限擋不住 root，所以 root 改用 `chattr`。 */
function breakLog(home: string): { readonly file: string; heal(): void } {
  const sessions = join(home, 'sessions');
  const [log] = readdirSync(sessions, { recursive: true, encoding: 'utf8' }).filter((name) =>
    name.endsWith('.jsonl'),
  );
  const file = join(sessions, log!);
  const root = process.getuid?.() === 0;
  const lock = (locked: boolean): void => {
    if (root) execFileSync('chattr', [locked ? '+i' : '-i', file]);
    else chmodSync(file, locked ? 0o400 : 0o600);
  };
  lock(true);
  return { file, heal: () => lock(false) };
}

const toolsOf = (state: ConversationState) =>
  state.entries.filter((entry) => entry.kind === 'tool');

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread 組合模式：MCP 呼叫等日誌落盤',
  () => {
    it.each(
      ['langgraph', 'native'].flatMap((loop) => [
        { loop, patch: '', checkpoint: '出廠', approval: { default: 'allow' } },
        {
          loop,
          patch: CHECKPOINT_OFF,
          checkpoint: '停用檢查點',
          approval: { default: 'ask', exempt: ['record_order'] },
        },
      ]),
    )(
      '$loop、$checkpoint：一批三個、前景子代理、背景子代理都照常成功',
      async ({ loop, patch, approval }) => {
        const { running, say, received } = await serveWith(loop, patch, approval);
        const three = toolsOf(await say('a', '叫3個'));
        expect(three.map((entry) => entry.status)).toEqual(['done', 'done', 'done']);
        expect(received()).toBe(3);

        await say('a', '前景');
        expect(received()).toBe(5);

        await say('a', '背景');
        await expect.poll(received, { timeout: 30_000 }).toBe(7);

        await say('b', '叫1個');
        expect(received()).toBe(8);
        expect(running.log()).not.toContain('拒絕 mcp_call');
      },
      120_000,
    );

    it('停用檢查點、日誌寫不進磁碟：server 沒收到，工具卡說沒有執行，這一輪有收尾；磁碟好了照常', async () => {
      const { running, say, received, beforeTools } = await serveWith('native', CHECKPOINT_OFF, {
        default: 'allow',
      });
      await say('a', '叫1個');
      expect(received()).toBe(1);
      let broken: ReturnType<typeof breakLog> | undefined;
      beforeTools(() => {
        broken = breakLog(running.home);
      });
      const refused = toolsOf(await say('a', '叫1個')).at(-1);
      expect(refused?.status).toBe('failed');
      expect(JSON.stringify(refused)).toContain('沒有執行');
      expect(received()).toBe(1);

      beforeTools(undefined);
      broken?.heal();
      expect(toolsOf(await say('a', '叫1個')).at(-1)?.status).toBe('done');
      expect(received()).toBe(2);
    }, 120_000);

    it.each(['native', 'langgraph'])(
      '%s、停用檢查點：日誌先寫失敗，模型重用 callId 的那次呼叫不執行',
      async (loop) => {
        const { running, client, received, slowStarted } = await serveWith(loop, CHECKPOINT_OFF, {
          default: 'allow',
        });
        const events = await client.openEvents('a');
        await client.runStart('a', '重用');
        await expect.poll(slowStarted, { timeout: 30_000 }).toBe(true);
        // 等第一次的 `tool/call` 落盤。
        await new Promise((resolve) => setTimeout(resolve, 500));
        const broken = breakLog(running.home);
        try {
          await client.runStart('a', '補充一句', { mode: 'steer' });
          await foldTurn(events);
          const onDisk = readFileSync(broken.file, 'utf8');
          expect(onDisk).toContain('call_0');
          expect(onDisk).not.toContain('沒有紀錄的');
          expect(received()).toBe(0);
        } finally {
          broken.heal();
        }
      },
      120_000,
    );
  },
);
