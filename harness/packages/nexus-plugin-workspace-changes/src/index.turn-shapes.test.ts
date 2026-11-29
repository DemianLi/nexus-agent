/**
 * 工作區改動記錄器與配套入口對輪形狀夾具表的行為（#3367）。
 *
 * 記錄器：每個形狀裡每一輪起頭後記一顆帶複製 meta 的 `tool/result`（沒有 git 的組裝，這一輪就列那一份副本），每顆事件寫進日誌之後等
 * 記錄器排著的工作落定，看日誌上 `workspace/changes` 落在哪裡。配套入口：每一輪起頭後一顆 `tool/result`，整段之後一顆
 * `workspace/changes`，看它報什麼。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { ExtraEvent, TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import {
  createInvariantRunner,
  createRegistry,
  createSessionRunner,
  SessionLog,
  SessionRegistry,
  WORKSPACE_ROOT_SERVICE,
} from '@nexus/core';
import type { PipelineExecution } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createWorkspaceChanges,
  directGitStarter,
  GIT_STARTER_SERVICE,
  workspaceChangesConfigSchema,
} from './index.js';
import { WORKSPACE_CHANGES_INVARIANT_PACKAGE, workspaceChangesInvariant } from './invariant.js';

const cleanup: string[] = [];
afterEach(async () => {
  for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true });
});

async function directory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(path);
  return path;
}

async function mount(seed: (log: SessionLog) => void = () => undefined) {
  const root = await directory('nexus-wc-shape-root-');
  const tempRoot = await directory('nexus-wc-shape-temp-');
  const entry = createWorkspaceChanges({ tempRoot, warn: () => undefined, info: () => undefined });
  const registry = createRegistry();
  const host = registry.enter({ id: 'host-services#0', name: 'host-services' });
  registry.services.provide(WORKSPACE_ROOT_SERVICE, root);
  registry.services.provide(GIT_STARTER_SERVICE, directGitStarter);
  host();
  const exit = registry.enter({ id: 'workspace-changes#0', name: entry.plugin.name });
  entry.plugin.apply(registry, workspaceChangesConfigSchema.parse(entry.config));
  exit();
  const sessions = new SessionRegistry('wc-shape');
  registry.sessions.bind(sessions);
  const log = sessions.root;
  seed(log);
  createSessionRunner({
    address: { kind: 'root' },
    log,
    rootLog: log,
    installers: registry.sessions.installers(),
  });
  const execution = (name: string, args: unknown): PipelineExecution => ({
    callId: `call-${name}`,
    name,
    args,
    agent: { kind: 'root' },
    thread: undefined,
    signal: undefined,
  });
  const settle = (): Promise<unknown> =>
    registry.dispatch.waterfall('tools/pre-execute', execution('read_file', {}), async () => ({
      kind: 'allow' as const,
    }));
  let writes = 0;
  /** 一次改檔：擷取、改、記一顆 `tool/result`。 */
  const write = async (): Promise<void> => {
    writes += 1;
    const name = `new${writes}.md`;
    const exec = execution('write_file', { file_path: name, content: 'hi\n' });
    await registry.dispatch.waterfall('tools/pre-execute', exec, async () => ({
      kind: 'allow' as const,
    }));
    await registry.dispatch.waterfall('tools/execute', exec, async () => {
      await writeFile(join(root, name), 'hi\n');
      return {
        kind: 'message' as const,
        content: 'ok',
        blocks: [{ type: 'text' as const, text: 'ok' }],
        isError: false,
      };
    });
    log.append('tool/result', { callId: `c${writes}`, isError: false });
  };
  return {
    log,
    settle,
    write,
    stopping: (): Promise<unknown> =>
      registry.dispatch.serial('agent/turn-stopping', {
        threadId: undefined,
        step: 1,
        signal: new AbortController().signal,
      }),
    types: (): string =>
      log.events.map((event) => event.type.replace('workspace/changes', 'WC')).join(' '),
    async dispose(): Promise<void> {
      for (const dispose of registry.lifecycle.disposers()) await dispose.value();
    },
  };
}

async function recorded(shape: TurnShape): Promise<string> {
  const m = await mount();
  for (const event of shapeEvents(shape)) {
    m.log.append(event.type as never, event.data as never);
    if (event.type === 'turn/start') await m.write();
    await m.settle();
  }
  await m.dispose();
  return m.types();
}

function violations(shape: TurnShape): string[] {
  const log = new SessionLog('wc-invariant');
  const found: string[] = [];
  createInvariantRunner({
    log,
    companions: [
      {
        packageName: WORKSPACE_CHANGES_INVARIANT_PACKAGE,
        installer: workspaceChangesInvariant,
        origin: { id: 'workspace-changes-invariant#0', name: 'workspace-changes-invariant' },
      },
    ],
    onViolation: (error) => found.push(error.message),
    warn: () => undefined,
  });
  const tail: ExtraEvent = { type: 'workspace/changes', data: {} };
  const events = shapeEvents(shape, {
    afterTurnStart: () => [{ type: 'tool/result', data: { callId: 'c', isError: false } }],
    tail: () => [tail],
  });
  for (const event of events) {
    try {
      log.append(event.type as never, event.data as never);
    } catch {
      break;
    }
  }
  return found.map((message) => message.replace(/seq \d+/u, 'seq N'));
}

const RECORDED: Record<string, string> = {
  completed: 'turn/start tool/result turn/end WC',
  aborted: 'turn/start tool/result model/start turn/end WC',
  failed: 'turn/start tool/result turn/failed WC',
  'parked-then-resume': 'turn/start tool/result interrupt/raised turn/end turn/start tool/result',
  'crash-repaired-before-seed': 'turn/start tool/result model/start turn/end WC session/end-seed',
  'legacy-open-seed-then-repair': 'turn/start tool/result model/start session/end-seed turn/end WC',
  'open-seed-new-turn':
    'turn/start tool/result model/start session/end-seed turn/start tool/result',
  'unclosed-then-start': 'turn/start tool/result turn/start tool/result',
  'no-turns': 'todo/write model/start',
  'fork-inherited-prefix':
    'turn/start tool/result turn/end WC session/end-seed turn/start tool/result',
};
const VIOLATIONS: Record<string, string[]> = {
  completed: [],
  aborted: [],
  failed: [],
  'parked-then-resume': [],
  'crash-repaired-before-seed': [],
  'legacy-open-seed-then-repair': [],
  'open-seed-new-turn': [],
  'unclosed-then-start': [],
  'no-turns': [
    'invariant violated by "@nexus/plugin-workspace-changes": workspace/changes（seq N）前面沒有 turn/start：它只寫在 root 的一輪裡',
  ],
  'fork-inherited-prefix': [],
};

describe('workspace-changes 記錄器對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, async () => {
      expect(await recorded(shape)).toEqual(RECORDED[shape.name]);
    });
  }
});

describe('workspace-changes 配套入口對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(violations(shape)).toEqual(VIOLATIONS[shape.name]);
    });
  }
});

describe('workspace-changes 記錄器跨過 session/end-seed', () => {
  it('停在核准點、重啟之後的 resume 接回重啟前那一輪：整輪記一次，不因 seed 丟掉狀態', async () => {
    const m = await mount((log) => {
      log.append('turn/start', { kind: 'message', text: '停在核准點的那一輪。' });
      log.append('tool/result', { callId: 'before-restart', isError: false });
      log.append('interrupt/raised', { interruptId: 'i1' });
      log.append('turn/end', {});
      log.append('session/end-seed', {});
    });
    await m.settle();
    expect(m.types()).toBe('turn/start tool/result interrupt/raised turn/end session/end-seed');
    m.log.append('turn/start', { kind: 'resume' });
    await m.settle();
    await m.write();
    await m.stopping();
    m.log.append('turn/end', {});
    await m.settle();
    await m.dispose();
    expect(m.types()).toBe(
      'turn/start tool/result interrupt/raised turn/end session/end-seed turn/start tool/result WC turn/end',
    );
  });
});

describe('workspace-changes 記錄器對連著的收輪事件', () => {
  it('turn/end 之後緊接 turn/failed（中間沒等工作落定）：每一顆收輪事件都叫一次補記', async () => {
    const m = await mount();
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.write();
    m.log.append('turn/end', {});
    m.log.append('turn/failed', { message: '壞了' });
    await m.settle();
    await m.dispose();
    expect(m.types()).toBe('turn/start tool/result turn/end turn/failed WC WC');
  });

  it('停在核准點的 turn/end 之後緊接 turn/failed：都不補記', async () => {
    const m = await mount();
    m.log.append('turn/start', { kind: 'message', text: '改。' });
    await m.write();
    m.log.append('interrupt/raised', { interruptId: 'i1' });
    m.log.append('turn/end', {});
    m.log.append('turn/failed', { message: '壞了' });
    await m.settle();
    await m.dispose();
    expect(m.types()).toBe('turn/start tool/result interrupt/raised turn/end turn/failed');
  });
});
