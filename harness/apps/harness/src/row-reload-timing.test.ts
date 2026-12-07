import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { tool } from '@langchain/core/tools';
import { CONCURRENCY_SAFE_METADATA_KEY, SessionRegistry } from '@nexus/core';
import type { NexusPlugin, PluginEntry, PluginRegistry } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createCordisRoot, entryApprovalChannel } from './cordis-root.js';
import type { CordisRoot, NexusAssembly } from './cordis-root.js';
import { withScriptedModel } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { toAgentInvocation } from './messages.js';
import { loadDefaultPlugins } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { seedHomePatch } from './plugin-journal.fixture.js';
import { ROW_RULES } from './plugin-row-rules.js';
import type { ScriptedTurn } from './scripted-model.js';

const temporary: string[] = [];
const roots: CordisRoot[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose().catch(() => {});
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home(): { readonly env: NodeJS.ProcessEnv; readonly dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-row-reload-'));
  chmodSync(dir, 0o700);
  temporary.push(dir);
  return { env: { [HARNESS_HOME_ENV]: dir }, dir };
}

const warnNothing = (): void => {};

async function boot(env: NodeJS.ProcessEnv): Promise<{
  readonly root: CordisRoot;
  readonly loaded: LoadedPluginConfig;
  readonly assembly: NexusAssembly;
}> {
  const root = createCordisRoot({ channel: entryApprovalChannel(undefined) });
  roots.push(root);
  const loaded = await loadDefaultPlugins({ env, warn: warnNothing }, { tree: root.tree });
  const assembly = await root.boot('serve', { plugins: loaded.plugins });
  return { root, loaded, assembly };
}

async function reload(
  h: { readonly env: NodeJS.ProcessEnv; readonly dir: string },
  root: CordisRoot,
  patch: string,
): Promise<LoadedPluginConfig> {
  seedHomePatch(h.dir, patch);
  const loaded = await loadDefaultPlugins({ env: h.env, warn: warnNothing }, { tree: root.tree });
  expect(loaded.dropped).toEqual([]);
  return loaded;
}

describe('agent-default-model：沒帶 --live 時每條 thread 組裝才讀', () => {
  it('表上寫的是 next-thread', () => {
    expect(ROW_RULES.find((rule) => rule.id === 'agent-default-model')?.reload).toBe('next-thread');
  });

  it('設定中途把 provider 改到一個不存在的列：新 thread 組裝時讀到新值而拋', async () => {
    const h = home();
    const booted = await boot(h.env);

    const reloaded = await reload(
      h,
      booted.root,
      ['- id: agent-default-model', '  config:', '    provider: no-such-provider', ''].join('\n'),
    );

    await expect(
      booted.assembly.create({ live: false }, { plugins: reloaded.plugins }),
    ).rejects.toThrow(/agent-default-model 的 provider "no-such-provider"/u);
  }, 60000);
});

/** 宣告可以跟別顆重疊：沒宣告的工具一步裡會串行，量不到上限。 */
function probePlugin(meter: { inFlight: number; max: number }): NexusPlugin<unknown> {
  return {
    name: 'row-reload-probe',
    apply(registry: PluginRegistry): void {
      registry.tools.register(
        tool(
          async ({ i }: { i: number }) => {
            meter.inFlight += 1;
            meter.max = Math.max(meter.max, meter.inFlight);
            await new Promise((resolve) => setTimeout(resolve, 40));
            meter.inFlight -= 1;
            return `done ${i}`;
          },
          {
            name: 'probe',
            description: '睡一下。',
            schema: z.object({ i: z.number() }),
            metadata: { [CONCURRENCY_SAFE_METADATA_KEY]: true },
          },
        ),
      );
    },
  };
}

const BURST = 4;

function burstTurns(): ScriptedTurn[] {
  return [
    {
      content: '',
      toolCalls: Array.from({ length: BURST }, (_, i) => ({
        name: 'probe',
        args: { i },
        id: `c${i}`,
      })),
    },
    { content: '好。' },
  ];
}

async function openProbeThread(
  assembly: NexusAssembly,
  loaded: LoadedPluginConfig,
  threadId: string,
) {
  const meter = { inFlight: 0, max: 0 };
  const plugins: PluginEntry[] = [
    ...withScriptedModel([...loaded.plugins], burstTurns()),
    { id: 'row-reload-probe', plugin: probePlugin(meter) as never, config: {} },
  ];
  const built = await assembly.create({ live: false }, { plugins });
  const attachment = built.attachSessions(new SessionRegistry(threadId));
  return {
    async peak(): Promise<number> {
      try {
        await built.agent.invoke(toAgentInvocation('開始'), {
          configurable: { thread_id: threadId },
        });
      } finally {
        await attachment.detach();
        await built.dispose();
      }
      return meter.max;
    },
  };
}

async function peakInFlight(
  assembly: NexusAssembly,
  loaded: LoadedPluginConfig,
  threadId: string,
): Promise<number> {
  return (await openProbeThread(assembly, loaded, threadId)).peak();
}

describe('agent-loop：maxParallelToolCalls 在每條 thread 組裝時讀', () => {
  it('表上寫的是 next-thread', () => {
    expect(ROW_RULES.find((rule) => rule.id === 'agent-loop')?.reload).toBe('next-thread');
  });

  it('設定中途把上限從出貨的 10 改成 1：改之前組的 thread 同一步重疊 4 顆，改之後新組的 thread 一顆一顆跑', async () => {
    const h = home();
    const booted = await boot(h.env);
    expect(await peakInFlight(booted.assembly, booted.loaded, 'before')).toBe(BURST);

    const reloaded = await reload(
      h,
      booted.root,
      ['- id: agent-loop', '  config:', '    maxParallelToolCalls: 1', ''].join('\n'),
    );
    expect(await peakInFlight(booted.assembly, reloaded, 'after')).toBe(1);
  }, 60000);

  it('改設定之前就組好的 thread，改設定之後才跑，仍是舊上限（同一步重疊 4 顆）', async () => {
    const h = home();
    const booted = await boot(h.env);
    const open = await openProbeThread(booted.assembly, booted.loaded, 'open');

    const reloaded = await reload(
      h,
      booted.root,
      ['- id: agent-loop', '  config:', '    maxParallelToolCalls: 1', ''].join('\n'),
    );
    expect(await peakInFlight(booted.assembly, reloaded, 'fresh')).toBe(1);
    expect(await open.peak()).toBe(BURST);
  }, 60000);
});
