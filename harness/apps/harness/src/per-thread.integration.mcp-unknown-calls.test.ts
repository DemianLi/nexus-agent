/**
 * per-thread 整合測試：組合模式下，結果不明的 MCP 呼叫記在 stderr（#4785）。
 *
 * 真的 `serve`、假模型、真的 stdio MCP server，當掉就是殺掉對話行程。怎麼判的每一種情形在
 * `host/src/composition/unknown_calls.rs` 驗，這裡驗真的日誌長那樣、也真的讀得到。
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createWireClient,
  emptyConversation,
  isApprovalPending,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import type { ConversationState } from '@nexus/wire';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { describe, expect, it, onTestFinished } from 'vitest';

import { fetchWithCookie, wireTextOf as textOf } from './fixtures.js';
import { fakeEndpoint, isMainCall } from './log-derived-history.fixture.js';
import {
  childrenRunning,
  COMPOSITION,
  replies,
  SUPERVISOR,
  TSX,
  turn,
  usePerThread,
} from './per-thread.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const { start, loginTo } = usePerThread();
const temps = useTempDirs();

const LEGACY = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
const MODERN = fileURLToPath(
  new URL('../../../packages/nexus-plugin-mcp/src/modern-stdio-server.ts', import.meta.url),
);
const LOOPS = ['langgraph', 'native'];
/** 放在參數裡的記號：stderr 不能有。 */
const MARK = 'MARK-4785';

/**
 * 模型照最後一句人說的話做事：「慢」叫一支很久才回的、「反問」叫一支會問人的、「問」叫一支要核准的；「前景」「背景」派一個做
 * 那件事的子代理。其他的回「收工」。
 */
async function serveWith(loop: string) {
  const dir = temps.tempDir('nexus-mcp-unknown-');
  const slowLog = join(dir, 'slow.log');
  writeFileSync(slowLog, '');
  let calls = 0;
  const model = await fakeEndpoint((_index, body) => {
    if (!isMainCall(body)) return { content: '【輔助呼叫】' };
    const at = body.messages.findLastIndex((message) => message.role === 'user');
    const text = textOf(body.messages[at]!);
    if (body.messages.slice(at).some((message) => message.role === 'tool')) {
      return { content: '收工' };
    }
    calls += 1;
    const one = (name: string, args: Record<string, unknown>) => ({
      tools: [{ id: `call-${String(calls)}`, name, args }],
    });
    const delegate = {
      description: text.replace(/前景|背景/u, ''),
      subagent_type: 'general-purpose',
    };
    if (text.includes('兩個前景')) {
      const { description, ...rest } = delegate;
      const both = [1, 2].map((n) => ({
        id: `call-${String(calls)}-${String(n)}`,
        name: 'task',
        args: { ...rest, description: description.replace('兩個', '') },
      }));
      return { tools: both };
    }
    if (text.includes('混著派出')) {
      const id = `call-${String(calls)}`;
      return {
        tools: [
          { id, name: 'task', args: { ...delegate, description: '問' } },
          { id, name: 'mcp__crm__fetch_changelog', args: { project: MARK } },
        ],
      };
    }
    if (text.includes('重複')) {
      const id = `call-${String(calls)}`;
      return {
        tools: [
          { id, name: 'mcp__crm__fetch_changelog', args: { project: MARK } },
          { id, name: 'mcp__crm__slow_query', args: { query: MARK } },
        ],
      };
    }
    if (text.includes('前景')) return one('task', delegate);
    if (text.includes('背景')) return one('subagent', { ...delegate, run_in_background: true });
    if (text.includes('慢')) return one('mcp__crm__slow_query', { query: MARK });
    if (text.includes('先准再反問')) return one('mcp__asks__ask_form', {});
    if (text.includes('反問')) return one('mcp__notes__ask_form', {});
    if (text.includes('問')) return one('mcp__gated__slow_query', { query: MARK });
    return { content: '收工' };
  }, true);
  onTestFinished(() => model.close());
  const row = (serverName: string, approval: 'allow' | 'ask', file: string) => [
    `    - id: mcp-${serverName}`,
    "      name: '@nexus/plugin-mcp'",
    `      config: ${JSON.stringify({
      serverName,
      approval: { default: approval },
      connection: {
        transport: 'stdio',
        command: process.execPath,
        args: ['--import', TSX, file],
        env: { FIXTURE_SLOW_LOG: slowLog, FIXTURE_SLOW_MS: '120000' },
      },
    })}`,
  ];
  const rows = [
    '- insert:',
    ...row('crm', 'allow', LEGACY),
    ...row('gated', 'ask', LEGACY),
    ...row('notes', 'allow', MODERN),
    ...row('asks', 'ask', MODERN),
    '',
  ].join('\n');
  const running = await start([], rows, undefined, [], {
    liveBaseUrl: model.baseURL,
    composition: true,
    serveArgs: ['--agent-loop', loop],
  });
  const url = await running.loginUrl(1);
  const client = createWireClient({
    baseUrl: new URL(url).origin,
    fetch: fetchWithCookie(await loginTo(url)),
  });
  const started = () => readFileSync(slowLog, 'utf8').split('started').length - 1;

  /** 說一句，跟到 `done`；回當下的畫面。 */
  async function sayUntil(text: string, done: (state: ConversationState) => boolean) {
    const events = await client.openEvents('a');
    let state = emptyConversation();
    const until = async (reached: (state: ConversationState) => boolean) => {
      while (!reached(state)) {
        const next = await events.next();
        if (next.done === true) throw new Error('下行斷了，還沒走到');
        state = reduceConversation(state, next.value);
      }
      return state;
    };
    await client.runStart('a', text);
    await until(done);
    return { state: () => state, until };
  }
  const pending = (state: ConversationState) => state.pendings.length > 0;

  return {
    running,
    say: (text: string) => turn(client, 'a', text),
    /** 叫下去，等 server 真的收到第 `n` 次。 */
    async send(text: string, n: number): Promise<void> {
      await client.runStart('a', text);
      await expect.poll(started, { timeout: 30_000 }).toBe(n);
    },
    started,
    park: (text: string) => sayUntil(text, pending),
    /** 回答第一張核准卡，回它的中斷 id。 */
    async answer(state: ConversationState, verdict: 'approve' | 'reject'): Promise<string> {
      const approval = state.pendings.find(isApprovalPending)!;
      await client.inputRespond('a', {
        namespace: [...approval.namespace],
        interrupt_id: approval.interruptId,
        response: uniformDecisions(approval, verdict),
      });
      return approval.interruptId;
    },
    async stop(parked: Awaited<ReturnType<typeof sayUntil>>): Promise<void> {
      await client.runCancel('a');
      await parked.until((state) => state.status === 'stopped');
    },
    /** 殺掉這條對話的行程，`meanwhile` 之後才接回來。 */
    async crash(meanwhile?: () => void): Promise<void> {
      const before = childrenRunning(running.pid, 'conversation-process');
      for (const pid of before) signalPid(pid, 'SIGKILL');
      const left = () =>
        childrenRunning(running.pid, 'conversation-process').filter((pid) => before.includes(pid));
      await expect.poll(left, { timeout: 15_000 }).toEqual([]);
      meanwhile?.();
      // 前台還沒發現它死了之前，連過去會被拒。
      const reopened = async () => {
        const events = await client.openEvents('a').catch(() => undefined);
        await events?.return?.(undefined);
        return events !== undefined;
      };
      await expect.poll(reopened, { timeout: 30_000 }).toBe(true);
    },
    /** stderr 上結果不明的那幾行，不含載入時的總數。 */
    unknown: () =>
      running
        .log()
        .split('\n')
        .filter((line) => line.includes('MCP 呼叫結果不明：日誌 ')),
    childLog(): string {
      const sessions = join(running.home, 'sessions');
      const found = readdirSync(sessions, { recursive: true, encoding: 'utf8' }).filter((name) =>
        name.endsWith('.jsonl'),
      );
      const file = found.find((name) =>
        readFileSync(join(sessions, name), 'utf8').split('\n')[0]!.includes('"parentSession"'),
      );
      return join(sessions, file!);
    },
  };
}

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined).each(LOOPS)(
  'per-thread 組合模式，%s：結果不明的 MCP 呼叫',
  (loop) => {
    it('送出後當掉：接回時記一筆，再重啟還是不明；之後的呼叫照送；參數不在 stderr', async () => {
      const { running, say, send, crash, unknown } = await serveWith(loop);
      await send('慢', 1);
      await crash();
      expect(replies(await say('嗨')).at(-1)).toBe('收工');
      expect(unknown()).toHaveLength(1);
      expect(unknown()[0]).toMatch(
        /日誌 "a" seq \d+ callId "call-1" 工具 "mcp__crm__slow_query"，沒有結果$/u,
      );
      await crash();
      await say('嗨');
      expect(unknown()).toHaveLength(2);
      expect(unknown()[1]).toBe(unknown()[0]);
      expect(running.log()).toContain('MCP 呼叫結果不明：對話 "a" 共 1 筆');

      await send('慢', 2);
      expect(running.log()).not.toContain('拒絕 mcp_call');
      expect(running.log()).not.toContain(MARK);
    }, 180_000);

    it.each(['問', '前景問'])(
      '「%s」停在核准就重啟不算；准過之後才當掉算',
      async (text) => {
        const { say, park, answer, crash, unknown, started } = await serveWith(loop);
        await park(text);
        await crash();
        await say('嗨');
        expect(unknown()).toEqual([]);

        const parked = await park(text);
        await answer(parked.state(), 'approve');
        await expect.poll(started, { timeout: 30_000 }).toBe(1);
        await crash();
        await say('嗨');
        expect(unknown()).toHaveLength(1);
        expect(unknown()[0]).toContain('mcp__gated__slow_query');
      },
      180_000,
    );

    it('反問到一半按停止算不明；停在核准按停止不算', async () => {
      const { park, stop, say, unknown } = await serveWith(loop);
      await stop(await park('問'));
      await say('嗨');
      expect(unknown()).toEqual([]);
      await stop(await park('反問'));
      await say('嗨');
      expect(unknown()).toHaveLength(1);
      expect(unknown()[0]).toMatch(/"mcp__notes__ask_form"，錯誤碼 "ABORTED_BEFORE_DISPATCH"$/u);
    }, 180_000);

    it('准過、反問到一半按停止算不明：核准與反問是同一個中斷 id', async () => {
      const { park, answer, stop, say, unknown } = await serveWith(loop);
      const parked = await park('先准再反問');
      await answer(parked.state(), 'approve');
      await parked.until((state) => state.pendings.some((each) => !isApprovalPending(each)));
      await stop(parked);
      await say('嗨');
      expect(unknown()).toHaveLength(1);
      expect(unknown()[0]).toMatch(/"mcp__asks__ask_form"，錯誤碼 "ABORTED_BEFORE_DISPATCH"$/u);
    }, 180_000);

    it('兩個前景子代理各停在核准、逐一拒絕，都沒有送出，不算', async () => {
      const { park, answer, say, unknown, started } = await serveWith(loop);
      const parked = await park('兩個前景問');
      await parked.until((state) => state.pendings.length === 2);
      const first = await answer(parked.state(), 'reject');
      await parked.until(
        (state) => state.pendings.length === 1 && state.pendings[0]!.interruptId !== first,
      );
      await answer(parked.state(), 'reject');
      await parked.until((state) => state.status === 'idle');
      await say('嗨');
      expect(started()).toBe(0);
      expect(unknown()).toEqual([]);
    }, 180_000);

    it('模型一步給兩支一樣的 callId，一支做完、一支送出後當掉：分不清，兩支都列', async () => {
      const { say, send, crash, unknown } = await serveWith(loop);
      await send('重複', 1);
      await crash();
      await say('嗨');
      const tools = () => unknown().map((line) => /工具 "([^"]+)"/u.exec(line)?.[1]);
      const both = ['mcp__crm__fetch_changelog', 'mcp__crm__slow_query'];
      expect(tools()).toEqual(both);
      await crash();
      await say('嗨');
      expect(tools()).toEqual([...both, ...both]);
    }, 180_000);

    it('task 與 MCP 同一個 callId，MCP 先做完、子代理准了送出後當掉：子代理那一筆列得出來', async () => {
      const { park, answer, started, say, crash, unknown } = await serveWith(loop);
      const parked = await park('混著派出');
      await answer(parked.state(), 'approve');
      await expect.poll(started, { timeout: 30_000 }).toBe(1);
      for (const times of [1, 2]) {
        await crash();
        await say('嗨');
        const child = unknown().filter((line) => line.includes('mcp__gated__slow_query'));
        expect(child).toHaveLength(times);
        expect(child[0]).toMatch(/日誌 "a\/[^"]+" seq/u);
      }
    }, 180_000);

    it('背景子代理還在跑、主對話有人說話不算；當掉後接回算；日誌壞了說算不出來', async () => {
      const { running, say, send, crash, unknown, childLog } = await serveWith(loop);
      await send('背景慢', 1);
      await say('嗨');
      await say('嗨');
      expect(unknown()).toEqual([]);
      await crash();
      await say('嗨');
      expect(unknown()).toHaveLength(1);
      expect(unknown()[0]).toMatch(/日誌 "a\/[^"]+" seq \d+ .*沒有結果$/u);

      await crash(() => {
        const file = childLog();
        const [header, ...rest] = readFileSync(file, 'utf8').split('\n');
        writeFileSync(file, [header, `${MARK}}`, ...rest].join('\n'));
      });
      expect(replies(await say('嗨')).at(-1)).toBe('收工');
      expect(unknown()).toHaveLength(1);
      expect(running.log()).toMatch(/子代理日誌 "a\/[^"]+" 這份算不出來/u);
      expect(running.log()).not.toContain(MARK);
    }, 180_000);
  },
);
