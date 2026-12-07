import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const KNOWN: Readonly<Record<string, readonly string[]>> = {};

const PROBE_ENTRY = fileURLToPath(new URL('./composition-inventory.fixture.ts', import.meta.url));
const PROBE: Target = { id: '假插件', entries: [PROBE_ENTRY], files: [PROBE_ENTRY] };

const TAKES_NOTHING = ['#settings/live-model', '#settings/scripted-model'];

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
    const mutated = source.replace('("tools", provider::<ToolsHost>),', '');
    expect(rustHostServices(mutated)).not.toContain('tools');
    const taken = [...uses.values()].flatMap((list) => [...list.keys()]);
    expect(taken.filter((key) => key.startsWith('服務 '))).toEqual([]);
    const sample = new Map([['假目標', new Map([['服務 tools', ['manifest']]])]]);
    expect(gapsOf(sample, supply)).toEqual([]);
    expect(gapsOf(sample, await currentSupply(mutated))).toEqual(['假目標｜服務 tools']);
  });

  it('突變：一顆插件多取一項不存在的服務，缺口多出來', async () => {
    const source = readFileSync(PROBE_ENTRY, 'utf8');
    const mutated = source.replace(
      'void ctx;',
      "service(ctx, defineToken<{ ping(): void }>('nope', '1.0.0')).ping();",
    );
    expect(mutated).not.toBe(source);
    const baseline = gapsOf(await usesOf([PROBE]), supply);
    const changed = await usesOf([PROBE], {
      [PROBE_ENTRY]: `import { defineToken, service } from '@nexus/sdk';\n${mutated}`,
    });
    const added = gapsOf(changed, supply).filter((one) => !baseline.includes(one));
    expect(added).toEqual(['假插件｜nope.ping', '假插件｜服務 nope']);
  }, 120_000);

  it('突變：葉子收不了提供的服務，提供服務的項目回到缺口', async () => {
    const probe = await usesOf([PROBE]);
    expect(gapsOf(probe, supply)).not.toContain('假插件｜提供 inventoryProbe');
    expect(gapsOf(probe, { ...supply, provides: false })).toContain('假插件｜提供 inventoryProbe');
  }, 120_000);
});
