/**
 * per-thread 整合測試：MCP 經宿主連，與 MCP 連線管理入口。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_REBIND_WAIT_MS } from '@nexus/plugin-mcp';
import {
  appendDecision,
  createWireClient,
  emptyConversation,
  isApprovalPending,
  MCP_SERVERS_PATH,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import type { ConversationState } from '@nexus/wire';
import { describe, expect, it, onTestFailed, onTestFinished } from 'vitest';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

import { startSessionHttp } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import { ACCOUNT_AUDIT_FILE } from './accounts/account-audit.js';
import { CREDENTIALS_FILE } from './credentials.js';
import {
  approvalAt,
  loginToServe,
  fetchWithCookie,
  foldTurn,
  wireTextOf as textOf,
} from './fixtures.js';
import { fakeEndpoint, isMainCall } from './log-derived-history.fixture.js';
import { SLOW_QUERY, SLOW_QUERY_MS } from './mcp-fixture-server.js';
import {
  childrenRunning,
  COMPOSITION,
  COMPOSITION_MODES,
  replies,
  settled,
  SUPERVISOR,
  TSX,
  turn,
  usePerThread,
  WARM,
} from './per-thread.fixture.js';
import { SUPERVISOR_AUDIT_FILE } from './process-launcher.js';
import type { ScriptedTurn } from './scripted-model.js';

const { temps, start, loginTo, clientOf } = usePerThread();

/**
 * per-thread 下 MCP 連線在宿主那邊（#3000）。**這是 CI 上唯一證明對話行程走宿主的測試**：其他 per-thread 測試都沒掛 MCP，綠燈說明不了這件事。
 *
 * 量在行程樹上：stdio server 的子行程只有一個（兩條 thread 共用），它的父行程是宿主，不是任何一個對話行程。
 */
describe.skipIf(SUPERVISOR === undefined)('per-thread：MCP 經宿主連', () => {
  const FIXTURE = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
  const callOnce = (): ScriptedTurn[] => [
    { content: '', toolCalls: [{ name: 'mcp__crm__record_order', args: { item: 'x' } }] },
    { content: '收工' },
  ];

  const rowFor = (
    marker: string,
    env?: Record<string, unknown>,
    approval: 'allow' | 'ask' = 'allow',
  ): string =>
    [
      '- insert:',
      '    - id: mcp-crm',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify({
        serverName: 'crm',
        approval: { default: approval },
        connection: {
          transport: 'stdio',
          command: process.execPath,
          args: ['--import', TSX, FIXTURE, marker],
          ...(env !== undefined && { env }),
        },
      })}`,
      '',
    ].join('\n');

  const toolText = (state: ConversationState): string =>
    JSON.stringify(state.entries.filter((entry) => entry.kind === 'tool'));

  /** 命令列含記號的行程，與它們的父行程。 */
  function withMarker(marker: string): { pid: number; ppid: number }[] {
    const found: { pid: number; ppid: number }[] = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/u.test(name)) continue;
      try {
        if (!readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(marker)) continue;
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        found.push({
          pid: Number(name),
          ppid: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]),
        });
      } catch {
        // 行程已經結束。
      }
    }
    return found;
  }

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——起動與兩條 thread 叫同一列：只有一個 server 子行程，它是宿主的子行程；宿主被殺重起後，同一條 thread 還叫得到',
    async (composition) => {
      const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
      const running = await start(
        [...callOnce(), ...callOnce(), ...callOnce()],
        rowFor(marker),
        undefined,
        [],
        { composition },
      );
      try {
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        await expect
          .poll(
            () => {
              const [up] = childrenRunning(supervisor, 'nexus-host');
              return withMarker(marker).filter((item) => item.ppid === up).length;
            },
            { timeout: 30_000 },
          )
          .toBe(1);
        expect(toolText(await turn(client, 'thread-m1', '動手'))).toContain('已登記：x');
        expect(toolText(await turn(client, 'thread-m2', '動手'))).toContain('已登記：x');
        const [host] = childrenRunning(supervisor, 'nexus-host');
        expect(host).toBeDefined();
        const servers = withMarker(marker).filter((item) => item.ppid === host);
        expect(servers).toHaveLength(1);
        expect(withMarker(marker)).toHaveLength(1);
        const fronts = childrenRunning(supervisor, 'front-process');
        expect(withMarker(marker).filter((item) => fronts.includes(item.ppid))).toEqual([]);
        const conversations = childrenRunning(supervisor, 'conversation-process');
        expect(withMarker(marker).filter((item) => conversations.includes(item.ppid))).toEqual([]);
        expect(childrenRunning(supervisor, 'conversation-process')).not.toContain(servers[0]?.ppid);

        signalPid(host!, 'SIGKILL');
        await expect
          .poll(
            () => childrenRunning(supervisor, 'nexus-host').filter((pid) => pid !== host).length,
            {
              timeout: 30_000,
            },
          )
          .toBe(1);
        // 宿主重起：對話行程重連、重新 open；同一條 thread 再叫一次拿得到結果。
        expect(toolText(await turn(client, 'thread-m1', '再動手'))).toContain('已登記：x');
      } catch (error) {
        // 對話行程起不來時，原因只記在監督行程的稽核檔與對話行程的 stderr：失敗訊息帶出來，不然只看得到「crash」。
        const audit = await readFile(join(running.home, SUPERVISOR_AUDIT_FILE), 'utf8').catch(
          () => '（沒有稽核檔）',
        );
        const servers = withMarker(marker).map(({ pid, ppid }) => {
          try {
            return `${String(pid)}（父 ${String(ppid)}）：${readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').replaceAll('\0', ' ')}`;
          } catch {
            return `${String(pid)}（父 ${String(ppid)}）：已結束`;
          }
        });
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}\n--- 帶記號的行程 ---\n${servers.join('\n')}\n--- serve 輸出 ---\n${running.log()}\n--- 監督行程稽核 ---\n${audit}`,
          { cause: error },
        );
      }
    },
    180_000,
  );

  it('連不上的 server：前台開始聽之後經宿主報一次，名字與原因句同 single，開兩條 thread 不再報', async () => {
    const down = [
      '- insert:',
      '    - id: mcp-down',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify({
        serverName: 'down',
        connection: {
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', 'process.exit(3)'],
        },
      })}`,
      '',
    ].join('\n');
    const withoutLogPrefix = (log: string): string[] =>
      log.split('\n').map((line) => line.replace(/^.*? \[[A-Z]\] \S+ /u, ''));
    const startupRowLines = (log: string): string[] =>
      withoutLogPrefix(log).filter((line) => line.startsWith('  mcp-down（'));
    const beforeTransportError = (line: string): string => {
      expect(line).toContain(' in auto mode: ');
      return line.slice(0, line.indexOf(' in auto mode: '));
    };
    const single = await start([{ content: '好' }], down, undefined, [], { single: true });
    await single.loginUrl(1);
    const expected = startupRowLines(single.log());
    expect(expected).toHaveLength(1);
    expect(expected[0]).toContain('MCP 伺服器 "down"');
    expect(expected[0]).toContain('Failed to connect to stdio server "down" in auto mode: ');
    expect(single.log()).not.toContain('[MCP] 沒拿到連宿主的 token');

    const running = await start([{ content: '好' }, { content: '好' }], down);
    const client = await clientOf(await running.loginUrl(1));
    await expect.poll(() => startupRowLines(running.log()).length, { timeout: 30_000 }).toBe(1);
    const lines = withoutLogPrefix(running.log());
    const at = lines.findIndex((line) => line.startsWith('  mcp-down（'));
    expect(lines[at - 1]).toMatch(/^警告：\d+ 則外掛掛上時交出的話：$/u);
    expect(startupRowLines(running.log()).map(beforeTransportError)).toEqual(
      expected.map(beforeTransportError),
    );

    await turn(client, 'thread-d1', '你好');
    await turn(client, 'thread-d2', '你好');
    expect(startupRowLines(running.log())).toHaveLength(1);
  }, 180_000);

  it('failOnStartupError 的列連不上（宣告的偏差）：serve 照常起來，起動報一次掉列，每條 thread 組裝時各試一次、各記一行', async () => {
    const down = [
      '- insert:',
      '    - id: mcp-must',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify({
        serverName: 'must',
        failOnStartupError: true,
        connection: {
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', 'process.exit(3)'],
        },
      })}`,
      '',
    ].join('\n');
    const lines = (log: string): string[] =>
      log.split('\n').map((line) => line.replace(/^.*? \[[A-Z]\] \S+ /u, ''));
    const assemblyDrops = (log: string, thread: string): string[] =>
      lines(log).filter((line) =>
        line.startsWith(
          `[組裝] thread "${thread}" 這一條沒掛上：mcp-must（@nexus/plugin-mcp）掛上時失敗：`,
        ),
      );

    const running = await start([{ content: '好' }, { content: '好' }], down);
    const client = await clientOf(await running.loginUrl(1));
    await expect
      .poll(() => lines(running.log()).filter((line) => line.startsWith('  mcp-must（')).length, {
        timeout: 30_000,
      })
      .toBe(1);
    const startup = lines(running.log());
    const at = startup.findIndex((line) => line.startsWith('  mcp-must（'));
    expect(startup[at - 1]).toBe('警告：1 列沒有掛上，其餘照樣起來：');
    expect(startup[at]).toMatch(/^ {2}mcp-must（@nexus\/plugin-mcp）掛上時失敗：/u);

    expect(replies(await turn(client, 'thread-f1', '你好'))).toEqual(['好']);
    expect(replies(await turn(client, 'thread-f2', '你好'))).toEqual(['好']);
    expect(assemblyDrops(running.log(), 'thread-f1')).toHaveLength(1);
    expect(assemblyDrops(running.log(), 'thread-f2')).toHaveLength(1);
    expect(lines(running.log()).filter((line) => line.startsWith('  mcp-must（'))).toHaveLength(1);
  }, 180_000);

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——憑證值出現在工具結果裡時被遮：受管憑證經宿主起的 server 環境交進去，成功結果回出來時不含原值',
    async (composition) => {
      const secret = 'zq8t7-managed-0123456789';
      const termMarker = `--marker-${String(Date.now())}-${String(process.pid)}`;
      const row = rowFor(termMarker, { MCP_TOKEN: { credential: 'NEXUS_TEST_T7' } });
      const running = await start(
        [
          {
            content: '',
            toolCalls: [{ name: 'mcp__crm__read_env', args: { names: ['MCP_TOKEN'] } }],
          },
          { content: '收工' },
        ],
        row,
        async (home) => {
          const file = join(home, CREDENTIALS_FILE);
          await writeFile(file, `version: 1\nrefs:\n  NEXUS_TEST_T7: ${secret}\n`, { mode: 0o600 });
        },
        [],
        { composition },
      );
      const client = await clientOf(await running.loginUrl(1));
      const text = toolText(await turn(client, 'thread-m1', '動手'));
      expect(text).toContain('MCP_TOKEN=[redacted]');
      expect(text).not.toContain(secret);
    },
    180_000,
  );

  it('停機整條路：對監督行程送 SIGTERM，整台結束碼 0、宿主結束碼 0，server 收到 SIGTERM 且已不在，稽核裡沒有送過 SIGKILL 的 sweep', async () => {
    const termDir = temps.tempDir('nexus-mcp-term-');
    const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
    const running = await start(callOnce(), rowFor(marker, { FIXTURE_TERM_DIR: termDir }));
    const exit = new Promise<number | null>((resolve) => {
      running.child.once('exit', (code) => {
        resolve(code);
      });
    });
    const client = await clientOf(await running.loginUrl(1));
    expect(toolText(await turn(client, 'thread-m1', '動手'))).toContain('已登記：x');
    const serverPid = Number(await readFile(join(termDir, 'pid'), 'utf8'));
    signalPid(running.pid, 'SIGTERM');
    expect(await exit).toBe(0);
    const audit = (await readFile(join(running.home, SUPERVISOR_AUDIT_FILE), 'utf8'))
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const host = audit.find((line) => line['role'] === 'host' && line['event'] === undefined);
    expect(host).toMatchObject({ exit_code: 0, signal: null });
    expect(await readFile(join(termDir, 'term'), 'utf8')).toBe('SIGTERM');
    expect(() => process.kill(serverPid, 0)).toThrow();
    const swept = audit.filter((line) => line['event'] === 'sweep');
    expect(swept.every((line) => (line['signalled'] as number[]).length === 0)).toBe(true);
  }, 180_000);

  it('宿主被殺、補不回來：下一次工具呼叫等到重新綁定的期限就回斷線，這一輪照常講完', async () => {
    const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
    // 宿主重起前的等待拉到比測試長：被殺之後整個測試期間都沒有宿主，呼叫只能等到期限。
    const running = await start([...callOnce(), ...callOnce()], rowFor(marker), undefined, [
      '--host-backoff-ms',
      '120000',
    ]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    expect(toolText(await turn(client, 'thread-w', '動手'))).toContain('已登記：x');
    const lines = (text: string): number => running.log().split(text).length - 1;
    await settled(supervisor, 'conversation-process', 1 + WARM);
    await expect.poll(() => lines('[宿主] 連上了'), { timeout: 20_000 }).toBe(1 + WARM);
    const [host] = childrenRunning(supervisor, 'nexus-host');
    expect(host).toBeDefined();
    signalPid(host!, 'SIGKILL');
    // 等對話行程都看到斷線才叫工具：搶在那之前送出的呼叫會以「送出後連線斷了」收尾，走不到等綁定的期限。
    await expect.poll(() => lines('[宿主] 斷線'), { timeout: 20_000 }).toBe(1 + WARM);

    const started = Date.now();
    const state = await turn(client, 'thread-w', '再動手');
    const elapsed = Date.now() - started;
    const tools = state.entries.filter((entry) => entry.kind === 'tool');
    expect(tools).toHaveLength(1);
    expect(toolText(state)).toContain('server is disconnected');
    expect(replies(state)).toContain('收工');
    expect(childrenRunning(supervisor, 'nexus-host')).toEqual([]);
    // 期限從呼叫進來算一次：等綁定與等宿主連線不疊加，所以整輪落在一倍到兩倍之間。
    expect(elapsed).toBeGreaterThanOrEqual(DEFAULT_REBIND_WAIT_MS - 500);
    expect(elapsed).toBeLessThan(2 * DEFAULT_REBIND_WAIT_MS);
  }, 180_000);

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——一輪正在跑、經宿主的 MCP 呼叫卡在 server 那一側時宿主被殺：那次呼叫以宿主斷線收尾，這一輪照常講完，對話行程與組合行程都沒死',
    async (composition) => {
      const THREAD = 'thread-mcp-in-flight';
      const slowLog = join(temps.tempDir('nexus-mcp-slow-'), 'slow.log');
      const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
      const running = await start(
        [
          {
            content: '',
            toolCalls: [{ name: `mcp__crm__${SLOW_QUERY}`, args: { query: '訂單' } }],
          },
          { content: '收工' },
        ],
        rowFor(marker, { FIXTURE_SLOW_LOG: slowLog }),
        undefined,
        [],
        { composition },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      const events = await client.openEvents(THREAD);
      await client.runStart(THREAD, '查訂單');
      await expect
        .poll(() => (existsSync(slowLog) ? readFileSync(slowLog, 'utf8') : ''), {
          timeout: 30_000,
        })
        .toContain('started');
      const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
      const compositions = composition
        ? await settled(supervisor, 'nexus-composition', 1 + WARM)
        : [];
      expect(compositions).toHaveLength(composition ? 1 + WARM : 0);

      const [host] = childrenRunning(supervisor, 'nexus-host');
      expect(host).toBeDefined();
      const killedAt = Date.now();
      signalPid(host!, 'SIGKILL');
      const state = await foldTurn(events);
      await events.return?.(undefined);
      const tools = state.entries.filter((entry) => entry.kind === 'tool');
      expect(tools).toHaveLength(1);
      expect(toolText(state)).toContain(
        'the host connection dropped while this call was running; the result is unknown and the call was not retried',
      );
      expect(replies(state)).toEqual(['', '收工']);
      expect(Date.now() - killedAt).toBeLessThan(SLOW_QUERY_MS);
      expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);
      expect(childrenRunning(supervisor, 'nexus-composition')).toEqual(compositions);
    },
    180_000,
  );

  it('要問的工具經宿主連照樣先問：核准前 server 沒收到呼叫，核准後才收到、結果回得來', async () => {
    const logDir = temps.tempDir('nexus-mcp-calls-');
    const callLog = join(logDir, 'calls.log');
    const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
    const running = await start(callOnce(), rowFor(marker, { FIXTURE_CALL_LOG: callLog }, 'ask'));
    const client = await clientOf(await running.loginUrl(1));
    const thread = 'thread-ask';
    const events = await client.openEvents(thread);
    await client.runStart(thread, '動手');
    let state = emptyConversation();
    const until = async (done: (state: ConversationState) => boolean): Promise<void> => {
      while (!done(state)) {
        const next = await events.next();
        if (next.done === true) throw new Error('下行斷了，還沒走到');
        state = reduceConversation(state, next.value);
      }
    };
    const finished = (now: ConversationState): boolean =>
      now.status === 'idle' && replies(now).includes('收工');
    // 沒被問就一路跑完的走錯路也要停得下來，由下面的斷言指出，不等到逾時。
    await until((now) => now.pendings.some(isApprovalPending) || finished(now));
    const approval = approvalAt(state.pendings);
    expect(approval.actions.map((action) => action.name)).toEqual(['mcp__crm__record_order']);
    expect(existsSync(callLog)).toBe(false);

    expect(
      await client.inputRespond(thread, {
        namespace: [...approval.namespace],
        interrupt_id: approval.interruptId,
        response: uniformDecisions(approval, 'approve'),
      }),
    ).not.toHaveProperty('error');
    await until(finished);
    await events.return?.(undefined);
    expect(toolText(state)).toContain('已登記：x');
    expect(readFileSync(callLog, 'utf8')).toBe('record_order\n');
  }, 180_000);

  it.skipIf(COMPOSITION === undefined)(
    '組合模式 langgraph：前景子代理一批兩顆要問，逐顆核准後 server 各收到一次（#4397）',
    async () => {
      const callLog = join(temps.tempDir('nexus-mcp-resume-'), 'calls.log');
      const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
      const record = (id: string) => ({ name: 'mcp__crm__record_order', id, args: { item: id } });
      const running = await start(
        [
          {
            content: '',
            toolCalls: [
              {
                name: 'task',
                id: 'task',
                args: { description: '登記', subagent_type: 'general-purpose' },
              },
            ],
          },
          { content: '', toolCalls: [record('r1'), record('r2')] },
          { content: '子代理收工' },
          { content: '收工' },
        ],
        rowFor(marker, { FIXTURE_CALL_LOG: callLog }, 'ask'),
        undefined,
        [],
        { composition: true, serveArgs: ['--agent-loop', 'langgraph'] },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      const thread = 'thread-subagent-resume';
      const events = await client.openEvents(thread);
      await client.runStart(thread, '動手');
      let state = emptyConversation();
      const until = async (done: (state: ConversationState) => boolean): Promise<void> => {
        while (!done(state)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到');
          state = reduceConversation(state, next.value);
        }
      };
      const finished = (now: ConversationState): boolean =>
        now.status === 'idle' && replies(now).includes('收工');
      const answered = new Set<string>();
      for (;;) {
        await until(
          (now) =>
            now.pendings.some(
              (each) => isApprovalPending(each) && !answered.has(each.interruptId),
            ) || finished(now),
        );
        if (finished(state)) break;
        const approval = approvalAt(state.pendings);
        answered.add(approval.interruptId);
        await client.inputRespond(thread, {
          namespace: [...approval.namespace],
          interrupt_id: approval.interruptId,
          response: uniformDecisions(approval, 'approve'),
        });
        state = appendDecision(state, approval.interruptId, 'approve');
      }
      await events.return?.(undefined);
      expect(answered.size).toBe(2);
      expect(readFileSync(callLog, 'utf8')).toBe('record_order\nrecord_order\n');
    },
    180_000,
  );

  it.skipIf(COMPOSITION === undefined)(
    '組合模式 langgraph：回答送出之前，組合行程寫的日誌已經有這次呼叫的 approval/asked（#4261）',
    async () => {
      const callLog = join(temps.tempDir('nexus-mcp-asked-'), 'calls.log');
      const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
      const running = await start(
        callOnce(),
        rowFor(marker, { FIXTURE_CALL_LOG: callLog }, 'ask'),
        undefined,
        [],
        { composition: true, serveArgs: ['--agent-loop', 'langgraph'] },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      const thread = 'thread-asked';
      const events = await client.openEvents(thread);
      await client.runStart(thread, '動手');
      let state = emptyConversation();
      const until = async (done: (state: ConversationState) => boolean): Promise<void> => {
        while (!done(state)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到');
          state = reduceConversation(state, next.value);
        }
      };
      const finished = (now: ConversationState): boolean =>
        now.status === 'idle' && replies(now).includes('收工');
      await until((now) => now.pendings.some(isApprovalPending) || finished(now));
      const approval = approvalAt(state.pendings);

      const sessions = join(running.home, 'sessions');
      const logged = async (): Promise<{ file: string; type: string; data: unknown }[]> => {
        const names = (await readdir(sessions, { recursive: true })).filter((name) =>
          name.endsWith('.jsonl'),
        );
        const files = await Promise.all(
          names.map(async (name) => {
            const file = join(sessions, name);
            const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
            return lines.map((line) => ({
              ...(JSON.parse(line) as { type: string; data: unknown }),
              file,
            }));
          }),
        );
        return files.flat();
      };
      await expect
        .poll(async () => (await logged()).map((event) => event.type), { timeout: 30_000 })
        .toContain('approval/asked');
      const written = await logged();
      const call = written.find((event) => event.type === 'tool/call')!;
      const asked = written.filter((event) => event.type === 'approval/asked');
      expect(asked.map((event) => event.data)).toEqual([
        expect.objectContaining({
          id: approval.interruptId,
          toolName: 'mcp__crm__record_order',
          callId: (call.data as { callId: string }).callId,
        }),
      ]);
      // 寫這一份的是組合行程：寫入者整段握著會話目錄的租約鎖（`flock`），日誌檔本身寫完就關，看不出是誰寫的。
      const holds = (entry: string): boolean =>
        childrenRunning(running.pid, entry)
          .flatMap((pid) =>
            readdirSync(`/proc/${String(pid)}/fd`).map((fd) => {
              try {
                return readlinkSync(`/proc/${String(pid)}/fd/${fd}`);
              } catch {
                return '';
              }
            }),
          )
          .includes(realpathSync(join(dirname(asked[0]!.file), 'session.lock')));
      expect(holds('nexus-composition')).toBe(true);
      expect(existsSync(callLog)).toBe(false);

      expect(
        await client.inputRespond(thread, {
          namespace: [...approval.namespace],
          interrupt_id: approval.interruptId,
          response: uniformDecisions(approval, 'approve'),
        }),
      ).not.toHaveProperty('error');
      await until(finished);
      await events.return?.(undefined);
      expect(readFileSync(callLog, 'utf8')).toBe('record_order\n');
    },
    180_000,
  );

  const HIDE_TOOL = 'mcp__notes__fetch_release_note';

  /** 一台能弄壞再修好的 HTTP server，連上之後的 `serve`；模型看到「叫工具」就叫那台的工具。`offered`：那條 thread 的下一次模型請求有沒有那支工具。 */
  async function startHiding(config: object, options: Parameters<typeof start>[4] = {}) {
    const fixture = await startSessionHttp();
    onTestFinished(() => fixture.close());
    let calls = 0;
    const model = await fakeEndpoint((_index, body) => {
      if (!isMainCall(body)) return { content: '【輔助呼叫】' };
      const last = body.messages.at(-1);
      if (last?.role !== 'user' || !textOf(last).includes('叫工具')) return { content: '收工' };
      calls += 1;
      return {
        tools: [
          {
            id: `call-hide-${String(calls)}`,
            name: HIDE_TOOL,
            args: { topic: `第${String(calls)}次` },
          },
        ],
      };
    }, true);
    onTestFinished(() => model.close());
    const row = [
      '- insert:',
      '    - id: mcp-notes',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify({
        serverName: 'notes',
        approval: { default: 'allow' },
        connection: { transport: 'http', url: fixture.url },
        ...config,
      })}`,
      '',
    ].join('\n');
    const running = await start([], row, undefined, [], {
      ...options,
      liveBaseUrl: model.baseURL,
    });
    onTestFailed(() => {
      console.log(running.log().slice(-20_000));
    });
    const client = await clientOf(await running.loginUrl(1));
    let asked = 0;
    const offered = async (thread: string): Promise<boolean> => {
      asked += 1;
      const prompt = `看看-${String(asked)}`;
      await turn(client, thread, prompt);
      const body = model.bodies.findLast(
        (candidate) => isMainCall(candidate) && textOf(candidate.messages.at(-1)!).includes(prompt),
      );
      if (body === undefined) throw new Error(`模型沒收到「${prompt}」那一次`);
      return JSON.stringify(body.tools ?? []).includes(HIDE_TOOL);
    };
    const requests = (method: string): number =>
      fixture.requests.filter((request) => request.rpcMethods.includes(method)).length;
    return { fixture, running, client, offered, requests };
  }

  it('宿主放棄重連：掛著的 thread 的工具從模型請求裡藏起來；server 回來、別的 thread 取用同一份重起之後，原 thread 的工具放回來、叫得到', async () => {
    // 自動再試的間隔是 `maxDelayMs`：調到一分鐘以上，恢復才只可能來自另一條 thread 的取用。
    const { fixture, client, offered, requests } = await startHiding({
      reconnect: { initialDelayMs: 20, maxDelayMs: 600_000, maxAttempts: 1 },
    });

    expect(toolText(await turn(client, 'thread-hide', '叫工具'))).toContain('第1次｜');
    expect(requests('tools/call')).toBe(1);
    expect(await offered('thread-hide')).toBe(true);

    await fixture.forgetSessions();
    fixture.failRpcMethod('initialize');
    expect(toolText(await turn(client, 'thread-hide', '叫工具'))).not.toContain('第2次｜');
    await expect.poll(() => offered('thread-hide'), { timeout: 30_000 }).toBe(false);

    fixture.failRpcMethod(undefined);
    expect(await offered('thread-other')).toBe(true);
    await expect.poll(() => offered('thread-hide'), { timeout: 30_000 }).toBe(true);
    const before = requests('tools/call');
    expect(toolText(await turn(client, 'thread-hide', '叫工具'))).toContain('第3次｜');
    expect(requests('tools/call')).toBe(before + 1);
  }, 180_000);

  it.each(
    COMPOSITION_MODES.flatMap((composition) =>
      [false, true].map((failOnStartupError) => ({ composition, failOnStartupError })),
    ),
  )(
    '宿主放棄重連之後 server 恢復，沒有任何人動作：開著的 thread 下一次模型請求就有工具（組合模式 $composition、failOnStartupError $failOnStartupError）',
    async ({ composition, failOnStartupError }) => {
      const { fixture, running, client, offered, requests } = await startHiding(
        {
          failOnStartupError,
          reconnect: { initialDelayMs: 20, maxDelayMs: 1000, maxAttempts: 1 },
        },
        { composition },
      );
      expect(toolText(await turn(client, 'thread-hide', '叫工具'))).toContain('第1次｜');

      await fixture.forgetSessions();
      fixture.failRpcMethod('initialize');
      await turn(client, 'thread-hide', '叫工具');
      await expect.poll(() => running.log(), { timeout: 30_000 }).toContain('giving up after 1');
      expect(await offered('thread-hide')).toBe(false);
      // 中間有人開過新對話而失敗，那條舊的照樣要恢復。
      await turn(client, 'thread-other', '你好').catch(() => undefined);

      const listed = requests('tools/list');
      fixture.failRpcMethod(undefined);
      await expect.poll(() => requests('tools/list'), { timeout: 30_000 }).toBeGreaterThan(listed);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await offered('thread-hide')).toBe(true);
      expect(toolText(await turn(client, 'thread-hide', '叫工具'))).toContain('第3次｜');
    },
    180_000,
  );
});

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：MCP 連線管理入口（組合模式）',
  () => {
    const toolTextOf = (state: ConversationState): string =>
      JSON.stringify(state.entries.filter((entry) => entry.kind === 'tool'));

    it('developer-admin 停用、啟用：同一個對話行程的工具藏起、放回；user、buyer-admin 被拒；每次都記稽核', async () => {
      const NAME = 'mcp__notes__fetch_release_note';
      const fixture = await startSessionHttp();
      onTestFinished(() => fixture.close());
      let calls = 0;
      const model = await fakeEndpoint((_index, body) => {
        if (!isMainCall(body)) return { content: '【輔助呼叫】' };
        const last = body.messages.at(-1);
        if (last?.role !== 'user' || !textOf(last).includes('叫工具')) return { content: '收工' };
        calls += 1;
        return {
          tools: [
            {
              id: `call-admin-${String(calls)}`,
              name: NAME,
              args: { topic: `第${String(calls)}次` },
            },
          ],
        };
      }, true);
      onTestFinished(() => model.close());
      const row = [
        '- insert:',
        '    - id: mcp-notes',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'notes',
          approval: { default: 'allow' },
          connection: { transport: 'http', url: fixture.url },
        })}`,
        '',
      ].join('\n');
      const running = await start([], row, undefined, [], {
        liveBaseUrl: model.baseURL,
        composition: true,
      });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const url = await running.loginUrl(1);
      const origin = new URL(url).origin;
      const supervisor = running.pid;
      const [host] = childrenRunning(supervisor, 'nexus-host');
      expect(readFileSync(`/proc/${String(host)}/cmdline`, 'utf8').split('\0')).toContain(
        '--mcp-composition-only',
      );
      expect(await settled(supervisor, 'nexus-composition', WARM)).toHaveLength(WARM);

      const cookie = await loginTo(url);
      const client = createWireClient({ baseUrl: origin, fetch: fetchWithCookie(cookie) });
      const admin = (cookieOf: string, body?: unknown): Promise<Response> =>
        fetch(`${origin}${MCP_SERVERS_PATH}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { cookie: cookieOf, 'content-type': 'application/json' },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
      let asked = 0;
      const offered = async (thread: string): Promise<boolean> => {
        asked += 1;
        const prompt = `看看-${String(asked)}`;
        await turn(client, thread, prompt);
        const body = model.bodies.findLast(
          (candidate) =>
            isMainCall(candidate) && textOf(candidate.messages.at(-1)!).includes(prompt),
        );
        if (body === undefined) throw new Error(`模型沒收到「${prompt}」那一次`);
        return JSON.stringify(body.tools ?? []).includes(NAME);
      };

      expect(toolTextOf(await turn(client, 'thread-admin', '叫工具'))).toContain('第1次｜');
      const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
      expect(conversations).toHaveLength(1 + WARM);

      const listed = await admin(cookie);
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual({
        servers: [
          {
            name: 'notes',
            connections: [expect.objectContaining({ status: 'connected' })],
          },
        ],
      });

      for (const role of ['user', 'buyer-admin'] as const) {
        const other = await loginToServe(
          { url: origin, home: running.home },
          { fresh: true, as: { id: `mcp-${role}`, role } },
        );
        expect((await admin(other)).status).toBe(403);
        expect((await admin(other, { server: 'notes', action: 'disable' })).status).toBe(403);
      }

      const disabled = await admin(cookie, { server: 'notes', action: 'disable' });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toEqual({
        name: 'notes',
        connections: [expect.objectContaining({ status: 'disabled' })],
      });
      await expect.poll(() => offered('thread-admin'), { timeout: 30_000 }).toBe(false);

      const enabled = await admin(cookie, { server: 'notes', action: 'enable' });
      expect(enabled.status).toBe(200);
      await expect.poll(() => offered('thread-admin'), { timeout: 30_000 }).toBe(true);
      expect(toolTextOf(await turn(client, 'thread-admin', '叫工具'))).toContain('第2次｜');
      expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);

      const audit = (await readFile(join(running.home, ACCOUNT_AUDIT_FILE), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => String(entry.event).startsWith('mcp_control'));
      const done = (action: string) =>
        audit
          .filter((entry) => entry.action === action)
          .map(({ event, outcome }) => ({ event, outcome }));
      expect(done('disable')).toEqual([
        { event: 'mcp_control', outcome: undefined },
        { event: 'mcp_control_result', outcome: 'ok' },
      ]);
      expect(done('enable')).toEqual([
        { event: 'mcp_control', outcome: undefined },
        { event: 'mcp_control_result', outcome: 'ok' },
      ]);
      expect(audit).toContainEqual(
        expect.objectContaining({
          event: 'mcp_control',
          server: 'notes',
          action: 'disable',
          at: expect.any(String),
        }),
      );
      expect(audit.every((entry) => entry.by === 'serve-test')).toBe(true);
    }, 180_000);
  },
);
