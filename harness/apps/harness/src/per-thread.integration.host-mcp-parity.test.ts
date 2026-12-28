/**
 * per-thread 整合測試：對話行程連宿主，與組合模式下的 MCP 行為同開關關。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { publicToolName } from '@nexus/plugin-mcp';
import {
  answerResponse,
  emptyConversation,
  isApprovalPending,
  QUESTION_PENDING_KIND,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import type { ConversationState, WireClient } from '@nexus/wire';
import { describe, expect, it, onTestFailed, onTestFinished } from 'vitest';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

import { startModernHttp } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import type { RecordedRequest } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import { approvalAt, foldTurn } from './fixtures.js';
import { fakeEndpoint, mainOnly } from './log-derived-history.fixture.js';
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
import type { Running } from './per-thread.fixture.js';
import { HOST_PLUGINS_FILE, SUPERVISOR_AUDIT_FILE } from './process-launcher.js';
import type { ScriptedTurn } from './scripted-model.js';

const { temps, start, clientOf } = usePerThread();

describe.skipIf(SUPERVISOR === undefined)('per-thread：對話行程連宿主', () => {
  const count = (log: string, text: string) => log.split(text).length - 1;
  const compositionUp = (n: number): string => `nexus-composition: 連上宿主（第 ${String(n)} 次）`;

  function endedFor(home: string, thread: string): Record<string, unknown>[] {
    let text: string;
    try {
      text = readFileSync(join(home, SUPERVISOR_AUDIT_FILE), 'utf8');
    } catch {
      return [];
    }
    return text
      .split('\n')
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch {
          return [];
        }
      })
      .filter((record) => record['event'] === undefined && record['thread'] === thread);
  }

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——對話行程用監督行程給的 socket 與 token 連上宿主；宿主被殺，重起之後對話行程（與組合行程）自己重連，對話不斷',
    async (composition) => {
      const running = await start(
        [{ content: '第一輪。' }, { content: '第二輪。' }],
        '',
        undefined,
        [],
        { composition },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      expect(readFileSync(`/proc/${String(supervisor)}/cmdline`, 'utf8').split('\0')).not.toContain(
        '--capacity',
      );
      expect(running.log()).toMatch(/容量 \d+ 個對話行程（記憶體上限 \d+ MiB）/u);
      expect(replies(await turn(client, 'thread-h', '你好'))).toEqual(['第一輪。']);
      const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
      const compositions = composition
        ? await settled(supervisor, 'nexus-composition', 1 + WARM)
        : [];
      expect(compositions).toHaveLength(composition ? 1 + WARM : 0);
      await expect
        .poll(() => count(running.log(), '[宿主] 連上了'), { timeout: 20_000 })
        .toBe(1 + WARM);
      await expect
        .poll(() => count(running.log(), compositionUp(1)), { timeout: 20_000 })
        .toBe(compositions.length);

      const [host] = childrenRunning(supervisor, 'nexus-host');
      expect(host).toBeDefined();
      signalPid(host!, 'SIGKILL');
      await expect
        .poll(() => count(running.log(), '[宿主] 斷線'), { timeout: 20_000 })
        .toBe(1 + WARM);
      await expect
        .poll(() => count(running.log(), '[宿主] 連上了'), { timeout: 30_000 })
        .toBe(2 * (1 + WARM));
      await expect
        .poll(() => count(running.log(), compositionUp(2)), { timeout: 30_000 })
        .toBe(compositions.length);
      expect(childrenRunning(supervisor, 'nexus-host')).not.toContain(host);
      expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);
      expect(childrenRunning(supervisor, 'nexus-composition')).toEqual(compositions);
      expect(replies(await turn(client, 'thread-h', '再一輪'))).toEqual(['第二輪。']);
    },
    180_000,
  );

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——一輪正在跑時宿主被殺：這一輪照常串完、回覆完整，對話行程與組合行程都沒換、沒有收屍紀錄，同一條 thread 下一輪照常',
    async (composition) => {
      const THREAD = 'thread-host-mid-turn';
      const reply = `宿主死掉時還在串的回覆${'，還在串'.repeat(10)}。`;
      let finishReply = (): void => {};
      const held = new Promise<void>((resolve) => (finishReply = resolve));
      let reachedModel = (): void => {};
      const reached = new Promise<void>((resolve) => (reachedModel = resolve));
      const model = await fakeEndpoint(
        mainOnly((k) => {
          if (k > 0) return { content: '宿主重起之後的下一輪。' };
          reachedModel();
          return { content: reply, delayUntil: held };
        }),
        true,
      );
      onTestFinished(async () => {
        finishReply();
        await model.close();
      });
      const running = await start([], '', undefined, [], {
        liveBaseUrl: model.baseURL,
        composition,
      });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      const events = await client.openEvents(THREAD);
      await client.runStart(THREAD, '你好');
      await Promise.race([
        reached,
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error(`60 秒內模型沒收到主呼叫：\n${running.log()}`)),
            60_000,
          ).unref(),
        ),
      ]);
      const runningInList = async (): Promise<boolean | undefined> => {
        const outcome = await client.listThreads();
        if (outcome.kind !== 'ok') return undefined;
        return outcome.result.items.find(({ threadId }) => threadId === THREAD)?.running;
      };
      await expect.poll(runningInList, { timeout: 20_000 }).toBe(true);
      const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
      const compositions = composition
        ? await settled(supervisor, 'nexus-composition', 1 + WARM)
        : [];
      expect(compositions).toHaveLength(composition ? 1 + WARM : 0);
      await expect
        .poll(() => count(running.log(), '[宿主] 連上了'), { timeout: 20_000 })
        .toBe(1 + WARM);
      await expect
        .poll(() => count(running.log(), compositionUp(1)), { timeout: 20_000 })
        .toBe(compositions.length);

      const [host] = childrenRunning(supervisor, 'nexus-host');
      expect(host).toBeDefined();
      signalPid(host!, 'SIGKILL');
      await expect
        .poll(() => count(running.log(), '[宿主] 斷線'), { timeout: 20_000 })
        .toBe(1 + WARM);
      await expect
        .poll(
          () => childrenRunning(supervisor, 'nexus-host').filter((pid) => pid !== host).length,
          { timeout: 30_000 },
        )
        .toBe(1);
      await expect
        .poll(() => count(running.log(), '[宿主] 連上了'), { timeout: 30_000 })
        .toBe(2 * (1 + WARM));
      await expect
        .poll(() => count(running.log(), compositionUp(2)), { timeout: 30_000 })
        .toBe(compositions.length);
      expect(await runningInList()).toBe(true);
      finishReply();

      const state = await foldTurn(events);
      await events.return?.(undefined);
      expect(replies(state)).toEqual([reply]);
      expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);
      expect(childrenRunning(supervisor, 'nexus-composition')).toEqual(compositions);
      expect(endedFor(running.home, THREAD)).toEqual([]);
      expect(replies(await turn(client, THREAD, '再一輪'))).toEqual(['宿主重起之後的下一輪。']);
    },
    180_000,
  );

  it('宿主讀到的 host-plugins.json 壞了：宿主起不來，整台以 5 結束、stderr 寫明宿主設定壞了', async () => {
    // 啟動器會整份重寫 home 裡的清單，所以壞檔要在它寫完之後、監督行程起宿主之前蓋上去（包裝腳本）。
    const running = await start([], '', undefined, [], {
      beforeSupervisor: `printf '%s' '{ 不是 JSON' > "$NEXUS_AGENT_HOME/${HOST_PLUGINS_FILE}"`,
    });
    const code = await new Promise<number | null>((resolve) => running.child.once('exit', resolve));
    expect(code).toBe(5);
    expect(running.log()).toContain('宿主設定壞了');
  }, 180_000);

  it('home 底下的 host-plugins.json 是手放的壞檔：啟動器照環境重寫，整台照常起來', async () => {
    const running = await start([{ content: '好。' }], '', async (home) => {
      await writeFile(join(home, HOST_PLUGINS_FILE), '{ 不是 JSON', 'utf8');
    });
    const client = await clientOf(await running.loginUrl(1));
    expect(replies(await turn(client, 'thread-p', '你好'))).toEqual(['好。']);
    expect(running.log()).not.toContain('宿主設定壞了');
  }, 180_000);

  it('host-plugins.json 的位置被一個目錄佔住、清單寫不進去：serve 起不來，錯誤指名那個檔', async () => {
    const running = await start([], '', async (home) => {
      await mkdir(join(home, HOST_PLUGINS_FILE));
    });
    const code = await new Promise<number | null>((resolve) => running.child.once('exit', resolve));
    expect(code).not.toBe(0);
    expect(running.log()).toContain('寫不了宿主的插件清單');
    expect(running.log()).toContain(HOST_PLUGINS_FILE);
  }, 180_000);
});

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：組合模式下的 MCP 行為同開關關（#3865）',
  () => {
    const MODES = [
      ['開關關', false],
      ['開關開', true],
    ] as const;

    const notesRow = (url: string, approval: Record<string, unknown>): string =>
      [
        '- insert:',
        '    - id: mcp',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'notes',
          approval,
          connection: { transport: 'http', url },
        })}`,
        '',
      ].join('\n');

    const PING = publicToolName('notes', 'legacy.ping');

    const toolCalls = (fixture: { requests: readonly RecordedRequest[] }): RecordedRequest[] =>
      fixture.requests.filter((request) => request.rpcMethods.includes('tools/call'));

    const toolText = (state: ConversationState): string =>
      JSON.stringify(state.entries.filter((entry) => entry.kind === 'tool'));

    const finished = (state: ConversationState): boolean =>
      state.status === 'idle' && replies(state).includes('收工');

    async function drive(client: WireClient, thread: string, text: string) {
      const events = await client.openEvents(thread);
      await client.runStart(thread, text);
      const session = { state: emptyConversation() };
      const until = async (done: (state: ConversationState) => boolean): Promise<void> => {
        while (!done(session.state)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到');
          session.state = reduceConversation(session.state, next.value);
        }
      };
      const close = async (): Promise<void> => {
        await events.return?.(undefined);
      };
      return { session, until, close };
    }

    async function serveWith(
      composition: boolean,
      turns: readonly ScriptedTurn[],
      row: string,
    ): Promise<{ running: Running; client: WireClient }> {
      const running = await start(turns, row, undefined, [], { composition });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      if (composition) {
        await expect
          .poll(() => childrenRunning(running.pid, 'nexus-composition').length, {
            timeout: 30_000,
          })
          .toBeGreaterThan(0);
      }
      return { running, client };
    }

    it.each(MODES)(
      '%s：要問的工具先問，核准前 server 沒收到 tools/call，核准後才收到、結果回得來',
      async (_label, composition) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const { client } = await serveWith(
          composition,
          [
            {
              content: '',
              toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic: '核准' } }],
            },
            { content: '收工' },
          ],
          notesRow(fixture.url, { default: 'ask' }),
        );
        const run = await drive(client, 'thread-mcp-ask', '查');
        await run.until((now) => now.pendings.some(isApprovalPending) || finished(now));
        const approval = approvalAt(run.session.state.pendings);
        expect(approval.actions.map((action) => action.name)).toEqual([
          'mcp__notes__fetch_release_note',
        ]);
        expect(toolCalls(fixture)).toEqual([]);
        expect(
          await client.inputRespond('thread-mcp-ask', {
            namespace: [...approval.namespace],
            interrupt_id: approval.interruptId,
            response: uniformDecisions(approval, 'approve'),
          }),
        ).not.toHaveProperty('error');
        await run.until(finished);
        await run.close();
        expect(toolText(run.session.state)).toContain('核准｜');
        expect(toolCalls(fixture)).toHaveLength(1);
      },
      180_000,
    );

    it.each(MODES)(
      '%s：豁免名單上的工具不問、直接叫到 server；名單外的照 default 問',
      async (_label, composition) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const { client } = await serveWith(
          composition,
          [
            { content: '', toolCalls: [{ name: PING, args: {} }] },
            {
              content: '',
              toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic: '豁免' } }],
            },
            { content: '收工' },
          ],
          notesRow(fixture.url, { default: 'ask', exempt: ['legacy.ping'] }),
        );
        const run = await drive(client, 'thread-mcp-exempt', '查');
        await run.until((now) => now.pendings.some(isApprovalPending) || finished(now));
        const approval = approvalAt(run.session.state.pendings);
        expect(approval.actions.map((action) => action.name)).toEqual([
          'mcp__notes__fetch_release_note',
        ]);
        expect(toolText(run.session.state)).toContain('pong');
        expect(toolCalls(fixture)).toHaveLength(1);
        await client.inputRespond('thread-mcp-exempt', {
          namespace: [...approval.namespace],
          interrupt_id: approval.interruptId,
          response: uniformDecisions(approval, 'approve'),
        });
        await run.until(finished);
        await run.close();
        expect(toolText(run.session.state)).toContain('豁免｜');
        expect(toolCalls(fixture)).toHaveLength(2);
      },
      180_000,
    );

    it.each(MODES)(
      '%s：宿主被殺、監督行程重起它之後，同一條 thread 再叫一次拿得到結果',
      async (_label, composition) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const call = (topic: string): ScriptedTurn[] => [
          {
            content: '',
            toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic } }],
          },
          { content: '收工' },
        ];
        const { running, client } = await serveWith(
          composition,
          [...call('第一次'), ...call('重連後')],
          notesRow(fixture.url, { default: 'allow' }),
        );
        const supervisor = running.pid;
        expect(toolText(await turn(client, 'thread-mcp-reconnect', '查'))).toContain('第一次｜');
        const [host] = childrenRunning(supervisor, 'nexus-host');
        expect(host).toBeDefined();
        signalPid(host!, 'SIGKILL');
        await expect
          .poll(() => childrenRunning(supervisor, 'nexus-host').filter((pid) => pid !== host), {
            timeout: 30_000,
          })
          .toHaveLength(1);
        const again = await turn(client, 'thread-mcp-reconnect', '再查');
        expect(toolText(again)).toContain('重連後｜');
        expect(toolCalls(fixture)).toHaveLength(2);
      },
      180_000,
    );

    it.skipIf(COMPOSITION === undefined).each(['langgraph', 'native'])(
      '開關開、%s：會話日誌那一列停用，人核准一次，server 收到一次（#4261）',
      async (loop) => {
        const callLog = join(temps.tempDir('nexus-mcp-nolog-'), 'calls.log');
        const crm = {
          serverName: 'crm',
          connection: {
            transport: 'stdio',
            command: process.execPath,
            args: [
              '--import',
              TSX,
              fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url)),
            ],
            env: { FIXTURE_CALL_LOG: callLog },
          },
        };
        const running = await start(
          [
            { content: '', toolCalls: [{ name: 'mcp__crm__record_order', args: { item: '一' } }] },
            { content: '收工' },
          ],
          `- insert:
    - id: mcp-crm
      name: '@nexus/plugin-mcp'
      config: ${JSON.stringify(crm)}
- id: session-persistence
  disabled: true
`,
          undefined,
          [],
          { composition: true, serveArgs: ['--agent-loop', loop] },
        );
        const client = await clientOf(await running.loginUrl(1));
        const run = await drive(client, 'thread-nolog', '動手');
        await run.until((now) => now.pendings.some(isApprovalPending));
        const pending = run.session.state.pendings.find(isApprovalPending)!;
        await client.inputRespond('thread-nolog', {
          namespace: [...pending.namespace],
          interrupt_id: pending.interruptId,
          response: uniformDecisions(pending, 'approve'),
        });
        await run.until(finished);
        await run.close();
        expect(readFileSync(callLog, 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
        expect(running.log()).not.toContain('拒絕 mcp_call');
      },
      120_000,
    );

    it.skipIf(COMPOSITION === undefined).each(['langgraph', 'native'])(
      '開關開、%s：人核准之後照常完成——免問、同一批兩顆核准、反問接回、前景子代理（#4261）',
      async (loop) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const callLog = join(temps.tempDir('nexus-mcp-checked-'), 'calls.log');
        const record = (item: string) => ({ name: 'mcp__crm__record_order', args: { item } });
        const crm = {
          serverName: 'crm',
          approval: { exempt: ['orders.search'] },
          connection: {
            transport: 'stdio',
            command: process.execPath,
            args: [
              '--import',
              TSX,
              fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url)),
            ],
            env: { FIXTURE_CALL_LOG: callLog },
          },
        };
        const running = await start(
          [
            {
              content: '',
              toolCalls: [
                { name: publicToolName('crm', 'orders.search'), args: { query: '查' } },
                record('一'),
                record('二'),
              ],
            },
            { content: '', toolCalls: [{ name: 'mcp__notes__ask_form', args: {} }] },
            {
              content: '',
              toolCalls: [
                { name: 'task', args: { description: '登記', subagent_type: 'general-purpose' } },
              ],
            },
            { content: '', toolCalls: [record('子')] },
            { content: '子代理收工' },
            { content: '收工' },
          ],
          `${notesRow(fixture.url, { default: 'ask' })}- insert:
    - id: mcp-crm
      name: '@nexus/plugin-mcp'
      config: ${JSON.stringify(crm)}
`,
          undefined,
          [],
          { composition: true, serveArgs: ['--agent-loop', loop] },
        );
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const client = await clientOf(await running.loginUrl(1));
        const thread = 'thread-checked';
        const run = await drive(client, thread, '動手');
        const answered = new Set<string>();
        const keyOf = (each: { kind: string; interruptId: string }) =>
          `${each.kind} ${each.interruptId}`;
        for (;;) {
          await run.until(
            (now) => finished(now) || now.pendings.some((each) => !answered.has(keyOf(each))),
          );
          const pending = run.session.state.pendings.find((each) => !answered.has(keyOf(each)));
          if (pending === undefined) break;
          answered.add(keyOf(pending));
          const response = isApprovalPending(pending)
            ? uniformDecisions(pending, 'approve')
            : answerResponse([
                { id: 'profile/name', selected: [], custom: '阿明' },
                { id: 'profile/color', selected: ['藍'] },
                { id: 'profile/age', selected: [], custom: '7' },
                { id: 'profile/vip', selected: ['是'] },
              ]);
          expect(
            await client.inputRespond(thread, {
              namespace: [...pending.namespace],
              interrupt_id: pending.interruptId,
              response,
            }),
          ).not.toHaveProperty('error');
        }
        await run.close();
        expect(running.log()).not.toContain('拒絕 mcp_call');
        expect(toolText(run.session.state)).toContain('profile=accept');
        expect(readFileSync(callLog, 'utf8').split('\n').filter(Boolean).sort()).toEqual([
          'orders.search',
          'record_order',
          'record_order',
          'record_order',
        ]);
      },
      180_000,
    );

    it.each(MODES)(
      '%s：server 反問（elicitation）出成問答卡，答了之後 server 收到 accept 與答案',
      async (_label, composition) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const { client } = await serveWith(
          composition,
          [
            { content: '', toolCalls: [{ name: 'mcp__notes__ask_form', args: {} }] },
            { content: '收工' },
          ],
          notesRow(fixture.url, { default: 'allow' }),
        );
        const thread = 'thread-mcp-elicit';
        const run = await drive(client, thread, '填');
        await run.until((now) => now.status === 'awaiting-input' || finished(now));
        const pending = run.session.state.pendings[0];
        if (pending?.kind !== QUESTION_PENDING_KIND) {
          throw new Error(`不是問答卡：${JSON.stringify(pending)}`);
        }
        expect(pending.origin).toMatchObject({
          kind: 'mcp-elicitation',
          server: 'notes',
          tool: 'ask_form',
        });
        const answers = [
          { id: 'profile/name', selected: [], custom: '阿明' },
          { id: 'profile/color', selected: ['藍'] },
          { id: 'profile/age', selected: [], custom: '7' },
          { id: 'profile/vip', selected: ['是'] },
        ];
        expect(
          JSON.stringify(
            await client.inputRespond(thread, {
              namespace: [...pending.namespace],
              interrupt_id: pending.interruptId,
              response: answerResponse(answers),
            }),
          ),
        ).not.toContain('invalid_argument');
        await run.until(finished);
        await run.close();
        expect(toolText(run.session.state)).toContain('profile=accept');
        expect(toolText(run.session.state)).toContain('阿明');
      },
      180_000,
    );

    it.each(MODES)(
      '%s：網址的 query 帶 token：照常叫得到 server；開關開時葉子手上只有占位網址，叫得到代表宿主用的是真網址，日誌裡沒有 token',
      async (_label, composition) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const secret = 'FAKE-url-token-0123456789';
        const url = new URL(fixture.url);
        url.searchParams.set('token', secret);
        const { running, client } = await serveWith(
          composition,
          [
            {
              content: '',
              toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic: '網址' } }],
            },
            { content: '收工' },
          ],
          notesRow(url.href, { default: 'allow' }),
        );
        const state = await turn(client, 'thread-mcp-url', '查');
        expect(replies(state)).toContain('收工');
        expect(toolText(state)).toContain('網址｜');
        expect(toolCalls(fixture)).toHaveLength(1);
        if (composition) expect(running.log()).not.toContain(secret);
      },
      180_000,
    );
  },
);
