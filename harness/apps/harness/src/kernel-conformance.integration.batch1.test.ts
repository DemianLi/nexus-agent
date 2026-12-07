import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  manifest as agentInstructionsManifest,
  plugin as agentInstructions,
} from '@nexus/plugin-agent-instructions';
import { manifest as askUserManifest, plugin as askUser } from '@nexus/plugin-ask-user';
import { manifest as diagramManifest, plugin as diagram } from '@nexus/plugin-diagram';
import { manifest as echoManifest, plugin as echo } from '@nexus/plugin-echo';
import { manifest as memoryManifest, plugin as memory } from '@nexus/plugin-memory';
import { manifest as timeContextManifest, plugin as timeContext } from '@nexus/plugin-time-context';
import { leafShapeOf } from '@nexus/sdk/v2';
import { FilesystemBackend } from 'deepagents';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { BIN } from './kernel-composition-testkit.js';
import { preStepArgs } from './kernel-conformance-hooks.testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import type { RowScope } from './kernel-leaf.js';

const GUARD = { timeout: 120_000 };

function registry() {
  const live = new Set<object>();
  const take = (scope: RowScope): object => {
    const token = {};
    live.add(token);
    scope.defer(() => {
      live.delete(token);
    });
    return token;
  };
  return { live, take };
}

type Bindings = ReturnType<KernelConformanceTarget['bindings']>;

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'nexus-batch1-'));
  roots.push(root);
  writeFileSync(join(root, 'AGENTS.md'), '照做。\n');
  return root;
}

const bindingsOf: Record<string, () => Bindings> = {
  echo: () => {
    const items = registry();
    return {
      handles: { tools: (scope) => ({ register: () => items.take(scope) }) },
      residue: () => items.live.size,
    };
  },
  diagram: () => {
    const items = registry();
    return {
      handles: { tools: (scope) => ({ register: () => items.take(scope) }) },
      residue: () => items.live.size,
    };
  },
  memory: () => {
    const items = registry();
    return {
      handles: { memory: (scope) => ({ addSource: () => items.take(scope) }) },
      residue: () => items.live.size,
    };
  },
  'ask-user': () => {
    const items = registry();
    return {
      handles: {
        tools: (scope) => ({ register: () => items.take(scope) }),
        approvalChannel: () => ({ current: () => ({ kind: 'human' }) }),
      },
      residue: () => items.live.size,
    };
  },
  'agent-instructions': () => {
    const items = registry();
    return {
      handles: {
        agentLoop: (scope) => ({ preStep: () => items.take(scope) }),
        fs: () => ({
          forCall: () => ({
            kind: 'ok',
            address: { kind: 'root' },
            fs: {
              backend: () => new FilesystemBackend({ rootDir: workspace(), virtualMode: true }),
              sharedWorkspacePrefix: () => undefined,
            },
          }),
        }),
      },
      residue: () => items.live.size,
      samples: { 'agentLoop/preStep': [preStepArgs()] },
    };
  },
  'time-context': () => {
    const items = registry();
    return {
      handles: {
        agentLoop: (scope) => ({ preStep: () => items.take(scope) }),
        sessionLookup: () => ({ forCall: () => ({ kind: 'not-attached' }) }),
      },
      residue: () => items.live.size,
      samples: { 'agentLoop/preStep': [preStepArgs()] },
    };
  },
};

const TARGETS: readonly {
  row: string;
  manifest: unknown;
  plugin: Parameters<typeof leafShapeOf>[0];
  config: Record<string, unknown>;
}[] = [
  { row: 'echo', manifest: echoManifest, plugin: echo, config: { prefix: '回聲' } },
  { row: 'diagram', manifest: diagramManifest, plugin: diagram, config: {} },
  { row: 'memory', manifest: memoryManifest, plugin: memory, config: {} },
  { row: 'ask-user', manifest: askUserManifest, plugin: askUser, config: {} },
  {
    row: 'agent-instructions',
    manifest: agentInstructionsManifest,
    plugin: agentInstructions,
    config: {},
  },
  { row: 'time-context', manifest: timeContextManifest, plugin: timeContext, config: {} },
] as never;

describe.skipIf(BIN === undefined)(
  '批 1 的新一致性套件：真的內核加真的葉子（#3409）',
  GUARD,
  () => {
    for (const target of TARGETS) {
      it(`${target.row}（contract: v2）十格全綠，而且真的跑了`, async () => {
        const result = await checkKernelConformance({
          row: target.row,
          manifest: target.manifest,
          plugin: leafShapeOf(target.plugin),
          config: target.config,
          bindings: bindingsOf[target.row]!,
        });
        expect(result.failures).toEqual([]);
        expect(result.ran).toBe(true);
      });
    }

    describe('突變：兩個會紅（卡的〈判斷表〉）', () => {
      it('把 tools 從 manifest 的 consumes 拿掉、apply 仍用 → 掛不上來，unload 紅', async () => {
        const result = await checkKernelConformance({
          row: 'echo',
          manifest: { ...echoManifest, consumes: [] },
          plugin: leafShapeOf(echo),
          config: { prefix: '回聲' },
          bindings: bindingsOf.echo!,
        });
        expect(result.ran).toBe(true);
        expect(result.failures.map((failure) => failure.check)).toContain('unload');
        expect(result.failures.map((failure) => failure.message).join('\n')).toContain('掛不上來');
        expect(result.failures.map((failure) => failure.check)).toContain('hooks-schema');
        expect(result.failures.map((failure) => failure.message).join('\n')).toContain(
          '掛不上來，量不到 hook',
        );
      });

      it('time-context 交出不合 schema 的注入訊息 → hooks-schema 紅並指名那一列', async () => {
        const shape = leafShapeOf(timeContext);
        const result = await checkKernelConformance({
          row: 'time-context',
          manifest: timeContextManifest,
          plugin: {
            ...shape,
            apply: (handles: never, config: never, signal: AbortSignal) => {
              const given = handles as unknown as Parameters<typeof timeContext.apply>[0];
              return shape.apply(
                {
                  ...given,
                  agentLoop: {
                    preStep: (name: string) =>
                      given.agentLoop.preStep(name, () => [{ content: 42 as never }]),
                  },
                } as never,
                config,
                signal,
              );
            },
          },
          config: {},
          bindings: bindingsOf['time-context']!,
        });
        expect(result.failures.map((failure) => failure.check)).toEqual(['hooks-schema']);
        expect(result.failures[0]?.message).toContain('列 time-context');
        expect(result.failures[0]?.message).toContain('agentLoop/preStep 交出的值不合輸出 schema');
      });

      it('manifest 少宣告接了的 hook、或換成另一份 schema → hooks-schema 紅', async () => {
        const check = (hooks: unknown) =>
          checkKernelConformance({
            row: 'time-context',
            manifest: { ...timeContextManifest, hooks },
            plugin: leafShapeOf(timeContext),
            config: {},
            bindings: bindingsOf['time-context']!,
          });
        const undeclared = await check({});
        expect(undeclared.failures.map((failure) => failure.message)).toEqual([
          '列 time-context：接了 manifest.hooks 沒宣告的 agentLoop/preStep',
        ]);
        const loose = await check({
          'agentLoop/preStep': { input: z.unknown(), output: z.unknown() },
        });
        expect(loose.failures.map((failure) => failure.message)).toEqual([
          '列 time-context：manifest.hooks 的 agentLoop/preStep 不是 @nexus/sdk 的 HOOKS 那一份',
        ]);
      });

      it('dispose 漏收一個 effect（登記了卻沒交 disposer）→ unload 紅，指名活資源沒回到掛載前', async () => {
        const result = await checkKernelConformance({
          row: 'echo',
          manifest: echoManifest,
          plugin: leafShapeOf(echo),
          config: { prefix: '回聲' },
          bindings: () => {
            const live = new Set<object>();
            return {
              handles: {
                tools: () => ({
                  register: () => {
                    live.add({});
                  },
                }),
              },
              residue: () => live.size,
            };
          },
        });
        expect(result.ran).toBe(true);
        expect(result.failures.map((failure) => failure.check)).toEqual(['unload']);
        expect(result.failures[0]?.message).toContain('卸載後活資源是 1，掛載前是 0');
      });
    });
  },
);
