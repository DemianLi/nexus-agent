/**
 * 工作區改動記錄器對輪形狀夾具表的行為（#3367）。
 *
 * 每個形狀裡每一輪起頭後記一顆帶複製 meta 的 `tool/result`（沒有 git 的組裝，這一輪就列那一份副本），每顆事件寫進日誌之後等
 * 記錄器排著的工作落定，看日誌上 `workspace/changes` 落在哪裡。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import {
  createRegistry,
  createSessionRunner,
  SessionLog,
  SessionRegistry,
  WORKSPACE_ROOT_SERVICE,
} from '@nexus/core';
import type { PipelineExecution } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';

import { directGitStarter, GIT_STARTER_SERVICE, workspaceChangesConfigSchema } from './index.js';
import { createWorkspaceChanges } from '../test/workspace-changes-shell.test.helper.js';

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
    thread: 'wc-shape',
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
        threadId: 'wc-shape',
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
describe('workspace-changes 記錄器對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, async () => {
      expect(await recorded(shape)).toEqual(RECORDED[shape.name]);
    });
  }
});
