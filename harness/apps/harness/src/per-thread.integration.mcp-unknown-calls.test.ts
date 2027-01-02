/**
 * per-thread 整合測試：組合模式下，結果不明的 MCP 呼叫記在 stderr（#4785）。
 *
 * 真的 `serve`、假模型、真的 stdio MCP server，當掉就是殺掉對話行程。怎麼判的每一種情形在
 * `host/src/composition/unknown_calls.rs` 驗，這裡驗真的日誌長那樣、也真的讀得到。
 * 同一步 `callId` 重複的直接擺一份那樣的舊日誌再接回。
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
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

/** 一行日誌的種類與 `data`。 */
type Line = readonly [type: string, data: Record<string, unknown>];

/** 一則要了這幾支工具的回覆：`[callId, 工具]`。 */
const reply = (...calls: (readonly [string, string])[]): Line => {
  const tool_calls = calls.map(([id, name]) => ({ type: 'tool_call', id, name, args: {} }));
  const data = { id: 'old-reply', content: '', tool_calls, additional_kwargs: {} };
  return ['assistant/message', { message: { type: 'ai', data } }];
};
const call = (callId: string, name: string): Line => [
  'tool/call',
  { callId, name, arguments: JSON.stringify({ query: MARK }) },
];
const done = (callId: string): Line => {
  const data = { content: '做完了', tool_call_id: callId, additional_kwargs: {} };
  const message = { type: 'tool', data: { ...data, response_metadata: {} } };
  return ['tool/result', { callId, isError: false, message }];
};
const asked = (id: string, callId: string, toolName: string): Line[] => [
  ['interrupt/raised', { interruptId: id }],
  ['approval/asked', { id, toolName, callId, reason: '要先讓人看過' }],
];
/** 停下來，人准了 `id` 那一顆。 */
const resumed = (id: string): Line[] => [
  ['turn/end', {}],
  ['turn/start', { kind: 'resume' }],
  ['approval/decided', { id, outcome: 'allowed-once' }],
];
const spawned = (child: string, callId: string): Line => [
  'subagent/catalog',
  { childId: `a/tools:${child}`, callId, mode: 'one-shot' },
];
const START: Line = ['turn/start', { kind: 'message', text: '舊的那一句' }];
const FREE = 'mcp__crm__fetch_changelog';
const FREE_SLOW = 'mcp__crm__slow_query';
const GATED = 'mcp__gated__slow_query';

/** 停在寫到一半的舊日誌：主對話的行，與各個前景子代理的行。 */
interface OldLog {
  readonly root: readonly Line[];
  readonly children?: Record<string, readonly Line[]>;
}

/** 兩支一樣的 `callId` 一起跑，一支做完、一支送出後當掉。 */
const TWO_CALLS: OldLog = {
  root: [
    START,
    reply(['dup', FREE], ['dup', FREE_SLOW]),
    call('dup', FREE),
    call('dup', FREE_SLOW),
    done('dup'),
  ],
};

/** `task` 與 MCP 同一個 `callId`：MCP 先做完，子代理准了、送出後當掉。 */
const TASK_AND_CALL: OldLog = {
  root: [
    START,
    reply(['dup', 'task'], ['dup', FREE]),
    call('dup', 'task'),
    call('dup', FREE),
    spawned('old', 'dup'),
    done('dup'),
    ...asked('k1', 'c', GATED),
    ...resumed('k1'),
    call('dup', 'task'),
  ],
  children: { old: [reply(['c', GATED]), call('c', GATED), call('c', GATED)] },
};

/** `[task a, task c, MCP c]`：MCP 等 `task a` 做完才起跑，這中間 `task c` 接回時又記了一行。 */
const LATE_CALL: OldLog = {
  root: [
    START,
    reply(['first', 'task'], ['dup', 'task'], ['dup', FREE_SLOW]),
    call('first', 'task'),
    call('dup', 'task'),
    spawned('one', 'first'),
    spawned('two', 'dup'),
    ...asked('k1', 'x', GATED),
    ...asked('k2', 'y', GATED),
    ...resumed('k1'),
    call('first', 'task'),
    call('dup', 'task'),
    done('first'),
    ['interrupt/raised', { interruptId: 'k2' }],
    ...resumed('k2'),
    call('dup', 'task'),
    call('dup', FREE_SLOW),
    done('dup'),
  ],
  children: {
    one: [reply(['x', GATED]), call('x', GATED), call('x', GATED), done('x')],
    two: [reply(['y', GATED]), call('y', GATED), call('y', GATED), call('y', GATED), done('y')],
  },
};

/** 主對話的 MCP 與子代理裡的兩支都要核准、都是同一個 `callId`：准了主對話那支，送出後當掉。 */
const SHARED_APPROVAL: OldLog = {
  root: [
    START,
    reply(['dup', 'task'], ['dup', GATED]),
    call('dup', 'task'),
    call('dup', GATED),
    spawned('old', 'dup'),
    ...asked('k1', 'dup', GATED),
    ...asked('k2', 'dup', GATED),
    ...asked('k3', 'dup', GATED),
    ...resumed('k3'),
    call('dup', 'task'),
    call('dup', GATED),
  ],
  children: {
    old: [reply(['dup', GATED], ['dup', GATED]), ...Array<Line>(4).fill(call('dup', GATED))],
  },
};

/** 接在 `file`（主對話的日誌）後面寫 `old`；子代理的日誌另外建，header 照主對話的改。 */
function plant(file: string, old: OldLog): void {
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  const {
    owner: _owner,
    modelEntryId: _entry,
    ...header
  } = JSON.parse(lines[0]!) as Record<string, unknown>;
  const text = (from: number, all: readonly Line[]) =>
    all
      .map(([type, data], at) => `${JSON.stringify({ type, seq: from + at, time: 1, data })}\n`)
      .join('');
  appendFileSync(file, text(lines.length - 1, old.root));
  for (const [child, body] of Object.entries(old.children ?? {})) {
    const dir = join(dirname(file), '..', `a~002Ftools~003A${child}`);
    mkdirSync(dir);
    const own = { ...header, id: `a/tools:${child}`, parentSession: 'a', origin: 'subagent' };
    writeFileSync(join(dir, basename(file)), `${JSON.stringify(own)}\n${text(0, body)}`);
  }
}

const isSubagentLog = (file: string) =>
  readFileSync(file, 'utf8').split('\n')[0]!.includes('"parentSession"');

/** 檔裡寫完整的每一行，不含 header。 */
const linesOf = (file: string) =>
  readFileSync(file, 'utf8')
    .split('\n')
    .slice(1, -1)
    .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> });

/**
 * 模型照最後一句人說的話做事：「慢」叫一支很久才回的、「反問」叫一支會問人的、「問」叫一支要核准的；「前景」「背景」派一個做
 * 那件事的子代理。其他的回「收工」。
 */
async function serveWith(loop: string, serveDir?: string) {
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
    ...(serveDir !== undefined && { dir: serveDir }),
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
  const logFiles = () => {
    const sessions = join(running.home, 'sessions');
    return readdirSync(sessions, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => join(sessions, name));
  };

  return {
    running,
    say: (text: string, thread = 'a') => turn(client, thread, text),
    fork: async (state: ConversationState): Promise<string> => {
      const last = state.entries.findLast((entry) => entry.kind === 'ai');
      const forked = await client.threadFork('a', last?.messageId ?? '');
      if (forked.kind !== 'ok' || !forked.result.ok) throw new Error(JSON.stringify(forked));
      return forked.result.value.threadId;
    },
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
    async crash(meanwhile?: () => void, thread = 'a'): Promise<void> {
      const before = childrenRunning(running.pid, 'conversation-process');
      for (const pid of before) signalPid(pid, 'SIGKILL');
      const left = () =>
        childrenRunning(running.pid, 'conversation-process').filter((pid) => before.includes(pid));
      await expect.poll(left, { timeout: 15_000 }).toEqual([]);
      meanwhile?.();
      // 前台還沒發現它死了之前，連過去會被拒。
      const reopened = async () => {
        const events = await client.openEvents(thread).catch(() => undefined);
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
    /** 主對話或（第一個）子代理的日誌檔。 */
    logFile: (subagent: boolean): string =>
      logFiles().find((file) => isSubagentLog(file) === subagent)!,
    /**
     * 等停在核准的那次呼叫（它自己那份日誌的 `tool/call`）與主對話的 `approval/asked` 都寫進檔。畫面先看得到核准卡；只寫了前者就殺掉
     * 行程，看起來像送出過，只寫了後者或都沒寫，就沒有呼叫可判。
     */
    async parkedOnDisk(): Promise<void> {
      const parked = () => {
        const written = logFiles().map((file) => ({ file, lines: linesOf(file) }));
        const asked = written
          .filter(({ file }) => !isSubagentLog(file))
          .flatMap(({ lines }) => lines.filter(({ type }) => type === 'approval/asked'));
        const calls = written.flatMap(({ lines }) =>
          lines.filter(({ type, data }) => type === 'tool/call' && data.name === GATED),
        );
        return asked.some(({ data }) => calls.some((each) => each.data.callId === data.callId));
      };
      await expect.poll(parked, { timeout: 30_000 }).toBe(true);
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
        const { say, park, parkedOnDisk, answer, crash, unknown, started } = await serveWith(loop);
        await park(text);
        await parkedOnDisk();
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

    /** 先好好說一句，關掉整台（日誌才會寫完、也沒有人還開著它），接上一份同一步 `callId` 重複的舊日誌，再用同一個 home 起來。 */
    async function reopened(old: OldLog) {
      const before = await serveWith(loop);
      await before.say('嗨');
      const { child, home } = before.running;
      child.kill('SIGTERM');
      await new Promise((done) => child.once('exit', done));
      plant(before.logFile(false), old);
      const { running, say, crash, unknown, fork } = await serveWith(loop, resolve(home, '../..'));
      const state = await say('嗨');
      /** `<日誌> <工具>`。 */
      const listed = (): string[] =>
        unknown().map((line) => /日誌 "([^"]+)" .*工具 "([^"]+)"/u.exec(line)!.slice(1).join(' '));
      return { running, say, crash, listed, fork: () => fork(state) };
    }

    it.each([
      ['兩支一樣的 callId，一支做完、一支送出後當掉：兩支都列', TWO_CALLS, [FREE, FREE_SLOW]],
      ['task 與 MCP 同一個 callId：子代理准了送出後當掉的列得出來', TASK_AND_CALL, [GATED, FREE]],
      ['同一個 callId 的第二支晚起跑、送出後當掉：列得出來', LATE_CALL, [FREE_SLOW]],
    ] as const)(
      '舊日誌的同一步 callId 重複，%s；再重啟也一樣',
      async (_name, old, tools) => {
        const { running, say, crash, listed } = await reopened(old);
        const expected = tools.map((tool) => `${tool === GATED ? 'a/tools:old' : 'a'} ${tool}`);
        expect(listed()).toEqual(expected);
        await crash();
        expect(replies(await say('嗨')).at(-1)).toBe('收工');
        expect(listed()).toEqual([...expected, ...expected]);
        expect(running.log()).not.toContain(MARK);
      },
      180_000,
    );

    it('主對話與前景子代理同一個 callId，准了主對話那支、送出後當掉：原對話與分叉出去的都列', async () => {
      const { running, say, crash, listed, fork } = await reopened(SHARED_APPROVAL);
      expect(listed().sort()).toEqual([`a ${GATED}`, ...Array(2).fill(`a/tools:old ${GATED}`)]);
      const thread = await fork();
      await say('嗨', thread);
      const inFork = () => listed().filter((line) => line === `${thread} ${GATED}`);
      expect(inFork()).toHaveLength(1);
      await crash(undefined, thread);
      await say('嗨', thread);
      expect(inFork()).toHaveLength(2);
      expect(running.log()).not.toContain('這份算不出來');
    }, 180_000);

    it('背景子代理還在跑、主對話有人說話不算；當掉後接回算；日誌壞了說算不出來', async () => {
      const { running, say, send, crash, unknown, logFile } = await serveWith(loop);
      await send('背景慢', 1);
      await say('嗨');
      await say('嗨');
      expect(unknown()).toEqual([]);
      await crash();
      await say('嗨');
      expect(unknown()).toHaveLength(1);
      expect(unknown()[0]).toMatch(/日誌 "a\/[^"]+" seq \d+ .*沒有結果$/u);

      await crash(() => {
        const file = logFile(true);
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
