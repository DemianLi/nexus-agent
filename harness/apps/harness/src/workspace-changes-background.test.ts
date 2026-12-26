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
import { describe, expect, it, vi } from 'vitest';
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
  /** 第二個子代理（`subagent_type: 'other'`）的腳本。 */
  readonly otherTurns?: readonly ScriptedTurn[];
  readonly finishOrder?: readonly ('end' | 'otherEnd')[];
}) {
  const root = tempDir('nexus-changes-bg-');
  for (const [name, content] of Object.entries(FILES)) await writeFile(join(root, name), content);
  if (options.git) gitInit(root);

  const gates = { begin: newGate(), end: newGate(), other: newGate(), otherEnd: newGate() };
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
        for (const [name, turns] of [
          ['worker', options.workerTurns],
          ['other', options.otherTurns ?? []],
        ] as const) {
          registry.subagents.register({
            name,
            description: '幹活的。',
            model: new ScriptedChatModel({ turns }) as never,
          });
        }
        for (const name of ['begin', 'end', 'other', 'otherEnd'] as const) {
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
        // root 用：放行子代理，等它收完、通知排進這一輪的插話佇列。有兩個子代理時照 `finishOrder` 一個收完再放下一個。
        registry.tools.register(
          tool(
            async () => {
              const done = () => events('subagent').filter((event) => event.type === 'turn/end');
              const order =
                options.otherTurns === undefined
                  ? [gates.end]
                  : (options.finishOrder ?? ['end', 'otherEnd']).map((name) => gates[name]);
              for (const [index, gate] of order.entries()) {
                gate.open();
                await until(() => done().length > index);
                await new Promise((resolve) => setTimeout(resolve, 100));
              }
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
    for (const gate of Object.values(gates)) gate.open();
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
    get(`${changesDiffPath(THREAD_ID)}?seq=${String(changesOfTurn(turn))}&index=${String(index)}`);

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
      workerTurns: [call('gate_begin', {}), ...EDITS, call('gate_end', {}), { content: '做完。' }],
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

  it('結算那一輪失敗、一個工具都沒叫：改動照樣記在那一輪', async () => {
    const run = await start({
      git,
      // 腳本只夠派出那一輪，結算那一輪的模型呼叫會拋。
      rootTurns: [DELEGATE, { content: '派出去了。' }],
      workerTurns: [
        call('gate_begin', {}),
        call('write_file', { file_path: '/new.md', content: 'hi\n' }),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await until(() => run.changesOfTurn(1) !== undefined);

    expect(run.events('root').some((event) => event.type === 'turn/failed')).toBe(true);
    expect(await run.summaryOfTurn(1)).toMatchObject({ files: [{ path: 'new.md' }], total: 1 });
  });

  it('派出那一輪 root 自己寫過的檔，背景之後又改：起點是背景改它之前的內容', async () => {
    const run = await start({
      git,
      rootTurns: [
        call('write_file', { file_path: '/x.md', content: 'root\n' }),
        DELEGATE,
        { content: '派出去了。' },
        { content: '收到。' },
      ],
      workerTurns: [
        call('gate_begin', {}),
        call('read_file', { file_path: '/x.md' }),
        call('write_file', { file_path: '/x.md', content: 'worker\n' }),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await run.ended(2);

    expect(await run.summaryOfTurn(1)).toMatchObject({ files: [{ path: 'x.md' }], total: 1 });
    expect(await run.diffOfTurn(1, 0)).toMatchObject({
      before: true,
      hunks: [{ lines: ['-root', '+worker'] }],
    });
  });

  it('背景改完之後 root 又改同一個檔、通知才插進來：起點仍是背景改它之前', async () => {
    const run = await start({
      git,
      rootTurns: [
        DELEGATE,
        { content: '派出去了。' },
        call('read_file', { file_path: '/x.md' }),
        call('write_file', { file_path: '/x.md', content: 'root\n' }),
        call('finish_worker', {}),
        { content: '好。' },
        { content: '知道了。' },
      ],
      workerTurns: [
        call('gate_begin', {}),
        call('write_file', { file_path: '/x.md', content: 'worker\n' }),
        call('gate_end', {}),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await until(() => run.gates.end.reached);
    await run.say('接著改');
    await run.ended(2);

    expect(await run.summaryOfTurn(1)).toMatchObject({ files: [{ path: 'x.md' }], total: 1 });
    expect(await run.diffOfTurn(1, 0)).toMatchObject({
      before: false,
      hunks: [{ lines: ['+root'] }],
    });
  });

  it('同一輪裡 root 先寫、背景後改、通知插進來：起點仍是這一輪開始時', async () => {
    const run = await start({
      git,
      rootTurns: [
        DELEGATE,
        { content: '派出去了。' },
        call('write_file', { file_path: '/y.md', content: 'root\n' }),
        call('finish_worker', {}),
        { content: '好。' },
        { content: '知道了。' },
      ],
      workerTurns: [
        call('gate_end', {}),
        call('read_file', { file_path: '/y.md' }),
        call('write_file', { file_path: '/y.md', content: 'worker\n' }),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    await until(() => run.gates.end.reached);
    await run.say('等它');
    await run.ended(2);

    expect(await run.summaryOfTurn(1)).toMatchObject({ files: [{ path: 'y.md' }], total: 1 });
    expect(await run.diffOfTurn(1, 0)).toMatchObject({
      before: false,
      hunks: [{ lines: ['+worker'] }],
    });
  });

  it.each([
    ['先改的先結算', ['end', 'otherEnd']],
    ['後改的先結算', ['otherEnd', 'end']],
  ] as const)('兩個子代理先後改同一個檔、%s：起點是最早那一次之前', async (_order, finishOrder) => {
    const run = await start({
      git,
      finishOrder,
      rootTurns: [
        DELEGATE,
        call('subagent', { description: '再改', subagent_type: 'other' }),
        { content: '派出去了。' },
        call('finish_worker', {}),
        { content: '好。' },
        { content: '知道了。' },
        { content: '知道了。' },
      ],
      workerTurns: [
        call('gate_begin', {}),
        call('write_file', { file_path: '/z.md', content: 'first\n' }),
        call('gate_end', {}),
        { content: '做完。' },
      ],
      otherTurns: [
        call('gate_other', {}),
        call('read_file', { file_path: '/z.md' }),
        call('write_file', { file_path: '/z.md', content: 'second\n' }),
        call('gate_otherEnd', {}),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await until(() => run.gates.end.reached);
    run.gates.other.open();
    await until(() => run.gates.otherEnd.reached);
    await run.say('等它們');
    await run.ended(2);

    expect(await run.summaryOfTurn(1)).toMatchObject({ files: [{ path: 'z.md' }], total: 1 });
    expect(await run.diffOfTurn(1, 0)).toMatchObject({
      before: false,
      hunks: [{ lines: ['+second'] }],
    });
  });

  it('兩個背景子代理都失敗、結算那兩輪也失敗：兩個檔都看得到', async () => {
    const run = await start({
      git,
      // 腳本只夠派出那一輪，之後每一次模型呼叫都拋。
      rootTurns: [
        DELEGATE,
        call('subagent', { description: '再改', subagent_type: 'other' }),
        { content: '派出去了。' },
      ],
      workerTurns: [
        call('gate_begin', {}),
        call('write_file', { file_path: '/a1.md', content: '1\n' }),
        call('gate_end', {}),
      ],
      otherTurns: [
        call('gate_other', {}),
        call('write_file', { file_path: '/b1.md', content: '2\n' }),
        call('gate_otherEnd', {}),
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    run.gates.other.open();
    await until(() => run.gates.end.reached && run.gates.otherEnd.reached);
    run.gates.end.open();
    run.gates.otherEnd.open();
    const listed = async (): Promise<string[]> => {
      const paths = new Set<string>();
      for (const turn of [1, 2]) {
        if (run.changesOfTurn(turn) === undefined) continue;
        for (const file of (await run.summaryOfTurn(turn)).files) paths.add(file.path);
      }
      return [...paths].sort();
    };
    // 兩則通知可能分進兩輪，也可能插進同一輪，只看兩個檔最後都列得出來。
    await vi.waitFor(async () => expect(await listed()).toEqual(['a1.md', 'b1.md']), {
      timeout: 4000,
    });
  });

  it('結算那一輪還在跑時使用者送了下一句、接著失敗：改動不掉', async () => {
    const run = await start({
      git,
      // 結算那一輪停在 root 自己叫的閘門上；放行之後模型每一次都拋。
      rootTurns: [DELEGATE, { content: '派出去了。' }, call('gate_other', {})],
      workerTurns: [
        call('gate_begin', {}),
        call('write_file', { file_path: '/a1.md', content: '1\n' }),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await until(() => run.gates.other.reached);
    await run.say('下一句');
    run.gates.other.open();
    await until(
      () =>
        run.events('root').filter((event) => event.type === 'turn/failed').length === 2 &&
        (run.changesOfTurn(1) !== undefined || run.changesOfTurn(2) !== undefined),
    );

    const turn = run.changesOfTurn(2) === undefined ? 1 : 2;
    expect(await run.summaryOfTurn(turn)).toMatchObject({ files: [{ path: 'a1.md' }], total: 1 });
  });

  it('同一個背景子代理改同一個檔兩次：起點是第一次之前', async () => {
    const run = await start({
      git,
      rootTurns: [DELEGATE, { content: '派出去了。' }, { content: '收到。' }],
      workerTurns: [
        call('gate_begin', {}),
        call('read_file', { file_path: '/e.md' }),
        call('edit_file', { file_path: '/e.md', old_string: 'red', new_string: 'RED' }),
        call('edit_file', { file_path: '/e.md', old_string: 'green', new_string: 'GREEN' }),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await run.ended(2);

    expect(await run.diffOfTurn(1, 0)).toMatchObject({
      hunks: [{ lines: ['-red', '-green', '+RED', '+GREEN'] }],
    });
  });

  it('背景複製之後 root 又複製到同一個目的地：來源列後面那一次', async () => {
    const run = await start({
      git,
      rootTurns: [
        DELEGATE,
        { content: '派出去了。' },
        call('delete', { file_path: '/b.md' }),
        call('copy_file', { source_path: '/other.md', destination_path: '/b.md' }),
        call('finish_worker', {}),
        { content: '好。' },
        { content: '知道了。' },
      ],
      workerTurns: [
        call('gate_begin', {}),
        call('copy_file', { source_path: '/a.md', destination_path: '/b.md' }),
        call('gate_end', {}),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await until(() => run.gates.end.reached);
    await run.say('換一份');
    await run.ended(2);

    expect(await run.summaryOfTurn(1)).toMatchObject({
      files: [{ path: 'b.md', copiedFrom: { source: '/other.md' } }],
      total: 1,
    });
  });

  it('不記的那一輪沒有背景改動：下一輪沒叫工具，使用者自己改的檔不列', async () => {
    const run = await start({
      git,
      rootTurns: [
        call('write_file', { file_path: '/r.md', content: 'r\n' }),
        call('gate_other', {}),
        { content: '', error: 'boom' },
        { content: '慢慢回', tokenDelayMs: 300 },
      ],
      workerTurns: [],
    });
    await run.say('一');
    await until(() => run.gates.other.reached);
    await run.say('二');
    run.gates.other.open();
    await until(() => run.events('root').filter((e) => e.type === 'turn/start').length === 2);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await writeFile(join(run.root, 'other.md'), 'user\n');
    await run.ended(1);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(run.changesOfTurn(1)).toBeUndefined();
  });

  it('結算那一輪 root 換過複製來源、那一輪失敗：交給下一輪的來源是後面那一次', async () => {
    const run = await start({
      git,
      rootTurns: [
        DELEGATE,
        { content: '派出去了。' },
        call('delete', { file_path: '/b.md' }),
        call('copy_file', { source_path: '/other.md', destination_path: '/b.md' }),
        call('gate_other', {}),
        { content: '', error: 'boom' },
        { content: '好。' },
      ],
      workerTurns: [
        call('gate_begin', {}),
        call('copy_file', { source_path: '/a.md', destination_path: '/b.md' }),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await until(() => run.gates.other.reached);
    await run.say('下一句');
    run.gates.other.open();
    await run.ended(2);
    expect(await run.summaryOfTurn(2)).toMatchObject({
      files: [{ path: 'b.md', copiedFrom: { source: '/other.md' } }],
    });
  });

  it('兩個背景子代理先後複製到同一個目的地：來源是後面那一次', async () => {
    const run = await start({
      git,
      rootTurns: [
        DELEGATE,
        call('subagent', { description: '再改', subagent_type: 'other' }),
        { content: '派出去了。' },
        call('finish_worker', {}),
        { content: '好。' },
        { content: '好。' },
      ],
      workerTurns: [
        call('gate_begin', {}),
        call('copy_file', { source_path: '/a.md', destination_path: '/b.md' }),
        call('gate_end', {}),
        { content: '做完。' },
      ],
      otherTurns: [
        call('gate_other', {}),
        call('delete', { file_path: '/b.md' }),
        call('copy_file', { source_path: '/other.md', destination_path: '/b.md' }),
        call('gate_otherEnd', {}),
        { content: '做完。' },
      ],
    });
    await run.say('派人改');
    await run.ended(1);
    run.gates.begin.open();
    await until(() => run.gates.end.reached);
    run.gates.other.open();
    await until(() => run.gates.otherEnd.reached);
    await run.say('等它們');
    await run.ended(2);
    expect(await run.summaryOfTurn(1)).toMatchObject({
      files: [{ path: 'b.md', copiedFrom: { source: '/other.md' } }],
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
