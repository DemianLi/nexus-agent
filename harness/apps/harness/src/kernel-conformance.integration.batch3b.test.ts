import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HumanMessage } from '@langchain/core/messages';
import { manifest as skillsManifest, plugin as skills } from '@nexus/plugin-skills';
import {
  manifest as invocationManifest,
  plugin as invocation,
} from '@nexus/plugin-skills/invocation';
import { manifest as tokenMeterManifest, plugin as tokenMeter } from '@nexus/plugin-token-meter';
import { manifest as trajectoryManifest, plugin as trajectory } from '@nexus/plugin-trajectory';
import { leafShapeOf } from '@nexus/sdk/v2';
import { FilesystemBackend } from 'deepagents';
import { afterAll, describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import { preStepArgs } from './kernel-conformance-hooks.testkit.js';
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
/** 一份只有 `demo` 這個技能的工作區。 */
function skillRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nexus-batch3b-'));
  roots.push(root);
  mkdirSync(join(root, 'skills', 'demo'), { recursive: true });
  writeFileSync(
    join(root, 'skills', 'demo', 'SKILL.md'),
    '---\nname: demo\ndescription: 示範。\n---\n照做。\n',
  );
  return root;
}

const projectionBindings = (): Bindings => {
  const items = registry();
  return {
    handles: { projections: (scope) => ({ register: () => items.take(scope) }) },
    residue: () => items.live.size,
  };
};

const bindingsOf: Record<string, () => Bindings> = {
  skills: () => {
    const items = registry();
    return {
      handles: { skillSources: (scope) => ({ addSource: () => items.take(scope) }) },
      residue: () => items.live.size,
    };
  },
  'skill-invocation': () => {
    const items = registry();
    return {
      handles: {
        agentLoop: (scope) => ({ preStep: () => items.take(scope) }),
        fs: () => ({
          forCall: () => ({
            kind: 'ok',
            address: { kind: 'root' },
            fs: {
              backend: () => new FilesystemBackend({ rootDir: skillRoot(), virtualMode: true }),
              skillSources: () => ['/skills/'],
            },
          }),
        }),
      },
      residue: () => items.live.size,
      samples: { 'agentLoop/preStep': [preStepArgs([new HumanMessage('/demo 幫我')])] },
    };
  },
  'token-meter': projectionBindings,
  trajectory: projectionBindings,
};

const TARGETS: readonly {
  row: string;
  manifest: unknown;
  plugin: Parameters<typeof leafShapeOf>[0];
}[] = [
  { row: 'skills', manifest: skillsManifest, plugin: skills },
  { row: 'skill-invocation', manifest: invocationManifest, plugin: invocation },
  { row: 'token-meter', manifest: tokenMeterManifest, plugin: tokenMeter },
  { row: 'trajectory', manifest: trajectoryManifest, plugin: trajectory },
] as never;

describe.skipIf(BIN === undefined)(
  '批 3b 的新一致性套件：真的內核加真的葉子（#3517）',
  GUARD,
  () => {
    for (const target of TARGETS) {
      it(`${target.row}（contract: v2）九格全綠，而且真的跑了`, async () => {
        const result = await checkKernelConformance({
          row: target.row,
          manifest: target.manifest,
          plugin: leafShapeOf(target.plugin),
          config: {},
          bindings: bindingsOf[target.row]!,
        });
        expect(result.failures).toEqual([]);
        expect(result.ran).toBe(true);
      });
    }

    describe('突變：兩個會紅（卡的〈判斷表〉）', () => {
      it('把 projections 從 token-meter 的 manifest 拿掉、apply 仍用 → 掛不上來，unload 紅', async () => {
        const result = await checkKernelConformance({
          row: 'token-meter',
          manifest: { ...tokenMeterManifest, consumes: [] },
          plugin: leafShapeOf(tokenMeter),
          config: {},
          bindings: bindingsOf['token-meter']!,
        });
        expect(result.ran).toBe(true);
        expect(result.failures.map((failure) => failure.check)).toContain('unload');
        expect(result.failures.map((failure) => failure.message).join('\n')).toContain('掛不上來');
      });

      it('卸載時不撤投影（登記了卻沒交 disposer）→ unload 紅，指名活資源沒回到掛載前', async () => {
        const result = await checkKernelConformance({
          row: 'trajectory',
          manifest: trajectoryManifest,
          plugin: leafShapeOf(trajectory),
          config: {},
          bindings: () => {
            const leaked = new Set<object>();
            return {
              handles: {
                projections: () => ({
                  register: () => {
                    leaked.add({});
                  },
                }),
              },
              residue: () => leaked.size,
            };
          },
        });
        expect(result.ran).toBe(true);
        expect(result.failures.map((failure) => failure.check)).toEqual(['unload']);
        expect(result.failures[0]?.message).toContain('卸載後活資源是 2，掛載前是 0');
      });
    });
  },
);
