/**
 * **背景子代理改的檔進「收到它結算通知的那一輪」的改動摘要**：走產品組裝（`createCliAgent` ＋ serve 出貨清單 ＋
 * 真的 `createWireHandler`），模型是腳本。root 與背景子代理各吃各的腳本，順序由閘門排。
 *
 * git 與非 git 工作區各跑一次：兩邊比法不同（快照、副本），見 `recorder.ts`。
 *
 * **零憑證、零外部連線。**
 */

import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { tool } from '@langchain/core/tools';
import { TURN_CANCEL_CONFIG_KEY } from '@nexus/core';
import type { PluginEntry, SessionEvent, SessionRegistry } from '@nexus/core';
import { changesDiffPath, changesSummaryPath, createWireClient } from '@nexus/wire';
import type { Event } from '@nexus/wire';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createCliAgent } from './assembly-root.js';
import {
  TEST_BROWSER_AUTH,
  loopbackRequest,
  shippedServePlugins,
  until,
  useCleanup,
  withScriptedModel,
} from './fixtures.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedToolCall, ScriptedTurn } from './scripted-model.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { createWireHandler } from './wire-handler.js';

const shipped = await shippedServePlugins();
const BASE_URL = 'http://changes-bg.test';
const THREAD_ID = 'changes-bg';

const { tempDir } = useTempDirs();
const { defer } = useCleanup();

const call = (name: string, args: ScriptedToolCall['args']): ScriptedTurn => ({
  content: '',
  toolCalls: [{ name, args }],
});

function gitInit(root: string): void {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: root,
      env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'pipe',
    });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
}

interface Gate {
  readonly open: () => void;
  readonly opened: Promise<void>;
  /** 有人走到這道閘門了。 */
  reached: boolean;
}

function newGate(): Gate {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened, reached: false };
}

const FILES = { 'a.md': 'one\ntwo\n', 'e.md': 'red\ngreen\n', 'other.md': 'keep\n' };

/** 背景子代理改三個檔：複製、新建、編輯。 */
const EDITS: readonly ScriptedTurn[] = [
  call('copy_file', { source_path: '/a.md', destination_path: '/b.md' }),
  call('write_file', { file_path: '/new.md', content: 'hi\n' }),
  call('read_file', { file_path: '/e.md' }),
  call('edit_file', { file_path: '/e.md', old_string: 'green', new_string: 'blue' }),
];

async function start(options: {
  readonly git: boolean;
  readonly rootTurns: readonly ScriptedTurn[];
  readonly workerTurns: readonly ScriptedTurn[];
}) {
  const root = tempDir('nexus-changes-bg-');
  for (const [name, content] of Object.entries(FILES)) await writeFile(join(root, name), content);
  if (options.git) gitInit(root);

  const gates = { begin: newGate(), end: newGate() };
  let sessions: SessionRegistry | undefined;
  const events = (kind: 'root' | 'subagent'): readonly SessionEvent[] =>
    sessions
      ?.list()
      .filter((entry) => entry.address.kind === kind)
      .flatMap((entry) => entry.log.events) ?? [];

  const host: PluginEntry = {
    plugin: {
      name: 'worker-host',
      apply(registry) {
        registry.subagents.register({
          name: 'worker',
          description: '幹活的。',
          model: new ScriptedChatModel({ turns: options.workerTurns }) as never,
        });
        for (const name of ['begin', 'end'] as const) {
          registry.tools.register(
            tool(
              async (_input, config) => {
                const gate = gates[name];
                gate.reached = true;
                const signal = config.configurable?.[TURN_CANCEL_CONFIG_KEY] as AbortSignal;
                await Promise.race([
                  gate.opened,
                  new Promise((resolve) => signal.addEventListener('abort', resolve)),
                ]);
                return '放行了';
              },
              { name: `gate_${name}`, description: '等放行。', schema: z.object({}) },
            ),
          );
        }
        // root 用：放行子代理，等它收完、通知排進這一輪的插話佇列。
        registry.tools.register(
          tool(
            async () => {
              gates.end.open();
              await until(() => events('subagent').some((event) => event.type === 'turn/end'));
              await new Promise((resolve) => setTimeout(resolve, 100));
              return '它做完了';
            },
            { name: 'finish_worker', description: '等子代理收工。', schema: z.object({}) },
          ),
        );
      },
    },
  };
  const built = await createCliAgent(
    {
      live: false,
      workspace: root,
      sandbox: 'workspace-write',
      stepInbox: true,
      backgroundSubagents: { maxActive: 2 },
    },
    withScriptedModel([...shipped, host], options.rootTurns),
    root,
  );
  const handler = createWireHandler({
    auth: TEST_BROWSER_AUTH,
    createAgent: async () => ({
      agent: built.agent,
      commands: built.commands,
      dispose: built.dispose,
      workspaceChanges: built.workspaceChanges,
      stepInbox: built.stepInbox,
      attachSessions: (registry, port) => {
        sessions = registry;
        return built.attachSessions(registry, port);
      },
    }),
  });
  const client = createWireClient({
    baseUrl: BASE_URL,
    fetch: async (input, init) => handler.handle(loopbackRequest(input as string, init)),
  });
  const downlink = await client.openEvents(THREAD_ID);
  const drained: Event[] = [];
  const draining = (async () => {
    for (;;) {
      const next = await downlink.next();
      if (next.done === true) return;
      drained.push(next.value);
    }
  })();
  defer(async () => {
    gates.begin.open();
    gates.end.open();
    await handler.close();
    await draining.catch(() => undefined);
  });

  const get = async (path: string): Promise<unknown> => {
    const response = await handler.handle(
      loopbackRequest(`${BASE_URL}${path}`, {
        method: 'GET',
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  const ended = (count: number) =>
    until(() => events('root').filter((event) => event.type === 'turn/end').length === count);
  /** 第 `turn` 輪（從 0 起）裡最後一顆 `workspace/changes` 的 `seq`。 */
  const changesOfTurn = (turn: number): number | undefined => {
    let at = -1;
    let found: number | undefined;
    for (const event of events('root')) {
      if (event.type === 'turn/start') at += 1;
      if (event.type === 'workspace/changes' && at === turn) found = event.seq;
    }
    return found;
  };
  const summaryOfTurn = async (turn: number): Promise<{ files: { path: string }[] }> => {
    const seq = changesOfTurn(turn);
    expect(seq, `第 ${String(turn)} 輪沒有 workspace/changes`).toBeDefined();
    return (await get(`${changesSummaryPath(THREAD_ID)}?seq=${String(seq)}`)) as never;
  };
  const diffOfTurn = (turn: number, index: number) =>
    get(
      `${changesDiffPath(THREAD_ID)}?seq=${String(changesOfTurn(turn))}&index=${String(index)}`,
    );

  return {
    root,
    client,
    gates,
    events,
    ended,
    changesOfTurn,
    summaryOfTurn,
    diffOfTurn,
    say: (text: string) => client.runStart(THREAD_ID, text),
  };
}

const DELEGATE = call('subagent', { description: '改檔', subagent_type: 'worker' });

const EXPECTED_FILES = [
  { path: 'b.md', added: 2, deleted: 0, copiedFrom: { source: '/a.md' } },
  { path: 'e.md', added: 1, deleted: 1 },
  { path: 'new.md', added: 1, deleted: 0 },
];

describe.each([
  ['git 工作區', true],
  ['非 git 工作區', false],
])('背景子代理改的檔（%s）', (_label, git) => {
  it('主對話閒著時結算：結算那一輪列出三個檔，比較的起點是改之前；派出那一輪與無關的檔不列', async () => {
    const run = await start({
      git,
      rootTurns: [DELEGATE, { content: '派出去了。' }, { content: '收到。' }],
      workerTurns: [call('gate_begin', {}), ...EDITS, { content: '做完。' }],
    });
    await run.say('派人改');
    await run.ended(1);
    // 兩輪之間使用者自己改的檔，跟背景子代理無關。
    await writeFile(join(run.root, 'other.md'), 'changed by user\n');
    run.gates.begin.open();
    await run.ended(2);

    expect(run.changesOfTurn(0)).toBeUndefined();
    const summary = await run.summaryOfTurn(1);
    expect(summary).toMatchObject({ files: EXPECTED_FILES, total: 3 });
    const at = summary.files.findIndex((file) => file.path === 'e.md');
    expect(await run.diffOfTurn(1, at)).toMatchObject({
      kind: 'text',
      before: true,
      after: true,
      hunks: [{ lines: [' red', '-green', '+blue'] }],
    });
  });

  it('背景改完、還沒結算，使用者開了新的一輪、通知插進那一輪：改動在那一輪看得到', async () => {
    const run = await start({
      git,
      rootTurns: [
        DELEGATE,
        { content: '派出去了。' },
        call('finish_worker', {}),
        { content: '好。' },
        { content: '知道了。' },
      ],
      workerTurns: [
        call('gate_begin', {}),
        ...EDITS,
        call('gate_end', {}),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await until(() => run.gates.end.reached);
    await run.say('等它');
    await run.ended(2);

    const events = run.events('root');
    expect(events.filter((event) => event.type === 'turn/start')).toHaveLength(2);
    expect(
      events.some(
        (event) => event.type === 'user/message' && event.data.source.kind === 'subagent-settled',
      ),
    ).toBe(true);
    expect(await run.summaryOfTurn(1)).toMatchObject({ files: EXPECTED_FILES, total: 3 });
  });

  it('改了一個檔之後被停止：那個檔列得出來', async () => {
    const run = await start({
      git,
      rootTurns: [DELEGATE, { content: '派出去了。' }, { content: '它停了。' }],
      workerTurns: [
        call('gate_begin', {}),
        call('write_file', { file_path: '/new.md', content: 'hi\n' }),
        call('gate_end', {}),
        { content: '不該走到這裡。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await until(() => run.gates.end.reached);
    const runId = run
      .events('root')
      .flatMap((event) => (event.type === 'tool/result' ? [JSON.stringify(event.data)] : []))
      .join()
      .match(/bg-[0-9a-f]{12}/)![0];
    await run.client.subagentInterrupt(THREAD_ID, runId);
    await run.ended(2);

    expect(await readFile(join(run.root, 'new.md'), 'utf8')).toBe('hi\n');
    expect(await run.summaryOfTurn(1)).toMatchObject({
      files: [{ path: 'new.md', added: 1 }],
      total: 1,
    });
  });

  it('沒改任何檔（含改失敗的呼叫）：結算那一輪不多出改動摘要', async () => {
    const run = await start({
      git,
      rootTurns: [DELEGATE, { content: '派出去了。' }, { content: '收到。' }],
      workerTurns: [
        call('gate_begin', {}),
        call('read_file', { file_path: '/e.md' }),
        call('edit_file', { file_path: '/e.md', old_string: 'absent', new_string: 'x' }),
        call('gate_end', {}),
        { content: '沒改。' },
      ],
    });
    await run.say('派人看');
    await run.ended(1);
    run.gates.begin.open();
    await until(() => run.gates.end.reached);
    // 子代理那次改失敗之後，使用者自己改了同一個檔。
    await writeFile(join(run.root, 'e.md'), 'changed by user\n');
    run.gates.end.open();
    await run.ended(2);

    expect(run.changesOfTurn(1)).toBeUndefined();
  });
});
