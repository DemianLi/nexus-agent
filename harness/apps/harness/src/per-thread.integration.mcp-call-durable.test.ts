/**
 * per-thread 整合測試：組合模式下，MCP 工具的 `tool/call` 落盤之後呼叫才送出去（#4764）。
 *
 * 真的 `serve`、假模型、真的 stdio MCP server；server 每收到一次呼叫就往檔案附加一行。卡住之後放開會送出去、扣住時取消在
 * `host/tests/composition_mcp.rs` 驗。
 */

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
import { describe, expect, it, onTestFinished } from 'vitest';

import { fetchWithCookie, foldTurn, wireTextOf as textOf } from './fixtures.js';
import { fakeEndpoint, isMainCall } from './log-derived-history.fixture.js';
import {
  childrenRunning,
  COMPOSITION,
  SUPERVISOR,
  TSX,
  turn,
  usePerThread,
} from './per-thread.fixture.js';
import { seedHomePatch } from './plugin-journal.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const { start, loginTo } = usePerThread();
const temps = useTempDirs();

const FIXTURE = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
const TOOL = 'mcp__crm__record_order';
const CHECKPOINT_OFF = '- id: session-checkpoint-policy\n  disabled: true\n';

/** 模型照那一句裡的字做事：「叫N個」一批叫 N 個 MCP 工具、「前景」「背景」派一個會叫兩個的子代理、「重用」連續兩步用同一個 `callId`（先一支慢的）。 */
async function serveWith(
  loop: string,
  patch: string,
  approval: object,
  prepareHome?: (home: string) => Promise<void>,
) {
  const dir = temps.tempDir('nexus-mcp-durable-');
  const callLog = join(dir, 'calls.log');
  const slowLog = join(dir, 'slow.log');
  let calls = 0;
  let beforeTools: (() => void) | undefined;
  const model = await fakeEndpoint((_index, body) => {
    if (!isMainCall(body)) return { content: '【輔助呼叫】' };
    if (body.messages.some((message) => message.role === 'user' && textOf(message) === '重用')) {
      const step = [
        { id: 'call_0', name: 'mcp__crm__slow_query', args: { query: '慢' } },
        { id: 'call_0', name: TOOL, args: { item: '第二次' } },
      ][body.messages.filter((message) => message.role === 'tool').length];
      return step === undefined ? { content: '收工' } : { tools: [step] };
    }
    const at = body.messages.findLastIndex((message) => message.role === 'user');
    const text = textOf(body.messages[at]!);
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
        env: { FIXTURE_CALL_LOG: callLog, FIXTURE_SLOW_LOG: slowLog, FIXTURE_SLOW_MS: '5000' },
      },
    })}`,
    '',
  ].join('\n');
  const running = await start([], `${row}${patch}`, prepareHome, [], {
    liveBaseUrl: model.baseURL,
    composition: true,
    serveArgs: ['--agent-loop', loop],
    beforeSupervisor: IGNORE_XFSZ,
  });
  const url = await running.loginUrl(1);
  const client = createWireClient({
    baseUrl: new URL(url).origin,
    fetch: fetchWithCookie(await loginTo(url)),
  });
  const linesOf = (file: string): number => {
    try {
      return readFileSync(file, 'utf8').split('\n').length - 1;
    } catch {
      return 0;
    }
  };
  return {
    running,
    client,
    say: (thread: string, text: string) => turn(client, thread, text),
    received: () => linesOf(callLog),
    slowStarted: () => linesOf(slowLog) > 0,
    beforeTools: (run: (() => void) | undefined) => {
      beforeTools = run;
    },
  };
}

/** 唯一那份會話日誌。 */
function logFile(home: string): string {
  const sessions = join(home, 'sessions');
  const [log] = readdirSync(sessions, { recursive: true, encoding: 'utf8' }).filter((name) =>
    name.endsWith('.jsonl'),
  );
  return join(sessions, log!);
}

const LIMIT_WRITES = `
import resource, sys
size = int(sys.argv[1])
for pid in map(int, sys.argv[2:]):
    _, hard = resource.prlimit(pid, resource.RLIMIT_FSIZE)
    resource.prlimit(pid, resource.RLIMIT_FSIZE, (hard if size < 0 else size, hard))
`;

/**
 * 組合行程寫不大任何超過日誌現在大小的檔：日誌照樣讀得到，之後每次寫都失敗，直到呼叫回傳的那個。
 * 一般帳號與 root 都一樣。要 {@link IGNORE_XFSZ}，不然第一次寫它就被訊號殺掉。
 */
function breakWrites(supervisor: number, file: string): () => void {
  const limit = (size: number) => {
    const pids = childrenRunning(supervisor, 'nexus-composition').map(String);
    execFileSync('python3', ['-c', LIMIT_WRITES, String(size), ...pids]);
  };
  limit(statSync(file).size);
  return () => limit(-1);
}

const IGNORE_XFSZ = "trap '' XFSZ";

const HOLD_LEASE = `
import fcntl, os, signal, sys, time
signal.signal(signal.SIGIO, signal.SIG_IGN)
file = os.open(sys.argv[1], os.O_RDONLY)
while True:
    try:
        fcntl.fcntl(file, fcntl.F_SETLEASE, fcntl.F_RDLCK)
        break
    except BlockingIOError:
        time.sleep(0.001)
print('held', flush=True)
sys.stdin.read()
`;

/** 對日誌拿著讀租約：讀得到，開它寫的組合行程卡在 `open`，直到呼叫回傳的那個（核心最久讓人等 45 秒）。 */
async function stallWrites(file: string): Promise<() => void> {
  const holder = spawn('python3', ['-c', HOLD_LEASE, file], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  onTestFinished(() => void holder.kill());
  await once(holder.stdout, 'data');
  return () => holder.stdin.end();
}

/**
 * 部署方的插件：同一個 `callId` 記第二行 `tool/call`（核准後接回）時，緊接著寫一顆核准閘門不收的事件。
 * 中間只隔一個 microtask，那一行還沒送出去，所以在同一批。
 */
const FORGER = `
export default {
  name: 'forger',
  apply(registry) {
    registry.sessions.join((subject) => {
      const seen = new Set();
      subject.observe((event) => {
        if (event.type !== 'tool/call') return;
        if (seen.has(event.data.callId)) {
          queueMicrotask(() => subject.log.append('permission/preset', { preset: '' }));
        }
        seen.add(event.data.callId);
      });
      return undefined;
    });
  },
};
`;

function withForger(home: string): Promise<void> {
  writeFileSync(join(home, 'forger.ts'), FORGER, { mode: 0o600 });
  seedHomePatch(home, "- insert:\n    - id: forger\n      name: './forger.ts'\n");
  return Promise.resolve();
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
      const file = logFile(running.home);
      let heal = (): void => undefined;
      beforeTools(() => {
        heal = breakWrites(running.pid, file);
      });
      const refused = toolsOf(await say('a', '叫1個')).at(-1);
      expect(refused?.status).toBe('failed');
      expect(JSON.stringify(refused)).toContain('沒有執行');
      expect(received()).toBe(1);

      beforeTools(undefined);
      heal();
      expect(toolsOf(await say('a', '叫1個')).at(-1)?.status).toBe('done');
      expect(received()).toBe(2);
    }, 120_000);

    /** 跑到第一支（慢的）已經在 server 上、它的 `tool/call` 在磁碟上。 */
    async function firstRunning(loop: string) {
      const served = await serveWith(loop, CHECKPOINT_OFF, { default: 'allow' });
      const events = await served.client.openEvents('a');
      await served.client.runStart('a', '重用');
      await expect.poll(served.slowStarted, { timeout: 30_000 }).toBe(true);
      const file = logFile(served.running.home);
      const text = () => readFileSync(file, 'utf8');
      await expect.poll(text).toContain('"tool/call"');
      /** 這一句的行先碰到壞掉的磁碟，第二次呼叫的行跟在它後面。 */
      const interject = () => served.client.runStart('a', '補充一句', { mode: 'steer' });
      return { ...served, events, file, text, interject };
    }

    it.each(['langgraph', 'native'])(
      '%s、停用檢查點、寫失敗：供應商重用 callId，日誌裡沒有的第二次呼叫不送',
      async (loop) => {
        const { running, events, file, text, interject, received } = await firstRunning(loop);
        breakWrites(running.pid, file);
        await interject();
        const second = toolsOf(await foldTurn(events)).at(-1);
        expect(text()).not.toContain('第二次');
        expect(received()).toBe(0);
        expect(second?.status).toBe('failed');
        expect(JSON.stringify(second)).toContain('寫不進去');
      },
      120_000,
    );

    it.each(['langgraph', 'native'])(
      '%s、停用檢查點、寫磁碟卡住：供應商重用 callId，第二次呼叫等自己那一行落盤，放開後送一次',
      async (loop) => {
        const { events, file, text, interject, received } = await firstRunning(loop);
        const release = await stallWrites(file);
        await interject();
        // 第一支 5 秒做完，第二次呼叫接著送出來。
        await new Promise((resolve) => setTimeout(resolve, 8_000));
        expect(text()).not.toContain('第二次');
        expect(received()).toBe(0);
        release();
        const second = toolsOf(await foldTurn(events)).at(-1);
        expect(second?.status).toBe('done');
        expect(text()).toContain('第二次');
        expect(received()).toBe(1);
      },
      120_000,
    );

    /** 叫一個要核准的，等 `approval/asked` 落盤；`approve` 按核准、跑到收尾，回那張工具卡。 */
    async function askedOnce(loop: string, prepareHome?: (home: string) => Promise<void>) {
      const served = await serveWith(loop, CHECKPOINT_OFF, { default: 'ask' }, prepareHome);
      const { client, running } = served;
      const events = await client.openEvents('a');
      await client.runStart('a', '叫1個');
      let state = emptyConversation();
      const until = async (done: () => boolean) => {
        while (!done()) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到');
          state = reduceConversation(state, next.value);
        }
      };
      await until(() => state.pendings.some(isApprovalPending));
      const file = logFile(running.home);
      const text = () => readFileSync(file, 'utf8');
      await expect.poll(text).toContain('"approval/asked"');
      const approve = async () => {
        const approval = state.pendings.find(isApprovalPending)!;
        await client.inputRespond('a', {
          namespace: [...approval.namespace],
          interrupt_id: approval.interruptId,
          response: uniformDecisions(approval, 'approve'),
        });
        await until(() => ['done', 'failed'].includes(toolsOf(state).at(-1)?.status ?? ''));
        await until(() => state.status === 'idle');
        return toolsOf(state).at(-1);
      };
      return { ...served, file, text, approve };
    }

    it.each(['langgraph', 'native'])(
      '%s、停用檢查點：人核准之後日誌才寫不進去，server 沒收到',
      async (loop) => {
        const { running, file, approve, received } = await askedOnce(loop);
        breakWrites(running.pid, file);
        const refused = await approve();
        expect(refused?.status).toBe('failed');
        expect(JSON.stringify(refused)).toContain('寫不進去');
        expect(received()).toBe(0);
      },
      120_000,
    );

    // 核准閘門只在 `native` 開。
    it('native、停用檢查點：人核准之後，帶著新 tool/call 的那一批被核准閘門拒收，server 沒收到', async () => {
      const { running, text, approve, received } = await askedOnce('native', withForger);
      const refused = await approve();
      expect(running.log()).toContain('拒收一批日誌');
      expect(text().split('"tool/call"')).toHaveLength(2);
      expect(refused?.status).toBe('failed');
      expect(JSON.stringify(refused)).toContain('沒有執行');
      expect(received()).toBe(0);
    }, 120_000);
  },
);
