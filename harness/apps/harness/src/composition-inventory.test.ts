import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  currentSupply,
  gapsOf,
  ROW_TARGETS,
  rustHostServices,
  unmigratedTargets,
  usesOf,
} from './composition-inventory.testkit.js';
import type { Supply, Target } from './composition-inventory.testkit.js';
import { repositoryRoot } from './package-invariants.js';

const KNOWN: Readonly<Record<string, readonly string[]>> = {
  '#3415': ['@nexus/plugin-system-prompt｜ctx.effect'],
  '#3462': [
    '@nexus/plugin-commands｜registry.commands.find',
    '@nexus/plugin-feedback｜commands.register',
    '@nexus/plugin-feedback｜sessionDurability.checkpoint',
    '@nexus/plugin-feedback｜服務 commands',
    '@nexus/plugin-feedback｜服務 sessionDurability',
    '@nexus/plugin-feedback｜選配 sessionDurability',
    '@nexus/plugin-goal｜commands.register',
    '@nexus/plugin-goal｜服務 commands',
    '@nexus/plugin-permission-presets｜commands.register',
    '@nexus/plugin-permission-presets｜projections.register',
    '@nexus/plugin-permission-presets｜服務 commands',
    '@nexus/plugin-permission-presets｜服務 projections',
    '@nexus/plugin-plan-mode｜commands.register',
    '@nexus/plugin-plan-mode｜服務 commands',
    '@nexus/plugin-skills｜skillSources.addSource',
    '@nexus/plugin-skills｜服務 skillSources',
    '@nexus/plugin-token-meter｜projections.register',
    '@nexus/plugin-token-meter｜服務 projections',
    '@nexus/plugin-trajectory｜projections.register',
    '@nexus/plugin-trajectory｜服務 projections',
  ],
  '#3463': [
    '@nexus/core/repeat-reminder｜registry.services.provide(repeatReminder)',
    '@nexus/core/summarization｜registry.services.provide(summarization)',
    '@nexus/core/tool-result-pruner｜registry.services.provide(toolResultPruning)',
    '@nexus/plugin-feedback｜提供 messageFeedback',
    '@nexus/plugin-goal｜提供 goals',
    '@nexus/plugin-permission-presets｜提供 permissionPresets',
    '@nexus/plugin-system-prompt｜提供 systemPrompt',
    '@nexus/plugin-telemetry-otel｜registry.services.provide(sessionTelemetry)',
    '@nexus/plugin-workspace-changes｜registry.services.provide(workspaceChanges)',
  ],
  '#3465': ['@nexus/plugin-mcp｜thread.gate', '@nexus/plugin-submit-record｜tools.gate'],
  '#3466': [
    '@nexus/plugin-mcp｜thread.admit',
    '@nexus/plugin-mcp｜thread.logger',
    '@nexus/plugin-mcp｜thread.onDispose',
    '@nexus/plugin-mcp｜thread.register',
    '@nexus/plugin-mcp｜thread.section',
    '@nexus/plugin-mcp｜thread.services.get(channel)',
    '@nexus/plugin-mcp｜thread.services.get(hostBridge)',
    '@nexus/plugin-mcp｜thread.services.get(mcp:credentials)',
    '@nexus/plugin-mcp｜thread.services.get(mcp:pool)',
    '@nexus/plugin-mcp｜thread.services.get(mcpGuard)',
    '@nexus/plugin-mcp｜thread.services.get(mcpHostRow)',
    '@nexus/plugin-mcp｜thread.services.get(mcpSandbox)',
    '@nexus/plugin-mcp｜thread.shared',
    '@nexus/plugin-mcp｜tools.threadSource',
    '@nexus/plugin-plan-mode｜thread.join',
    '@nexus/plugin-plan-mode｜thread.logger',
    '@nexus/plugin-plan-mode｜thread.on',
    '@nexus/plugin-plan-mode｜thread.section',
    '@nexus/plugin-plan-mode｜tools.threadSource',
    '@nexus/plugin-sandbox-policy｜thread.join',
    '@nexus/plugin-sandbox-policy｜thread.on',
    '@nexus/plugin-sandbox-policy｜thread.provide',
    '@nexus/plugin-sandbox-policy｜thread.register',
    '@nexus/plugin-sandbox-policy｜thread.section',
    '@nexus/plugin-sandbox-policy｜thread.services.get(approvalPolicy)',
    '@nexus/plugin-sandbox-policy｜thread.services.get(channel)',
    '@nexus/plugin-sandbox-policy｜thread.services.get(fsContainment)',
    '@nexus/plugin-sandbox-policy｜thread.services.get(sandboxPolicy)',
    '@nexus/plugin-sandbox-policy｜thread.services.get(sharedWorkspace)',
    '@nexus/plugin-sandbox-policy｜tools.threadSource',
    '@nexus/plugin-workspace-changes｜registry.lifecycle.onDispose',
    '@nexus/plugin-workspace-changes｜registry.services.get(gitStarter)',
    '@nexus/plugin-workspace-changes｜registry.services.get(workspaceRoot)',
    '@nexus/plugin-workspace-changes｜registry.sessions.join',
  ],
  '#3467': [
    '@nexus/plugin-commands｜registry.invariants.register',
    '@nexus/plugin-goal｜registry.invariants.register',
    '@nexus/plugin-plan-mode｜registry.invariants.register',
    '@nexus/plugin-sandbox-policy｜registry.invariants.register',
    '@nexus/plugin-workspace-changes｜registry.events.on(agent/turn-stopping)',
    '@nexus/plugin-workspace-changes｜registry.events.on(tools/execute)',
    '@nexus/plugin-workspace-changes｜registry.events.on(tools/pre-execute)',
    '@nexus/plugin-workspace-changes｜registry.invariants.register',
  ],
};

const TAKES_NOTHING = [
  '#settings/live-model',
  '#settings/scripted-model',
  '@nexus/core/model-usage',
  '@nexus/core/observation-policy',
];

const known = Object.values(KNOWN).flat().sort();
const ROOT = repositoryRoot();
const KERNEL_HOST = resolve(
  ROOT,
  'harness/native/sandbox-spawner/host/src/composition/kernel_host.rs',
);

describe('組合模式缺口的靜態清冊（#3474）', () => {
  let targets: Target[];
  let uses: Map<string, Map<string, string[]>>;
  let supply: Supply;

  beforeAll(async () => {
    targets = await unmigratedTargets();
    uses = await usesOf(targets);
    supply = await currentSupply();
  }, 120_000);

  it('缺口與已知名單一字不差：名單外多一項紅，名單上的項目組合模式已經有了也紅', () => {
    expect(gapsOf(uses, supply)).toEqual(known);
  });

  it('名單的鍵都是卡號，沒有重複的項目', () => {
    for (const card of Object.keys(KNOWN)) expect(card).toMatch(/^#[0-9]+$/u);
    expect(new Set(known).size).toBe(known.length);
  });

  it('清點得到東西：什麼都沒取的目標正好是列出來的那幾個', () => {
    const empty = [...uses].filter(([, list]) => list.size === 0).map(([id]) => id);
    expect(empty.sort()).toEqual(TAKES_NOTHING);
  });

  it('清單列的目標仍是出貨清單上的列', () => {
    const listing = readFileSync(resolve(ROOT, 'harness/apps/harness/cordis.yml'), 'utf8');
    for (const name of Object.keys(ROW_TARGETS)) expect(listing).toContain(`name: '${name}'`);
  });

  it('突變：Rust 的 HOST_SERVICES 少一個名字，缺口多出來', async () => {
    const source = readFileSync(KERNEL_HOST, 'utf8');
    const mutated = source.replace('("fs", provider::<FsHost>),', '');
    expect(rustHostServices(mutated)).not.toContain('fs');
    const added = gapsOf(uses, await currentSupply(mutated)).filter((one) => !known.includes(one));
    expect(added).toContain('@nexus/plugin-submit-record｜服務 fs');
  });

  it('突變：一顆插件多取一項不存在的服務，缺口多出來', async () => {
    const target = targets.find((one) => one.id === '@nexus/plugin-token-meter')!;
    const entry = target.entries[0]!;
    const source = readFileSync(entry, 'utf8');
    const mutated = source.replace(
      'service(ctx, projectionsToken).register(tokenMeterUnit);',
      "service(ctx, projectionsToken).register(tokenMeterUnit);\n  service(ctx, defineToken<{ ping(): void }>('nope', '1.0.0')).ping();",
    );
    expect(mutated).not.toBe(source);
    const changed = await usesOf([target], {
      [entry]: `import { defineToken } from '@nexus/sdk';\n${mutated}`,
    });
    const added = gapsOf(changed, supply).filter((one) => !known.includes(one));
    expect(added).toEqual([
      '@nexus/plugin-token-meter｜nope.ping',
      '@nexus/plugin-token-meter｜服務 nope',
    ]);
  }, 120_000);

  it('缺口卡補上能力而名單沒縮：紅', () => {
    const closed: Supply = {
      ...supply,
      services: new Set([...supply.services, 'projections']),
      handles: new Map([...supply.handles, ['projections', 'raw' as const]]),
    };
    expect(gapsOf(uses, closed)).not.toEqual(known);
    expect(known.filter((one) => !gapsOf(uses, closed).includes(one))).toContain(
      '@nexus/plugin-token-meter｜projections.register',
    );
  });
});
