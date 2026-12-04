/**
 * 記錄器在真的 registry、真的 session runner 上：日誌事件怎麼推動它，三位監聽者什麼時候擷取、什麼時候記。
 *
 * 走真的圖、真的 wire 的那一條在 `@nexus/harness` 的 `workspace-changes.test.ts`；這裡驗那條路製造不出來的時序：
 * 停在核准點、中止之後補記、下一輪已經開始、子代理的呼叫、上限與收尾。
 *
 * 工具本體由測試自己扮演：`tools/execute` 最內層的 `next` 就是那次改檔。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createHostServicesPlugin,
  createRegistry,
  createSessionRunner,
  loadPlugins,
  SessionRegistry,
  WORKSPACE_ROOT_SERVICE,
} from '@nexus/core';
import type {
  EventName,
  PipelineExecution,
  PluginEntry,
  SessionAddress,
  SessionEvent,
  SessionLog,
} from '@nexus/core';

import { runThreadSources } from '@nexus/tool-adapter';
import type { ToolThreadSource, ToolThreadSourceOptions } from '@nexus/tools';

import {
  createWorkspaceChangesPlugin,
  directGitStarter,
  GIT_STARTER_SERVICE,
  mutationPath,
  TurnRecorder,
  WORKSPACE_CHANGES_LIMITS,
  WORKSPACE_CHANGES_SERVICE,
  workspaceChangesConfigSchema,
} from './index.js';
import type {
  GitStarter,
  WorkspaceChanges,
  WorkspaceChangesConfig,
  WorkspaceChangesLimits,
  WorkspaceChangesReader,
} from './index.js';
import { createWorkspaceChanges } from '../test/workspace-changes-shell.test.helper.js';

/**
 * 把一個條目掛上一個 registry，回它提供的服務。
 *
 * **走 `entry.plugin.apply(registry, Config.parse(entry.config))`**（舊外殼，見 `workspace-changes-shell.test.helper.ts`），與
 * `loadPlugins` 做的同一件事；
 * 服務從 `registry.services` 取，不從工廠產物上拿——那正是這一刀改掉的東西。
 */
function applyWorkspaceChangesTo(
  registry: ReturnType<typeof createRegistry>,
  entry: PluginEntry,
  root: string,
  id = 'workspace-changes#0',
  gitStarter?: GitStarter,
): WorkspaceChanges {
  // 根走 host 服務（#669），同產品組裝：組裝點在最前面交 `workspaceRoot`，這一列在 `apply` 當下讀。
  // 同一個 registry 掛第二次時服務已經在了，不重複提供（重複提供那一條測的是 `workspaceChanges` 服務）。
  if (registry.services.get(WORKSPACE_ROOT_SERVICE) === undefined) {
    const host = registry.enter({ id: 'host-services#0', name: 'host-services' });
    registry.services.provide(WORKSPACE_ROOT_SERVICE, root);
    registry.services.provide(GIT_STARTER_SERVICE, gitStarter ?? directGitStarter);
    host();
  }
  const exit = registry.enter({ id, name: entry.plugin.name });
  entry.plugin.apply(registry, workspaceChangesConfigSchema.parse(entry.config));
  exit();
  return registry.services.use(WORKSPACE_CHANGES_SERVICE);
}

const cleanup: string[] = [];
afterEach(async () => {
  for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true });
});

async function directory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(path);
  return path;
}

/** 這份測試的 thread id：root 日誌的 `sessionId`，呼叫與收尾帶它，監聽者才找得到記錄器。 */
const THREAD = 'wc';

/** 呼叫者：root，或 `task` 委派出去的子代理。 */
const ROOT_TOOL: SessionAddress = { kind: 'root' };
const SUBAGENT_TOOL: SessionAddress = { kind: 'subagent', runId: 'task-1' };
const BACKGROUND_RUN = 'bg-0123456789ab';
const BACKGROUND_TOOL: SessionAddress = { kind: 'subagent', runId: BACKGROUND_RUN };

function backgroundExecution(name: string, args: unknown, root = THREAD): PipelineExecution {
  return { ...execution(name, args, BACKGROUND_TOOL), thread: `${root}/${BACKGROUND_RUN}` };
}

/** 一次工具呼叫在匯流排上的樣子。 */
function execution(name: string, args: unknown, agent: SessionAddress): PipelineExecution {
  return { callId: `call-${name}`, name, args, agent, thread: THREAD, signal: undefined };
}

/**
 * 扮演一次工具呼叫：`tools/pre-execute` 放行之後派 `tools/execute`，最內層跑 `body`（那次改檔）。
 * 子代理的工具過濾在插件監聽者外側，被它擋下的呼叫兩個事件都不派；核准閘門在 `tools/pre-execute` 內側、`tools/execute`
 * 外側，被它拒絕的呼叫只派到 `tools/pre-execute`（`tool-pipeline.ts`、`fold.ts` 槽位表）。
 */
async function dispatchTool(
  registry: ReturnType<typeof createRegistry>,
  exec: PipelineExecution,
  body: () => Promise<void>,
): Promise<void> {
  const decision = await registry.dispatch.waterfall('tools/pre-execute', exec, async () => ({
    kind: 'allow' as const,
  }));
  expect(decision).toEqual({ kind: 'allow' });
  await registry.dispatch.waterfall('tools/execute', exec, async () => {
    await body();
    return {
      kind: 'message',
      content: 'ok',
      blocks: [{ type: 'text', text: 'ok' }],
      isError: false,
    };
  });
}

/** 這一輪要停：派 `agent/turn-stopping`（只有 root 派）。 */
async function turnStopping(registry: ReturnType<typeof createRegistry>): Promise<void> {
  await registry.dispatch.serial('agent/turn-stopping', {
    threadId: THREAD,
    step: 1,
    signal: new AbortController().signal,
  });
}

function applyPlugin(
  config: WorkspaceChangesConfig,
  tools: object,
  signal: AbortSignal = new AbortController().signal,
  on: () => void = () => undefined,
  info: (message: string) => void = () => undefined,
): WorkspaceChanges {
  const provided = createWorkspaceChangesPlugin().apply(
    {
      log: { info },
      tools,
      events: {
        on: () => {
          on();
          return () => undefined;
        },
      },
    } as unknown as Parameters<ReturnType<typeof createWorkspaceChangesPlugin>['apply']>[0],
    config,
    signal,
  ) as { [WORKSPACE_CHANGES_SERVICE]: WorkspaceChanges };
  return provided[WORKSPACE_CHANGES_SERVICE];
}

function fakeThread(root: string, over: Record<string, unknown>): Parameters<ToolThreadSource>[0] {
  return {
    services: { get: (name: string) => (name === WORKSPACE_ROOT_SERVICE ? root : undefined) },
    logger: { warn: () => undefined },
    ...over,
  } as unknown as Parameters<ToolThreadSource>[0];
}

interface Mounted {
  readonly root: string;
  readonly tempRoot: string;
  readonly log: SessionLog;
  readonly warnings: string[];
  readonly service: WorkspaceChangesReader;
  readonly registry: ReturnType<typeof createRegistry>;
  /** 扮演一顆檔案工具：擷取、等排著的工作，然後跑 `body`（那次改檔）。 */
  tool(
    name: string,
    args: Record<string, unknown>,
    body: () => Promise<void>,
    agent?: SessionAddress,
  ): Promise<void>;
  turnStopping(): Promise<void>;
  /** 收掉這次組裝：跑 lifecycle 的每一個收尾。 */
  dispose(): Promise<void>;
  /** 開一份子代理的會話接上這次組裝，回它的日誌；`seed` 先寫進去的事件在接上時重播。 */
  subagent(seed?: (log: SessionLog) => void): SessionLog;
  /** 這份日誌上的改動紀錄。 */
  changes(): SessionEvent[];
  /**
   * 等記錄器排著的工作全部落定。**走產品路徑上的那一條**：任何一顆工具在 `tools/pre-execute` 都會等它，
   * 這裡叫一顆不改檔的。繞事件迴圈幾圈等不到——擷取與比較是檔案 I/O。
   */
  settle(): Promise<void>;
}

async function mount(
  files: Record<string, string | Buffer> = {},
  limits: Partial<WorkspaceChangesLimits> = {},
  options: {
    /** 事先準備好的工作區根（例如一個 repo）；給了就不寫 `files`。 */
    readonly root?: string;
    readonly git?: string | null;
    readonly gitStarter?: GitStarter;
  } = {},
): Promise<Mounted> {
  const root = options.root ?? (await directory('nexus-wc-root-'));
  const tempRoot = await directory('nexus-wc-temp-');
  if (options.root === undefined) {
    for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  }
  const warnings: string[] = [];
  const wcEntry = createWorkspaceChanges({
    tempRoot,
    ...limits,
    warn: (message) => void warnings.push(message),
    info: () => undefined,
    ...(options.git !== undefined && { git: options.git }),
  });
  const registry = createRegistry();
  const provider = applyWorkspaceChangesTo(registry, wcEntry, root, undefined, options.gitStarter);
  const sessions = new SessionRegistry(THREAD);
  registry.sessions.bind(sessions);
  const log = sessions.root;
  const service = provider.serviceFor(log);
  createSessionRunner({
    address: { kind: 'root' },
    log,
    rootLog: log,
    installers: registry.sessions.installers(),
  });
  return {
    root,
    tempRoot,
    log,
    warnings,
    service,
    registry,
    async tool(name, args, body, agent = ROOT_TOOL) {
      await dispatchTool(registry, execution(name, args, agent), body);
    },
    turnStopping: () => turnStopping(registry),
    async dispose() {
      for (const { value } of registry.lifecycle.disposers()) await value();
    },
    subagent(seed) {
      const sub = new SessionRegistry('wc-sub').root;
      seed?.(sub);
      createSessionRunner({
        address: { kind: 'subagent', runId: 'task-1' },
        log: sub,
        rootLog: log,
        installers: registry.sessions.installers(),
      });
      return sub;
    },
    changes: () => log.events.filter((event) => event.type === 'workspace/changes'),
    async settle() {
      await dispatchTool(registry, execution('read_file', {}, ROOT_TOOL), async () => undefined);
    },
  };
}

/** `/a.md`（`one\n`）複製到 `/b.md` 的 `tool/result` meta。sha256 是佔位值：`copyMetaOf` 只驗型別。 */
const COPY_META = {
  operation: 'copy',
  source: '/a.md',
  destination: '/b.md',
  bytes: 4,
  sha256: 'f0',
};

/** 一顆 `tool/result`：記錄器靠它知道這一輪跑過工具。 */
function result(log: SessionLog, callId = 'c'): void {
  log.append('tool/result', { callId, isError: false });
}

/** 繞事件迴圈幾圈。**只用在什麼都不該排的情境**；有排工作時用 `settle()`，檔案 I/O 繞幾圈等不到。 */
async function drain(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe('一輪', () => {
  it('正常收尾：在輪內記、摘要照顯示路徑排序、行數與比較對得上', async () => {
    const m = await mount({ 'a.md': 'one\ntwo\nthree\n', 'gone.md': 'bye\n' });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.tool('edit_file', { file_path: '/a.md', old_string: 'two', new_string: '2' }, () =>
      writeFile(join(m.root, 'a.md'), 'one\n2\nthree\n'),
    );
    await m.tool('write_file', { file_path: 'new.md', content: 'hi\n' }, () =>
      writeFile(join(m.root, 'new.md'), 'hi\n'),
    );
    await m.tool('delete', { file_path: '/gone.md' }, () => unlink(join(m.root, 'gone.md')));
    result(m.log);
    await m.turnStopping();
    m.log.append('turn/end', {});
    await m.settle();

    const [event] = m.changes();
    expect(m.changes()).toHaveLength(1);
    expect(event!.data).toEqual({});
    // 在輪內：落在 `turn/end` 之前。
    expect(m.log.events.at(-1)?.type).toBe('turn/end');
    expect(m.service.summary(event!.seq)).toEqual({
      files: [
        { path: 'a.md', display: 'a.md', added: 1, deleted: 1 },
        { path: 'gone.md', display: 'gone.md', added: 0, deleted: 1 },
        { path: 'new.md', display: 'new.md', added: 1, deleted: 0 },
      ],
      total: 3,
      added: 2,
      deleted: 2,
    });
    const signal = new AbortController().signal;
    expect(await m.service.diff(event!.seq, 0, signal)).toEqual({
      kind: 'text',
      path: 'a.md',
      display: 'a.md',
      before: true,
      after: true,
      coarse: false,
      hunks: [
        {
          oldStart: 1,
          oldLines: 3,
          newStart: 1,
          newLines: 3,
          lines: [' one', '-two', '+2', ' three'],
        },
      ],
    });
    expect(await m.service.diff(event!.seq, 1, signal)).toMatchObject({
      before: true,
      after: false,
    });
    expect(await m.service.diff(event!.seq, 2, signal)).toMatchObject({
      before: false,
      after: true,
    });
    expect(await m.service.diff(event!.seq, 3, signal)).toBeUndefined();
    expect(m.service.summary(event!.seq + 1)).toBeUndefined();
    expect(m.warnings).toEqual([]);
  });

  it('copy_file（#2289）：目的地列成新增，帶上 tool/result meta 的來源、位元組數與 sha256；沒有 meta 的不帶', async () => {
    const m = await mount({ 'a.md': 'one\n' });
    m.log.append('turn/start', { kind: 'message', text: '複製。' });
    await m.tool('copy_file', { source_path: '/a.md', destination_path: '/b.md' }, () =>
      writeFile(join(m.root, 'b.md'), 'one\n'),
    );
    const meta = {
      operation: 'copy',
      source: '/a.md',
      destination: '/b.md',
      bytes: 4,
      sha256: 'f0',
    };
    m.log.append('tool/result', { callId: 'c', isError: false, meta });
    await m.tool('copy_file', { source_path: '/a.md', destination_path: '/c.md' }, () =>
      writeFile(join(m.root, 'c.md'), 'one\n'),
    );
    result(m.log);
    await m.turnStopping();
    m.log.append('turn/end', {});
    await m.settle();

    const [event] = m.changes();
    expect(m.service.summary(event!.seq)?.files).toEqual([
      {
        path: 'b.md',
        display: 'b.md',
        added: 1,
        deleted: 0,
        copiedFrom: { source: '/a.md', bytes: 4, sha256: 'f0' },
      },
      { path: 'c.md', display: 'c.md', added: 1, deleted: 0 },
    ]);
  });

  it('收尾之後的 `turn/end` 不再記一次', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.tool('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'b' }, () =>
      writeFile(join(m.root, 'a.md'), 'b\n'),
    );
    result(m.log);
    await m.turnStopping();
    m.log.append('turn/end', {});
    await m.settle();
    expect(m.changes()).toHaveLength(1);
  });

  it('沒有工具結果的一輪、改回原樣的檔：都不記', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '聊天。' });
    await m.turnStopping();
    m.log.append('turn/end', {});
    m.log.append('turn/start', { kind: 'message', text: '改了又改回來。' });
    await m.tool('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'b' }, () =>
      writeFile(join(m.root, 'a.md'), 'b\n'),
    );
    await m.tool('edit_file', { file_path: 'a.md', old_string: 'b', new_string: 'a' }, () =>
      writeFile(join(m.root, 'a.md'), 'a\n'),
    );
    result(m.log);
    await m.turnStopping();
    m.log.append('turn/end', {});
    await m.settle();
    expect(m.changes()).toEqual([]);
  });

  it('一輪裡同一個路徑只擷取第一次：比較的是這一輪開始時的內容', async () => {
    const m = await mount({ 'a.md': 'v1\n' });
    m.log.append('turn/start', { kind: 'message', text: '改兩次。' });
    for (const next of ['v2\n', 'v3\n']) {
      await m.tool('write_file', { file_path: 'a.md', content: next }, () =>
        writeFile(join(m.root, 'a.md'), next),
      );
    }
    result(m.log);
    await m.turnStopping();
    const [event] = m.changes();
    const diff = await m.service.diff(event!.seq, 0, new AbortController().signal);
    expect(diff).toMatchObject({ hunks: [{ lines: ['-v1', '+v3'] }] });
  });
});

describe('輪的邊界', () => {
  it('停在核准點不是收尾：那顆 `turn/end` 不記，resume 之後整輪記一次', async () => {
    const m = await mount({ 'a.md': 'a\n', 'b.md': 'b\n' });
    m.log.append('turn/start', { kind: 'message', text: '改兩個。' });
    await m.tool('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'A' }, () =>
      writeFile(join(m.root, 'a.md'), 'A\n'),
    );
    result(m.log, 'c1');
    m.log.append('interrupt/raised', { interruptId: 'i1' });
    m.log.append('turn/end', {});
    await m.settle();
    expect(m.changes()).toEqual([]);

    m.log.append('turn/start', { kind: 'resume' });
    await m.tool('edit_file', { file_path: 'b.md', old_string: 'b', new_string: 'B' }, () =>
      writeFile(join(m.root, 'b.md'), 'B\n'),
    );
    result(m.log, 'c2');
    await m.turnStopping();
    m.log.append('turn/end', {});
    await m.settle();
    const [event] = m.changes();
    expect(m.changes()).toHaveLength(1);
    expect(m.service.summary(event!.seq)?.files.map((file) => file.path)).toEqual(['a.md', 'b.md']);
  });

  it('中止、失敗：`turn/end`／`turn/failed` 之後補記', async () => {
    for (const end of ['aborted', 'failed'] as const) {
      const m = await mount({ 'a.md': 'a\n' });
      m.log.append('turn/start', { kind: 'message', text: '改。' });
      await m.tool('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'b' }, () =>
        writeFile(join(m.root, 'a.md'), 'b\n'),
      );
      result(m.log);
      if (end === 'aborted') {
        m.log.append('turn/end', { reason: { kind: 'aborted', cause: { kind: 'user' } } });
      } else {
        m.log.append('turn/failed', { message: '炸了' });
      }
      await m.settle();
      expect(m.changes(), end).toHaveLength(1);
      expect(m.log.events.at(-1)?.type, end).toBe('workspace/changes');
    }
  });

  it('補記之前下一輪已經開始：不記，留一行 warn——記下去會被 web 算進下一輪', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.tool('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'b' }, () =>
      writeFile(join(m.root, 'a.md'), 'b\n'),
    );
    result(m.log);
    m.log.append('turn/end', { reason: { kind: 'aborted', cause: { kind: 'user' } } });
    // 排著的那一輪（例如停止時已經排隊的下一句）緊接著開跑。
    m.log.append('turn/start', { kind: 'message', text: '下一句。' });
    await m.settle();
    expect(m.changes()).toEqual([]);
    expect(m.warnings).toEqual(['workspace-changes: 下一輪已經開始，上一輪的改動紀錄不記']);
  });

  it('擷取在 `tools/execute`：只過了 `tools/pre-execute` 的呼叫（之後被核准閘門拒絕）不擷取', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    const exec = execution(
      'edit_file',
      { file_path: 'a.md', old_string: 'a', new_string: 'b' },
      ROOT_TOOL,
    );
    await m.registry.dispatch.waterfall('tools/pre-execute', exec, async () => ({
      kind: 'allow' as const,
    }));
    // 沒派 `tools/execute`：本體沒跑。之後同一個檔被不是檔案工具的東西改了，沒有擷取就列不出來。
    await writeFile(join(m.root, 'a.md'), 'b\n');
    result(m.log);
    await m.turnStopping();
    expect(m.changes()).toEqual([]);
  });

  it('不改檔的工具（`task`）在 `tools/execute` 同步往內交，排著的工作再慢也不等', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '委派。' });
    expect(
      mutationPath('task', { description: '叫一下', subagent_type: 'worker' }),
    ).toBeUndefined();
    let entered = false;
    const pending = m.registry.dispatch.waterfall(
      'tools/execute',
      execution('task', { description: '叫一下', subagent_type: 'worker' }, ROOT_TOOL),
      async () => {
        entered = true;
        return {
          kind: 'message',
          content: 'ok',
          blocks: [{ type: 'text', text: 'ok' }],
          isError: false,
        };
      },
    );
    expect(entered).toBe(true);
    await pending;
  });

  it('子代理的擷取算進 root 這一輪', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '委派。' });
    await m.tool(
      'edit_file',
      { file_path: 'a.md', old_string: 'a', new_string: 'b' },
      () => writeFile(join(m.root, 'a.md'), 'b\n'),
      SUBAGENT_TOOL,
    );
    expect(m.changes()).toEqual([]);
    result(m.log, 'task');
    await m.turnStopping();
    const [event] = m.changes();
    expect(m.service.summary(event!.seq)?.files.map((file) => file.path)).toEqual(['a.md']);
  });

  it('背景子代理的擷取算進 root 這一輪：它的 thread 是 `<root>/<runId>`', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '委派。' });
    await dispatchTool(
      m.registry,
      backgroundExecution('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'b' }),
      () => writeFile(join(m.root, 'a.md'), 'b\n'),
    );
    result(m.log, 'task');
    await m.turnStopping();
    const [event] = m.changes();
    expect(m.service.summary(event!.seq)?.files.map((file) => file.path)).toEqual(['a.md']);
  });

  it('別條 thread 的背景子代理不記到這一條', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '委派。' });
    await dispatchTool(
      m.registry,
      backgroundExecution(
        'edit_file',
        { file_path: 'a.md', old_string: 'a', new_string: 'b' },
        'other',
      ),
      () => writeFile(join(m.root, 'a.md'), 'b\n'),
    );
    result(m.log, 'task');
    await m.turnStopping();
    expect(m.changes()).toEqual([]);
  });

  it('認不出呼叫者的呼叫不擷取：thread 對得上也不記', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await dispatchTool(
      m.registry,
      {
        ...execution(
          'edit_file',
          { file_path: 'a.md', old_string: 'a', new_string: 'b' },
          ROOT_TOOL,
        ),
        agent: undefined,
      },
      () => writeFile(join(m.root, 'a.md'), 'b\n'),
    );
    result(m.log);
    await m.turnStopping();
    expect(m.changes()).toEqual([]);
  });

  it('thread 的後綴對不上呼叫者的 runId 就不去後綴', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '委派。' });
    await dispatchTool(
      m.registry,
      {
        ...backgroundExecution('edit_file', {
          file_path: 'a.md',
          old_string: 'a',
          new_string: 'b',
        }),
        thread: `${THREAD}/bg-ffffffffffff`,
      },
      () => writeFile(join(m.root, 'a.md'), 'b\n'),
    );
    result(m.log, 'task');
    await m.turnStopping();
    expect(m.changes()).toEqual([]);
  });

  it('背景子代理 thread 的收尾不替 root 在輪內記錄', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    m.log.append('turn/start', { kind: 'message', text: '委派。' });
    await m.tool('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'b' }, () =>
      writeFile(join(m.root, 'a.md'), 'b\n'),
    );
    result(m.log);
    await m.registry.dispatch.serial('agent/turn-stopping', {
      threadId: `${THREAD}/${BACKGROUND_RUN}`,
      step: 1,
      signal: new AbortController().signal,
    });
    expect(m.changes()).toEqual([]);
    await m.turnStopping();
    expect(m.changes()).toHaveLength(1);
  });

  it('子代理的 copy_file（#2311）：從子代理的日誌讀 meta，root 這一輪列出目的地時帶上 copiedFrom', async () => {
    const m = await mount({ 'a.md': 'one\n' });
    m.log.append('turn/start', { kind: 'message', text: '委派。' });
    const sub = m.subagent();
    await m.tool(
      'copy_file',
      { source_path: '/a.md', destination_path: '/b.md' },
      () => writeFile(join(m.root, 'b.md'), 'one\n'),
      SUBAGENT_TOOL,
    );
    sub.append('tool/result', { callId: 'sub-1', isError: false, meta: COPY_META });
    result(m.log, 'task');
    await m.turnStopping();
    m.log.append('turn/end', {});
    await m.settle();

    const [event] = m.changes();
    expect(m.service.summary(event!.seq)?.files).toEqual([
      {
        path: 'b.md',
        display: 'b.md',
        added: 1,
        deleted: 0,
        copiedFrom: { source: '/a.md', bytes: 4, sha256: 'f0' },
      },
    ]);
    // 子代理的會話不寫事件。
    expect(sub.events.some((e) => e.type === 'workspace/changes')).toBe(false);
  });

  it('子代理的會話接上時重播的舊 copy_file 不收：這一輪列出同一個目的地時不帶 copiedFrom', async () => {
    const m = await mount({ 'a.md': 'one\n' });
    m.log.append('turn/start', { kind: 'message', text: '委派。' });
    m.subagent((log) => {
      log.append('tool/result', { callId: 'old', isError: false, meta: COPY_META });
    });
    await m.tool(
      'write_file',
      { file_path: '/b.md', content: 'one\n' },
      () => writeFile(join(m.root, 'b.md'), 'one\n'),
      SUBAGENT_TOOL,
    );
    result(m.log, 'task');
    await m.turnStopping();
    await m.settle();

    const [event] = m.changes();
    expect(m.service.summary(event!.seq)?.files).toEqual([
      { path: 'b.md', display: 'b.md', added: 1, deleted: 0 },
    ]);
  });

  it('子代理的 tool/result 不算 root 跑過工具：root 沒有結果就中止的一輪不記', async () => {
    const m = await mount({ 'a.md': 'one\n' });
    m.log.append('turn/start', { kind: 'message', text: '委派。' });
    const sub = m.subagent();
    await m.tool(
      'copy_file',
      { source_path: '/a.md', destination_path: '/b.md' },
      () => writeFile(join(m.root, 'b.md'), 'one\n'),
      SUBAGENT_TOOL,
    );
    sub.append('tool/result', { callId: 'sub-1', isError: false, meta: COPY_META });
    m.log.append('turn/end', {});
    await m.settle();
    expect(m.changes()).toEqual([]);
  });

  it('續接：接上時已經在的舊輪重播過去，不會補記、也不建暫存目錄', async () => {
    const root = await directory('nexus-wc-seed-');
    const tempRoot = await directory('nexus-wc-temp-');
    const registry = createRegistry();
    applyWorkspaceChangesTo(registry, createWorkspaceChanges({ tempRoot }), root);
    const sessions = new SessionRegistry('seeded');
    const log = sessions.root;
    log.append('turn/start', { kind: 'message', text: '以前那一輪。' });
    log.append('tool/result', { callId: 'old', isError: false });
    createSessionRunner({
      address: { kind: 'root' },
      log,
      rootLog: log,
      installers: registry.sessions.installers(),
    });
    log.append('turn/end', {});
    await drain();
    expect(log.events.some((event) => event.type === 'workspace/changes')).toBe(false);
    // 沒開過任何一輪，暫存目錄也不會建。
    expect(await readdir(tempRoot)).toEqual([]);
  });
});

describe('上限與內容', () => {
  it('過大的檔列出來但沒有行數、拒絕比較；二進位同樣；`maxFiles` 切清單不切總數', async () => {
    const m = await mount(
      { 'big.txt': 'x'.repeat(16), 'bin.dat': Buffer.from([0, 1, 2]), 'c.md': 'c\n' },
      { maxFileBytes: 8, maxFiles: 2 },
    );
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.tool('write_file', { file_path: 'big.txt', content: 'y' }, () =>
      writeFile(join(m.root, 'big.txt'), 'y'),
    );
    await m.tool('write_file', { file_path: 'bin.dat', content: '' }, () =>
      writeFile(join(m.root, 'bin.dat'), Buffer.from([0, 9])),
    );
    await m.tool('edit_file', { file_path: 'c.md', old_string: 'c', new_string: 'd' }, () =>
      writeFile(join(m.root, 'c.md'), 'd\n'),
    );
    result(m.log);
    await m.turnStopping();
    const [event] = m.changes();
    const summary = m.service.summary(event!.seq);
    expect(summary).toEqual({
      files: [
        { path: 'big.txt', display: 'big.txt', added: 0, deleted: 0, oversized: true },
        { path: 'bin.dat', display: 'bin.dat', added: 0, deleted: 0, binary: true },
      ],
      total: 3,
      added: 1,
      deleted: 1,
    });
    const signal = new AbortController().signal;
    expect(await m.service.diff(event!.seq, 0, signal)).toEqual({
      kind: 'oversized',
      path: 'big.txt',
      display: 'big.txt',
    });
    expect(await m.service.diff(event!.seq, 1, signal)).toEqual({
      kind: 'binary',
      path: 'bin.dat',
      display: 'bin.dat',
    });
  });

  it('上限要是正的安全整數，在 apply 當下驗，所以載入當場失敗', async () => {
    for (const field of ['maxFiles', 'timeoutMs', 'outputMaxBytes'] as const) {
      for (const bad of [0, -1, 1.5]) {
        // `loadPlugins` 把 `apply` 的拋出包進一層 generic `Error`（`load.ts:80-82`），所以對的是
        // 訊息文字——這一刀之前它是工廠當場拋的，句子沒換，換的只有拋的時刻。
        await expect(
          loadPlugins([
            createHostServicesPlugin({ workspaceRoot: tmpdir() }),
            createWorkspaceChanges({ [field]: bad }),
          ]),
        ).rejects.toThrow(`workspace-changes requires a positive integer ${field}`);
      }
      // **`NaN` 由載體先擋掉**：zod 4 的 `z.number()` 不收 NaN（schemastery 收，所以 dsh 那句話
      // 在它那邊管得到四種）。載入照樣失敗，只是這一種的訊息出處是 schema 不是 dsh 那一行。
      await expect(
        loadPlugins([
          createHostServicesPlugin({ workspaceRoot: tmpdir() }),
          createWorkspaceChanges({ [field]: Number.NaN }),
        ]),
      ).rejects.toThrow(new RegExp(`config 不合法 — ${field}`, 'u'));
    }
    expect(WORKSPACE_CHANGES_LIMITS).toEqual({
      timeoutMs: 30_000,
      outputMaxBytes: 8 * 1024 * 1024,
      maxFiles: 500,
      maxFileBytes: 2 * 1024 * 1024,
      diffTimeoutMs: 100,
    });
  });

  it('另一個掛載的服務看不到這一個記下的東西', async () => {
    const m = await mount({ 'a.md': 'a\n' });
    const second = applyWorkspaceChangesTo(
      createRegistry(),
      createWorkspaceChanges({}),
      m.root,
    ).serviceFor(m.log);
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.tool('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'b' }, () =>
      writeFile(join(m.root, 'a.md'), 'b\n'),
    );
    result(m.log);
    await m.turnStopping();
    const [event] = m.changes();
    expect(m.service.summary(event!.seq)?.files.map((file) => file.path)).toEqual(['a.md']);
    expect(second.summary(event!.seq)).toBeUndefined();
  });

  it('一個實例服務兩條 thread：各記各的，用呼叫帶的 thread id 分開', async () => {
    const root = await directory('nexus-wc-two-root-');
    const tempRoot = await directory('nexus-wc-two-temp-');
    const sources: { threadSource: ToolThreadSource; services: readonly string[] }[] = [];
    const listeners: [EventName, unknown][] = [];
    const config = workspaceChangesConfigSchema.parse({ tempRoot, git: null });
    const service = createWorkspaceChangesPlugin({
      warn: () => undefined,
      info: () => undefined,
    }).apply(
      {
        log: { info: () => undefined },
        tools: {
          threadSource: (threadSource: ToolThreadSource, options?: ToolThreadSourceOptions) => {
            sources.push({ threadSource, services: options?.services ?? [] });
            return () => undefined;
          },
        },
        events: {
          on: (name: EventName, listener: unknown) => {
            listeners.push([name, listener]);
            return () => undefined;
          },
        },
      } as Parameters<ReturnType<typeof createWorkspaceChangesPlugin>['apply']>[0],
      config,
      new AbortController().signal,
    ) as { [WORKSPACE_CHANGES_SERVICE]: WorkspaceChanges };
    const thread = async (id: string) => {
      const registry = createRegistry();
      const host = registry.enter({ id: 'host-services#0', name: 'host-services' });
      registry.services.provide(WORKSPACE_ROOT_SERVICE, root);
      host();
      const exit = registry.enter({ id: 'workspace-changes#0', name: 'workspace-changes' });
      await runThreadSources(registry, sources, { id: 'workspace-changes#0', module: sources });
      for (const [name, listener] of listeners) {
        registry.events.on(name, listener as (...args: never[]) => void);
      }
      exit();
      const sessions = new SessionRegistry(id);
      createSessionRunner({
        address: { kind: 'root' },
        log: sessions.root,
        rootLog: sessions.root,
        installers: registry.sessions.installers(),
      });
      sessions.root.append('turn/start', { kind: 'message', text: '改。' });
      return { registry, log: sessions.root };
    };
    const a = await thread('thread-a');
    const b = await thread('thread-b');
    const write = async (one: typeof a, id: string, file: string) => {
      const exec = {
        ...execution('write_file', { file_path: file, content: 'x\n' }, ROOT_TOOL),
        thread: id,
      };
      await dispatchTool(one.registry, exec, () => writeFile(join(root, file), 'x\n'));
      result(one.log);
      await one.registry.dispatch.serial('agent/turn-stopping', {
        threadId: id,
        step: 1,
        signal: new AbortController().signal,
      });
    };
    await write(a, 'thread-a', 'a-only.md');
    await write(b, 'thread-b', 'b-only.md');
    const files = (one: typeof a) => {
      const event = one.log.events.find((entry) => entry.type === 'workspace/changes');
      return service[WORKSPACE_CHANGES_SERVICE].serviceFor(one.log)
        .summary(event!.seq)
        ?.files.map((file) => file.path);
    };
    expect(files(a)).toEqual(['a-only.md']);
    expect(files(b)).toEqual(['b-only.md']);
    for (const { value } of a.registry.lifecycle.disposers()) await value();
    expect(files(a)).toBeUndefined();
    expect(files(b)).toEqual(['b-only.md']);
    for (const { value } of b.registry.lifecycle.disposers()) await value();
  });

  it('同一個 registry 裡提供兩次會拋，訊息指名前一個提供者', () => {
    const registry = createRegistry();
    applyWorkspaceChangesTo(registry, createWorkspaceChanges({}), tmpdir());
    expect(() =>
      applyWorkspaceChangesTo(
        registry,
        createWorkspaceChanges({}),
        tmpdir(),
        'workspace-changes#1',
      ),
    ).toThrow(/workspace-changes#0/u);
  });
});

describe('同一個 thread id 重開', () => {
  it('舊的那一份收掉（會話收尾與組裝收尾）不拿掉後來的記錄器', async () => {
    const root = await directory('nexus-wc-reopen-');
    const tempRoot = await directory('nexus-wc-temp-');
    const sources: ToolThreadSource[] = [];
    const config = workspaceChangesConfigSchema.parse({ tempRoot, git: null });
    const provided = applyPlugin(config, {
      threadSource: (source: ToolThreadSource) => {
        sources.push(source);
        return () => undefined;
      },
    });
    const open = () => {
      const cleanups: (() => unknown)[] = [];
      let uninstall: unknown;
      const log = new SessionRegistry('reopened').root;
      sources[0]!(
        fakeThread(root, {
          join: (install: (subject: unknown) => unknown) => {
            uninstall = install({
              address: { kind: 'root' },
              log,
              rootLog: log,
              observe: () => () => undefined,
            });
          },
          onDispose: (cleanup: () => unknown) => void cleanups.push(cleanup),
        }),
      );
      return { log, cleanups, uninstall: uninstall as () => void };
    };
    const stale = open();
    const staler = open();
    const current = open();
    const asked = vi.spyOn(TurnRecorder.prototype, 'summary');
    const recorderReached = (): number => {
      asked.mockClear();
      provided.serviceFor(current.log).summary(0);
      return asked.mock.calls.length;
    };
    stale.uninstall();
    expect(recorderReached()).toBe(1);
    for (const cleanup of staler.cleanups) await cleanup();
    expect(recorderReached()).toBe(1);
    current.uninstall();
    expect(recorderReached()).toBe(0);
    asked.mockRestore();
  });
});

describe('宿主缺能力', () => {
  const config = workspaceChangesConfigSchema.parse({ git: null });

  it('沒有 tools.threadSource：掛上就拋', () => {
    expect(() => applyPlugin(config, {})).toThrow('tools.threadSource()');
  });

  it('掛上前就中止：只回服務，不登記來源、不訂事件', () => {
    const controller = new AbortController();
    controller.abort();
    const calls: string[] = [];
    const provided = applyPlugin(
      config,
      {
        threadSource: () => {
          calls.push('source');
          return () => undefined;
        },
      },
      controller.signal,
      () => void calls.push('on'),
    );
    expect(provided.serviceFor(new SessionRegistry('x').root).summary(0)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it.each(['join', 'onDispose'])('thread 沒有 %s：這條 thread 掛不起來', (missing) => {
    const sources: ToolThreadSource[] = [];
    applyPlugin(config, {
      threadSource: (source: ToolThreadSource) => {
        sources.push(source);
        return () => undefined;
      },
    });
    const thread = fakeThread(tmpdir(), {
      join: () => undefined,
      onDispose: () => undefined,
      [missing]: undefined,
    });
    expect(() => sources[0]!(thread)).toThrow('thread.join()、thread.onDispose()');
  });
});

describe('沒有測試縫時講話的地方', () => {
  async function talkServices() {
    const root = await directory('nexus-wc-talk-root-');
    return (name: string) =>
      name === WORKSPACE_ROOT_SERVICE
        ? root
        : name === GIT_STARTER_SERVICE
          ? directGitStarter
          : undefined;
  }

  async function mounted(git: string | null) {
    const sources: ToolThreadSource[] = [];
    const info = vi.fn();
    const warn = vi.fn();
    applyPlugin(
      workspaceChangesConfigSchema.parse({ git, tempRoot: await directory('nexus-wc-temp-') }),
      {
        threadSource: (source: ToolThreadSource) => {
          sources.push(source);
          return () => undefined;
        },
      },
      new AbortController().signal,
      () => undefined,
      info,
    );
    const log = new SessionRegistry('talk').root;
    let observed: (event: SessionEvent) => void = () => undefined;
    const cleanups: (() => unknown)[] = [];
    sources[0]!(
      fakeThread(await directory('nexus-wc-talk-'), {
        services: { get: await talkServices() },
        logger: { warn },
        join: (install: (subject: unknown) => unknown) =>
          void install({
            address: { kind: 'root' },
            log,
            rootLog: log,
            observe: (listener: (event: SessionEvent) => void) => {
              observed = listener;
              return () => undefined;
            },
          }),
        onDispose: (cleanup: () => unknown) => void cleanups.push(cleanup),
      }),
    );
    return {
      info,
      warn,
      start: () => observed(log.append('turn/start', { kind: 'message', text: '改。' })),
      async dispose() {
        for (const cleanup of cleanups) await cleanup();
      },
    };
  }

  it('「沒有 git」走 log.info', async () => {
    const m = await mounted(null);
    await vi.waitFor(() =>
      expect(m.info).toHaveBeenCalledWith('workspace-changes: 沒有 git，只列檔案工具的改動'),
    );
    expect(m.warn).not.toHaveBeenCalled();
    await m.dispose();
  });

  it('失敗走這條 thread 的 logger.warn', async () => {
    const m = await mounted('/nonexistent/not-git');
    m.start();
    await vi.waitFor(() =>
      expect(m.warn).toHaveBeenCalledWith(expect.stringMatching(/not-git ENOENT/u)),
    );
    expect(m.info).not.toHaveBeenCalled();
    await m.dispose();
  });
});

describe('合格與否（#669）', () => {
  it('沒有工作區根：這條 thread 什麼都不接——不接會話、沒有收尾、服務答不出任何東西', async () => {
    const registry = createRegistry();
    const exit = registry.enter({ id: 'workspace-changes#0', name: 'workspace-changes' });
    createWorkspaceChanges({}).plugin.apply(registry, workspaceChangesConfigSchema.parse({}));
    exit();
    const log = new SessionRegistry('no-root').root;
    const service = registry.services.use(WORKSPACE_CHANGES_SERVICE).serviceFor(log);
    expect(service.summary(0)).toBeUndefined();
    await expect(service.diff(0, 0, new AbortController().signal)).resolves.toBeUndefined();
    expect(registry.sessions.installers()).toHaveLength(0);
    expect(registry.lifecycle.disposers()).toHaveLength(0);
    await expect(
      registry.dispatch.waterfall(
        'tools/pre-execute',
        execution('read_file', {}, ROOT_TOOL),
        async () => ({
          kind: 'allow' as const,
        }),
      ),
    ).resolves.toEqual({ kind: 'allow' });
  });

  it('沒有工作區根時上限寫壞照樣當場失敗（設定寫壞不因為這一次用不到就放過）', async () => {
    await expect(loadPlugins([createWorkspaceChanges({ maxFiles: 0 })])).rejects.toThrow(
      'workspace-changes requires a positive integer maxFiles',
    );
  });

  it('子代理的會話不記：接進來也不建記錄器，它自己的日誌沒有 workspace/changes', async () => {
    // 用 git 工作樹：真的有改動時，錯接上記錄器的會話會在收尾寫出 `workspace/changes`，所以這條不是空轉。
    const root = await repository({ 'a.md': 'a\n' });
    const tempRoot = await directory('nexus-wc-temp-');
    const registry = createRegistry();
    applyWorkspaceChangesTo(
      registry,
      createWorkspaceChanges({ tempRoot, info: () => undefined }),
      root,
    );
    const sessions = new SessionRegistry('sub');
    registry.sessions.bind(sessions);
    const log = sessions.root;
    createSessionRunner({
      address: { kind: 'subagent', runId: 'task-1' },
      log,
      rootLog: log,
      installers: registry.sessions.installers(),
    });
    log.append('turn/start', { kind: 'message', text: '子代理的一輪。' });
    await drain();
    await writeFile(join(root, 'a.md'), 'b\n');
    log.append('tool/result', { callId: 'sub-1', isError: false });
    log.append('turn/end', {});
    await drain();
    expect(log.events.some((event) => event.type === 'workspace/changes')).toBe(false);
    // 錯接上記錄器的話，這一輪開始排的基準快照會在 tempRoot 底下建暫存目錄（收尾的寫入走 agent/turn-stopping，這裡沒派）。
    // 基準是背景 I/O，沒有可等的把手；給它足夠的時間，突變驗證過接錯時這裡會紅。
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await readdir(tempRoot)).toEqual([]);
  });
});

describe('暫存目錄', () => {
  it('建出來是 0700（多人共用主機上別人讀不到副本），收掉時整個刪掉、摘要也不再服務', async () => {
    const m = await mount({ 'a.md': 'secret\n' });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.tool('edit_file', { file_path: 'a.md', old_string: 'secret', new_string: 'x' }, () =>
      writeFile(join(m.root, 'a.md'), 'x\n'),
    );
    result(m.log);
    await m.turnStopping();
    const [scratch] = await readdir(m.tempRoot);
    expect(scratch).toMatch(/^nexus-workspace-changes-/);
    const path = join(m.tempRoot, scratch!);
    expect((await stat(path)).mode & 0o777).toBe(0o700);
    // 副本真的在裡面——所以權限擋的是真的東西。
    const copies = await readdir(join(path, 'captures'));
    const contents = await Promise.all(
      copies.map((copy) => readFile(join(path, 'captures', copy), 'utf8')),
    );
    expect(contents).toContain('secret\n');
    const [event] = m.changes();
    await m.dispose();
    expect(await readdir(m.tempRoot)).toEqual([]);
    expect(m.service.summary(event!.seq)).toBeUndefined();
    expect(await m.service.diff(event!.seq, 0, new AbortController().signal)).toBeUndefined();
  });
});

/** 測試自己動 repo 用的 git：不吃環境裡的 `GIT_*`、全域與系統設定，提交者寫死。 */
function git(cwd: string, ...args: string[]): string {
  return gitWithInput(cwd, undefined, args);
}

/** 一段內容的 blob id。 */
function hashObject(cwd: string, content: string): string {
  return gitWithInput(cwd, content, ['hash-object', '--stdin']).trim();
}

function gitWithInput(cwd: string, input: string | undefined, args: readonly string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'init.defaultBranch=main',
      '-c',
      'advice.addEmbeddedRepo=false',
      ...args,
    ],
    {
      cwd,
      env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
      stdio: 'pipe',
      ...(input !== undefined && { input }),
    },
  );
}

/** 一個提交過 `files` 的 repo。 */
async function repository(files: Record<string, string>): Promise<string> {
  const root = await directory('nexus-wc-repo-');
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  git(root, 'init', '-q');
  // **關掉 git 的自動維護**，不然下面那次 `commit` 會在背景起一次 `git maintenance run --auto`，
  // 而它在 `.git/objects/` 底下建一個 `maintenance.lock` 再刪掉。{@link fingerprint} 掃到的 `.git`
  // 因此是會動的：CI 上量到過 `readdir` 列出那個 lock、`stat` 的時候它已經不在了（ENOENT）。
  // **修的是成因不是量具**——把 lock 檔濾掉會讓「收掉之後沒留下鎖」這件事一起變成看不見的。
  git(root, 'config', 'maintenance.auto', 'false');
  git(root, 'config', 'gc.auto', '0');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}

/** 一個目錄底下每一個檔的內容雜湊，依相對路徑。 */
async function fingerprint(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const path of (await readdir(root, { recursive: true })).sort()) {
    const absolute = join(root, path);
    if (!(await stat(absolute)).isFile()) continue;
    out[path] = createHash('sha1')
      .update(await readFile(absolute))
      .digest('hex');
  }
  return out;
}

describe('git 快照（#461）', () => {
  it('檔案工具以外的改動也列出來，行數由 git 算；改名認得出來；輪開始前沒提交的改動不算', async () => {
    const root = await repository({
      'a.md': 'one\ntwo\n',
      'old.md': 'same\n',
      'dirty.md': 'x\n',
    });
    // 使用者在這一輪之前就改了、沒提交：不是這一輪的。
    await writeFile(join(root, 'dirty.md'), 'x\ny\n');
    const m = await mount({}, {}, { root });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.settle();
    // 使用者在這一輪裡自己改的檔，沒有經過任何工具。
    await writeFile(join(root, 'a.md'), 'one\n2\nthree\n');
    await rename(join(root, 'old.md'), join(root, 'new.md'));
    // `submit_record` 寫進工作區：它不是 `mutationPath` 認得的工具，第一刀漏掉它。
    await m.tool('submit_record', { file_path: 'rows.csv', record: { a: 1 } }, () =>
      writeFile(join(root, 'rows.csv'), 'a\n1\n'),
    );
    result(m.log);
    await m.turnStopping();
    const [event] = m.changes();
    expect(m.service.summary(event!.seq)).toEqual({
      files: [
        { path: 'a.md', display: 'a.md', added: 2, deleted: 1 },
        { path: 'new.md', display: 'new.md', added: 0, deleted: 0 },
        { path: 'rows.csv', display: 'rows.csv', added: 2, deleted: 0 },
      ],
      total: 3,
      added: 4,
      deleted: 1,
    });
    const signal = new AbortController().signal;
    expect(await m.service.diff(event!.seq, 0, signal)).toMatchObject({
      kind: 'text',
      before: true,
      after: true,
      hunks: [{ lines: [' one', '-two', '+2', '+three'] }],
    });
    // 改名的那一側從舊路徑讀。
    expect(await m.service.diff(event!.seq, 1, signal)).toMatchObject({
      kind: 'text',
      before: true,
      after: true,
      hunks: [],
    });
    expect(await m.service.diff(event!.seq, 2, signal)).toMatchObject({
      before: false,
      after: true,
    });
    expect(m.warnings).toEqual([]);
  });

  it('模型沒呼叫工具的一輪：使用者改了檔也不記——要那一輪跑過工具才記', async () => {
    const root = await repository({ 'a.md': 'a\n' });
    const m = await mount({}, {}, { root });
    m.log.append('turn/start', { kind: 'message', text: '聊天。' });
    await m.settle();
    await writeFile(join(root, 'a.md'), 'b\n');
    await m.turnStopping();
    m.log.append('turn/end', {});
    await m.settle();
    expect(m.changes()).toEqual([]);
  });

  it('跟上次寫 index 同一秒改的同大小檔案，隔一秒收尾照樣看得到（私有 index 保留時間戳）', async () => {
    const second = (ms: number) => Math.floor(ms / 1000);
    let held = false;
    for (let attempt = 0; attempt < 5 && !held; attempt += 1) {
      // 從一秒的開頭起跑，commit、基準、改檔才落得進同一秒。
      await new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000)));
      const root = await repository({ 'a.md': 'a\n' });
      const m = await mount({}, {}, { root });
      m.log.append('turn/start', { kind: 'message', text: '改。' });
      await m.settle();
      await writeFile(join(root, 'a.md'), 'A\n');
      const indexWritten = (await stat(join(root, '.git', 'index'))).mtimeMs;
      const edited = await stat(join(root, 'a.md'));
      // 前提：改檔與上次寫 index 在同一秒。沒成立就換一個 repo 重來。
      if (second(edited.mtimeMs) !== second(indexWritten)) continue;
      held = true;
      // 收尾那次快照要落在下一秒，副本的時間戳才會比項目新。
      await new Promise((resolve) => setTimeout(resolve, 1100));
      result(m.log);
      await m.turnStopping();
      const [event] = m.changes();
      expect(m.service.summary(event!.seq)?.files).toEqual([
        { path: 'a.md', display: 'a.md', added: 1, deleted: 1 },
      ]);
    }
    expect(held).toBe(true);
  }, 20_000);

  it('repo 的 index、物件庫、ref 在一輪前後逐位元組不變；私有物件在暫存目錄裡，收掉時一起刪', async () => {
    const root = await repository({ 'a.md': 'a\n' });
    const before = await fingerprint(join(root, '.git'));
    const m = await mount({}, {}, { root });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.settle();
    await writeFile(join(root, 'a.md'), 'b\n');
    await writeFile(join(root, 'new.md'), 'n\n');
    result(m.log);
    await m.turnStopping();
    expect(m.changes()).toHaveLength(1);
    expect(await fingerprint(join(root, '.git'))).toEqual(before);

    const [scratch] = await readdir(m.tempRoot);
    const objects = Object.keys(await fingerprint(join(m.tempRoot, scratch!, 'objects')));
    // 這一輪新出現的兩個 blob 寫在私有庫裡，repo 的庫裡沒有。基準那棵樹就是已提交的那棵，所以沒有再寫一份。
    for (const content of ['b\n', 'n\n']) {
      const oid = hashObject(root, content);
      const loose = join(oid.slice(0, 2), oid.slice(2));
      expect(objects).toContain(loose);
      expect(Object.keys(before)).not.toContain(join('objects', loose));
    }
    await m.dispose();
    expect(await readdir(m.tempRoot)).toEqual([]);
  });

  it('被忽略的檔：檔案工具改的照副本列，其他人改的不列；巢狀 repo 裡的不列', async () => {
    const root = await repository({ '.gitignore': 'out/\n', 'a.md': 'a\n' });
    await mkdir(join(root, 'out'));
    await writeFile(join(root, 'out', 'tool.txt'), 'x\n');
    const nested = join(root, 'vendor');
    await mkdir(nested);
    await writeFile(join(nested, 'v.md'), 'v\n');
    git(nested, 'init', '-q');
    git(nested, 'add', '-A');
    git(nested, 'commit', '-q', '-m', 'v');
    git(root, 'add', 'vendor');
    git(root, 'commit', '-q', '-m', 'vendor');
    const m = await mount({}, {}, { root });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.tool('write_file', { file_path: 'out/tool.txt', content: 'y' }, () =>
      writeFile(join(root, 'out', 'tool.txt'), 'x\ny\n'),
    );
    await writeFile(join(root, 'out', 'other.txt'), 'o\n');
    await m.tool(
      'edit_file',
      { file_path: 'harness/vendor/v.md', old_string: 'v', new_string: 'w' },
      () => writeFile(join(nested, 'v.md'), 'w\n'),
    );
    result(m.log);
    await m.turnStopping();
    const [event] = m.changes();
    expect(m.service.summary(event!.seq)?.files).toEqual([
      { path: 'out/tool.txt', display: 'out/tool.txt', added: 1, deleted: 0 },
    ]);
  });

  it('repo 根在工作區之上：上面的檔以 `../` 顯示、`path` 是絕對路徑', async () => {
    const repo = await repository({ 'README.md': 'r\n', 'app/a.md': 'a\n' });
    const m = await mount({}, {}, { root: join(repo, 'app') });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.settle();
    await writeFile(join(repo, 'README.md'), 'r\ns\n');
    await writeFile(join(repo, 'app', 'a.md'), 'b\n');
    result(m.log);
    await m.turnStopping();
    const [event] = m.changes();
    expect(m.service.summary(event!.seq)?.files).toEqual([
      {
        path: join(await realpath(repo), 'README.md'),
        display: '../README.md',
        added: 1,
        deleted: 0,
      },
      { path: 'a.md', display: 'a.md', added: 1, deleted: 1 },
    ]);
  });

  it('經由符號連結寫的檔：快照與副本對到同一個標準路徑，只列一次', async () => {
    const repo = await repository({ 'real/a.md': 'a\n', 'b.md': 'b\n' });
    // 工作區裡一個指向 repo 內目錄的連結，與一個經由連結給的工作區根。
    await symlink(join(repo, 'real'), join(repo, 'alias'));
    git(repo, 'add', 'alias');
    git(repo, 'commit', '-q', '-m', 'alias');
    const link = join(await directory('nexus-wc-link-'), 'ws');
    await symlink(repo, link);
    const m = await mount({}, {}, { root: link });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.tool('edit_file', { file_path: 'alias/a.md', old_string: 'a', new_string: 'A' }, () =>
      writeFile(join(link, 'alias', 'a.md'), 'A\n'),
    );
    await m.tool('edit_file', { file_path: 'b.md', old_string: 'b', new_string: 'B' }, () =>
      writeFile(join(link, 'b.md'), 'B\n'),
    );
    result(m.log);
    await m.turnStopping();
    const [event] = m.changes();
    expect(m.service.summary(event!.seq)?.files).toEqual([
      { path: 'b.md', display: 'b.md', added: 1, deleted: 1 },
      { path: 'real/a.md', display: 'real/a.md', added: 1, deleted: 1 },
    ]);
    expect(m.warnings).toEqual([]);
  });

  it('沒有 git：在 repo 裡也只列檔案工具的改動，同第一刀', async () => {
    const root = await repository({ 'a.md': 'a\n', 'b.md': 'b\n' });
    const m = await mount({}, {}, { root, git: null });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.tool('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'A' }, () =>
      writeFile(join(root, 'a.md'), 'A\n'),
    );
    await writeFile(join(root, 'b.md'), 'B\n');
    result(m.log);
    await m.turnStopping();
    const [event] = m.changes();
    expect(m.service.summary(event!.seq)?.files.map((file) => file.path)).toEqual(['a.md']);
    // 沒有快照就沒有私有物件庫。
    const [scratch] = await readdir(m.tempRoot);
    expect(await readdir(join(m.tempRoot, scratch!))).toEqual(['captures']);
  });

  describe('沙箱不可用（#1946）', () => {
    /** 這一支 starter 的開關：`down` 時回 `sandbox-unavailable`，其餘直接 spawn。 */
    const switchable = (): { starter: GitStarter; down: boolean } => {
      const state: { starter: GitStarter; down: boolean } = {
        down: false,
        starter: (start) =>
          state.down ? Promise.resolve('sandbox-unavailable') : directGitStarter(start),
      };
      return state;
    };
    const turn = async (m: Mounted): Promise<void> => {
      m.log.append('turn/start', { kind: 'message', text: '改。' });
      await m.settle();
    };

    it('基準快照失敗、輪末恢復：這一輪不記，不出假 diff；不 warn；下一輪恢復記錄', async () => {
      const root = await repository({ 'a.md': 'a\n' });
      const gate = switchable();
      const m = await mount({}, {}, { root, gitStarter: gate.starter });
      gate.down = true;
      await turn(m);
      gate.down = false;
      await m.tool('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'b' }, () =>
        writeFile(join(root, 'a.md'), 'b\n'),
      );
      result(m.log);
      await m.turnStopping();
      m.log.append('turn/end', {});
      await m.settle();
      expect(m.changes()).toEqual([]);
      expect(m.warnings).toEqual([]);

      await turn(m);
      await writeFile(join(root, 'a.md'), 'c\n');
      result(m.log, 'd');
      await m.turnStopping();
      const [event] = m.changes();
      expect(m.service.summary(event!.seq)?.files.map((file) => file.path)).toEqual(['a.md']);
      expect(m.warnings).toEqual([]);
    });

    it('其他失敗照舊每次講', async () => {
      const root = await repository({ 'a.md': 'a\n' });
      const m = await mount({}, {}, { root, gitStarter: () => Promise.resolve('launch-failed') });
      for (const id of ['c', 'd']) {
        m.log.append('turn/start', { kind: 'message', text: '改。' });
        await m.settle();
        result(m.log, id);
        await m.turnStopping();
        m.log.append('turn/end', {});
        await m.settle();
      }
      expect(m.warnings).toHaveLength(2);
      expect(m.changes()).toEqual([]);
    });
  });

  it('git 失敗的一輪什麼都不記、留一行 warn，下一輪重來', async () => {
    const root = await repository({ 'a.md': 'a\n' });
    const m = await mount({}, {}, { root, git: join(root, 'not-git') });
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    // 有一顆檔案工具的副本：失敗的那一輪不能退成「沒有 repo」只列副本。
    await m.tool('edit_file', { file_path: 'a.md', old_string: 'a', new_string: 'b' }, () =>
      writeFile(join(root, 'a.md'), 'b\n'),
    );
    result(m.log);
    await m.turnStopping();
    expect(m.changes()).toEqual([]);
    expect(m.warnings).toHaveLength(1);
    expect(m.warnings[0]).toMatch(/^workspace-changes: Error: spawn .*not-git ENOENT/);
  });

  it('接上時重播的舊輪不跑 git；serve 重開後在核准點接回來，resume 那一刻才拍基準', async () => {
    const root = await repository({ 'a.md': 'a\n', 'b.md': 'b\n' });
    const tempRoot = await directory('nexus-wc-temp-');
    const registry = createRegistry();
    const service = applyWorkspaceChangesTo(
      registry,
      createWorkspaceChanges({ tempRoot, info: () => undefined }),
      root,
    );
    const sessions = new SessionRegistry(THREAD);
    registry.sessions.bind(sessions);
    const log = sessions.root;
    for (let turn = 0; turn < 3; turn += 1) {
      log.append('turn/start', { kind: 'message', text: `以前第 ${turn} 輪。` });
      log.append('tool/result', { callId: `old-${turn}`, isError: false });
      log.append('turn/end', {});
    }
    // 最後一輪停在核准點，serve 在這時重開。
    log.append('turn/start', { kind: 'message', text: '停在核准點的那一輪。' });
    log.append('tool/result', { callId: 'before-restart', isError: false });
    log.append('interrupt/raised', { interruptId: 'i1' });
    log.append('turn/end', {});
    createSessionRunner({
      address: { kind: 'root' },
      log,
      rootLog: log,
      installers: registry.sessions.installers(),
    });
    /** 等排著的工作落定，走產品路徑（同 `mount` 的 `settle`）：git 是子行程，繞事件迴圈等不到。 */
    const settle = () =>
      dispatchTool(registry, execution('read_file', {}, ROOT_TOOL), async () => undefined);
    await settle();
    // 重播完：沒有找 repo、沒有快照，所以連暫存目錄都沒建。
    expect(await readdir(tempRoot)).toEqual([]);
    expect(log.events.some((event) => event.type === 'workspace/changes')).toBe(false);

    // 在核准點停著的時候使用者改了 a.md：那是接回來之前的，不算。
    await writeFile(join(root, 'a.md'), 'A\n');
    log.append('turn/start', { kind: 'resume' });
    await settle();
    await writeFile(join(root, 'b.md'), 'B\n');
    log.append('tool/result', { callId: 'after-restart', isError: false });
    await turnStopping(registry);
    const [event] = log.events.filter((e) => e.type === 'workspace/changes');
    expect(
      service
        .serviceFor(log)
        .summary(event!.seq)
        ?.files.map((file) => file.path),
    ).toEqual(['b.md']);
    for (const { value } of registry.lifecycle.disposers()) await value();
  });
});
