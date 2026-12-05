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
import { repositoryRoot } from './repository-root.js';

const KNOWN: Readonly<Record<string, readonly string[]>> = {
  '#3415': ['@nexus/plugin-system-prompt｜ctx.effect'],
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

  it('上樹那一份在 harness 的套件才多掃轉接檔', () => {
    const adapted = targets.filter((target) =>
      target.entries.some((entry) => entry.endsWith('/cordis-system-prompt.ts')),
    );
    expect(adapted.map((target) => target.id)).toEqual(['@nexus/plugin-system-prompt']);
  });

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
    const mutated = source.replace('("tools", provider::<ToolsHost>),', '');
    expect(rustHostServices(mutated)).not.toContain('tools');
    const taken = [...uses.values()].flatMap((list) => [...list.keys()]);
    expect(taken.filter((key) => key.startsWith('服務 '))).toEqual([]);
    const sample = new Map([['假目標', new Map([['服務 tools', ['manifest']]])]]);
    expect(gapsOf(sample, supply)).toEqual([]);
    expect(gapsOf(sample, await currentSupply(mutated))).toEqual(['假目標｜服務 tools']);
  });

  it('突變：一顆插件多取一項不存在的服務，缺口多出來', async () => {
    const target = targets.find((one) => one.id === '@nexus/plugin-system-prompt')!;
    const entry = target.entries[0]!;
    const source = readFileSync(entry, 'utf8');
    const mutated = source.replace(
      'export function apply(ctx: Context, config: SystemPromptConfig): void {',
      "$&\n  service(ctx, defineToken<{ ping(): void }>('nope', '1.0.0')).ping();",
    );
    expect(mutated).not.toBe(source);
    const changed = await usesOf([target], {
      [entry]: `import { defineToken, service } from '@nexus/sdk';\n${mutated}`,
    });
    const added = gapsOf(changed, supply).filter((one) => !known.includes(one));
    expect(added).toEqual([
      '@nexus/plugin-system-prompt｜nope.ping',
      '@nexus/plugin-system-prompt｜服務 nope',
    ]);
  }, 120_000);

  it('缺口卡補上能力而名單沒縮：紅', () => {
    const closed: Supply = {
      ...supply,
      services: new Set([...supply.services, 'ctx']),
      handles: new Map([...supply.handles, ['ctx', 'raw']]),
    };
    expect(gapsOf(uses, closed)).not.toEqual(known);
    expect(known.filter((one) => !gapsOf(uses, closed).includes(one))).toContain(
      '@nexus/plugin-system-prompt｜ctx.effect',
    );
  });

  it('突變：葉子收不了提供的服務，提供服務的項目回到缺口', () => {
    const added = gapsOf(uses, { ...supply, provides: false }).filter(
      (one) => !known.includes(one),
    );
    expect(added).toContain('@nexus/plugin-system-prompt｜提供 systemPrompt');
  });
});
