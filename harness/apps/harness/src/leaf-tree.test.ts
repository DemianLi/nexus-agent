import { MODEL_CATALOG_SERVICE, MODEL_PROVIDER_SERVICE } from '@nexus/model';
import { manifest as echoManifest } from '@nexus/plugin-echo';
import * as livePlugin from '@nexus/plugin-model-live';
import * as scriptPlugin from '@nexus/plugin-model-script';
import { HOOKS, defineHooks } from '@nexus/sdk';
import type { HookName } from '@nexus/sdk';
import type { ToolGateRuleSet } from '@nexus/tools';
import { describe, expect, it } from 'vitest';

import type { KernelRow } from './kernel-tree.js';
import { createShoutTool, V2_FIXTURE_TOOL } from './kernel-v2.fixture.js';
import { LeafTree } from './leaf-tree.js';
import { PluginTreeError, treeId } from './plugin-host.js';
import type { RowVerdict, TreeRowInput } from './plugin-host.js';

const row = (id: string, extra: Partial<TreeRowInput> = {}): TreeRowInput => ({
  id,
  module: id,
  disabled: false,
  config: {},
  provides: [],
  ...extra,
});

const v2Row = (id: string): TreeRowInput =>
  row(id, { contract: 'v2', manifest: { id, provides: [], consumes: [] } as never });

const sync = (tree: LeafTree, rows: readonly TreeRowInput[], durable = false) =>
  tree.sync({ shipped: '', patches: [], rows, durable });

function active(verdict: RowVerdict): Extract<RowVerdict, { kind: 'active' }> {
  if (verdict.kind !== 'active') throw new Error(`不是 active：${JSON.stringify(verdict)}`);
  return verdict;
}

describe('葉子的登記隨列撤（#3622）', () => {
  const NOOP = async () => undefined;
  const cases: readonly [
    string,
    (tree: LeafTree) => (by: 'row') => void,
    (tree: LeafTree) => number,
  ][] = [
    [
      'tools',
      (tree) => tree.adoptKernelTool('a', createShoutTool('！')),
      (tree) => tree.kernelTools('a').filter((name) => name === V2_FIXTURE_TOOL).length,
    ],
    [
      'agentLoop',
      (tree) => tree.adoptKernelPreStep('a', 'step', NOOP as never),
      (tree) => tree.kernelPreSteps('a').length,
    ],
    [
      'commands',
      (tree) =>
        tree.adoptKernelCommand('a', {
          name: 'ping',
          description: '回 pong',
          handler: async () => ({ ok: true }) as never,
        }),
      (tree) => tree.kernelRegistrations('a').commands.length,
    ],
    [
      'projections',
      (tree) =>
        tree.adoptKernelProjection('a', {
          key: 'count',
          stateVersion: 1,
          init: () => 0,
          apply: (state: unknown) => state,
          view: (state: unknown) => state,
        } as never),
      (tree) => tree.kernelRegistrations('a').projections.length,
    ],
    [
      'skillSources',
      (tree) => tree.adoptKernelSkillSource('a', '/skills/'),
      (tree) => tree.kernelRegistrations('a').skillSources.length,
    ],
    [
      'memory',
      (tree) => tree.adoptKernelMemorySource('a', '/MEMORY.md'),
      (tree) => tree.kernelMemorySources('a').length,
    ],
    [
      'tools.gate',
      (tree) => tree.adoptKernelGate('a', { listener: NOOP } as never),
      (tree) => tree.kernelGates('a'),
    ],
    [
      'tools.onResult',
      (tree) => tree.adoptKernelResult('a', NOOP as never),
      (tree) => tree.kernelResultListeners('a'),
    ],
    [
      'tools.threadSource',
      (tree) => tree.adoptKernelThreadSource('a', NOOP as never),
      (tree) => tree.kernelThreadSources('a'),
    ],
    [
      '提供的服務',
      (tree) => tree.adoptKernelService('a', 'thing', '1.0.0', {}),
      (tree) => tree.kernelServices('a').length,
    ],
    [
      '事件訂閱',
      (tree) => tree.adoptKernelListener('a', 'tools/result' as never, NOOP as never),
      (tree) => tree.kernelSubscriptions('a').length,
    ],
  ];

  it.each(cases)('%s：收回之後那一列名下沒有登記', (_name, adopt, count) => {
    const tree = new LeafTree();
    const release = adopt(tree);
    expect(count(tree)).toBe(1);
    release('row');
    expect(count(tree)).toBe(0);
  });

  it.each([
    ['給資料的', false],
    ['給函式的', true],
  ])('thread.gateRules %s：登記時查授權，讀出來的都改成只能更嚴', async (_label, live) => {
    const set: ToolGateRuleSet = { rules: [], tightenOnly: false };
    const rules = live ? () => set : set;
    for (const granted of [true, false]) {
      const tree = new LeafTree({
        bridgeLater: true,
        toolGateGrants: new Set(granted ? ['a'] : []),
      });
      await sync(tree, [v2Row('a')]);
      tree.adoptKernelThreadSource('a', (thread) => void thread.gateRules!(rules));
      const seen: unknown[] = [];
      const gateRules = (given: ToolGateRuleSet | (() => ToolGateRuleSet)) => {
        seen.push(typeof given === 'function' ? given() : given);
        return () => undefined;
      };
      const [folded] = active((await sync(tree, [v2Row('a')])).verdict('a')).threadSources;
      const open = async () => folded!.threadSource({ gateRules } as never);
      if (granted) await open();
      else await expect(open()).rejects.toThrow('沒有授權拿工具閘門');
      expect(seen).toEqual(granted ? [{ rules: [], tightenOnly: true }] : []);
    }
  });

  it('sessionLookup 的參與者：收回之後快照裡沒有', async () => {
    const tree = new LeafTree({ bridgeLater: true });
    const release = tree.adoptKernelParticipant('a', () => undefined);
    const participants = async () =>
      active((await sync(tree, [v2Row('a')])).verdict('a')).participants.length;
    expect(await participants()).toBe(1);
    release();
    expect(await participants()).toBe(0);
  });
});

describe('葉子掛不上的列', () => {
  const dropped = async (rows: readonly TreeRowInput[], id: string) => {
    const verdict = (await sync(new LeafTree(), rows)).verdict(id);
    if (verdict.kind !== 'dropped') throw new Error(`不是 dropped：${verdict.kind}`);
    expect(verdict.stage).toBe('apply');
    return verdict.message;
  };

  it('不是 v2、也不由宿主掛的函式插件：指名那一列', async () => {
    expect(await dropped([row('old', { leafModule: { apply: () => {} } })], 'old')).toMatch(
      /old 不是 v2 的插件/,
    );
  });

  it('沒有模組命名空間的列也一樣掉', async () => {
    expect(await dropped([row('bare')], 'bare')).toMatch(/bare 不是 v2 的插件/);
  });

  it('停用的舊契約列是 off，不算掉', async () => {
    const snapshot = await sync(new LeafTree(), [row('old', { disabled: true })]);
    expect(snapshot.verdict('old')).toEqual({ kind: 'off' });
  });

  it('設定或 patch 帶 __jsExpr：整份拒絕', async () => {
    const config = { value: { __jsExpr: '1' } };
    await expect(sync(new LeafTree(), [row('x', { config })])).rejects.toThrow(PluginTreeError);
    await expect(
      new LeafTree().sync({ shipped: '', patches: [{ config }], rows: [] }),
    ).rejects.toThrow(PluginTreeError);
  });
});

describe('葉子的宿主服務', () => {
  it('sessionDurability 只在清單掛著落盤時拿得到；沒有的名字拋', async () => {
    const tree = new LeafTree();
    const read = () => tree.hostService('sessionDurability');
    expect(read).toThrow(/樹上沒有宿主服務 sessionDurability/);
    await sync(tree, [], true);
    expect(read()).toHaveProperty('checkpoint');
    await sync(tree, [], false);
    expect(read).toThrow(/樹上沒有宿主服務/);
    expect(() => tree.hostService(treeId('nope'))).toThrow(/樹上沒有宿主服務/);
  });

  it('只列讀得到的方法：拿不到逐列登記的那幾個', () => {
    const tree = new LeafTree();
    expect(Object.keys(tree.hostService('commands') as object)).toEqual(['find', 'list']);
    expect(Object.keys(tree.hostService('skillSources') as object)).toEqual(['sources']);
    expect(Object.keys(tree.hostService('projections') as object)).toEqual(['list']);
    expect(Object.keys(tree.hostService('sessionLookup') as object)).toEqual(['forCall']);
    expect(tree.hostService('agentLoop')).toEqual({});
  });
});

describe('送不進內核的 v2 列', () => {
  it('提供 sessionDurability：掛著落盤時跟宿主撞名，沒掛時照送', async () => {
    const provides = [{ token: 'sessionDurability', version: '1.0.0' }];
    const rows = [row('p', { contract: 'v2', manifest: { ...echoManifest, provides } })];
    const kindOf = async (durable: boolean) =>
      (await sync(new LeafTree({ bridgeLater: true }), rows, durable)).verdict('p').kind;
    expect(await kindOf(true)).toBe('dropped');
    expect(await kindOf(false)).toBe('active');
  });

  it('沒帶 manifest、列 id 以 host: 開頭：掉在 apply，指名原因', async () => {
    const snapshot = await sync(new LeafTree({ bridgeLater: true }), [
      row('bare', { contract: 'v2' }),
      row('host:tools', { contract: 'v2', manifest: echoManifest }),
    ]);
    expect(snapshot.verdict('bare')).toMatchObject({ kind: 'dropped', stage: 'apply' });
    expect(JSON.stringify(snapshot.verdict('bare'))).toContain('沒有帶 manifest');
    expect(snapshot.verdict('host:tools')).toMatchObject({ kind: 'dropped', stage: 'apply' });
    expect(JSON.stringify(snapshot.verdict('host:tools'))).toContain('不能以 host: 開頭');
  });
});

const allActive = (rows: readonly KernelRow[]) =>
  new Map(rows.map((row) => [row.manifest.name, { kind: 'active' as const }]));

describe('同一個插件掛兩列（#3891）', () => {
  it('列 id 不等於插件 id 也送進內核，內核裡的名字是各自的列 id', async () => {
    const commits: (readonly KernelRow[])[] = [];
    const tree = new LeafTree();
    tree.bindKernelSink({
      commit(rows) {
        commits.push(rows);
        return Promise.resolve(allActive(rows));
      },
    });
    const snapshot = await sync(tree, [
      row(echoManifest.id, { contract: 'v2', manifest: echoManifest }),
      row('echo-2', { contract: 'v2', manifest: echoManifest }),
    ]);
    expect(commits.at(-1)?.map((committed) => committed.manifest.name)).toEqual([
      echoManifest.id,
      'echo-2',
    ]);
    expect(JSON.stringify(snapshot.verdict('echo-2'))).not.toContain('要等於插件 id');
  });

  it('兩列提供同一個服務：後面那一列掉在 apply、不送內核，前面那一列照送', async () => {
    const commits: (readonly KernelRow[])[] = [];
    const tree = new LeafTree();
    tree.bindKernelSink({
      commit(rows) {
        commits.push(rows);
        return Promise.resolve(allActive(rows));
      },
    });
    const provider = {
      ...echoManifest,
      provides: [{ token: 'greeter', version: '1.0.0' }],
    } as never;
    const snapshot = await sync(tree, [
      row('greeter', { contract: 'v2', manifest: provider }),
      row('greeter-2', { contract: 'v2', manifest: provider }),
    ]);
    expect(commits.at(-1)?.map((committed) => committed.manifest.name)).toEqual(['greeter']);
    expect(snapshot.verdict('greeter-2')).toMatchObject({ kind: 'dropped', stage: 'apply' });
    expect(JSON.stringify(snapshot.verdict('greeter-2'))).toContain(
      '服務 greeter 已經由 greeter 提供',
    );
  });

  it('不同插件提供同一個服務：兩列都送內核，由內核判', async () => {
    const commits: (readonly KernelRow[])[] = [];
    const tree = new LeafTree();
    tree.bindKernelSink({
      commit(rows) {
        commits.push(rows);
        return Promise.resolve(allActive(rows));
      },
    });
    const provides = [{ token: 'greeter', version: '1.0.0' }];
    await sync(tree, [
      row('greeter', { contract: 'v2', manifest: { ...echoManifest, provides } as never }),
      row('rival', {
        contract: 'v2',
        manifest: { ...echoManifest, id: 'rival', provides } as never,
      }),
    ]);
    expect(commits.at(-1)?.map((committed) => committed.manifest.name)).toEqual([
      'greeter',
      'rival',
    ]);
  });
});

/**
 * 組合模式下的模型供應端列（`leaf-tree.ts` 的 `#modelRowVerdict`）：不送內核，在行程內就地 `apply`；
 * 宿主照列讀它們的服務（`plugin-host.ts` 的 `assignModelServices`）。
 */
describe('組合模式的模型列', () => {
  const TURNS = { turns: [{ content: '好。' }] };
  const modelRow = (id: string, extra: Partial<TreeRowInput> = {}): TreeRowInput =>
    row(id, {
      contract: 'v2',
      manifest: scriptPlugin.manifest as never,
      leafModule: scriptPlugin,
      provides: [MODEL_PROVIDER_SERVICE.name],
      config: TURNS,
      ...extra,
    });
  const droppedMessage = (verdict: RowVerdict): string => {
    if (verdict.kind !== 'dropped') throw new Error(`不是 dropped：${verdict.kind}`);
    return verdict.message;
  };

  it('就地 apply：active，宿主讀到那一列的 model.provider', async () => {
    const verdict = active(
      (await sync(new LeafTree(), [modelRow('cli-script')])).verdict('cli-script'),
    );
    expect(verdict.modelServices?.provider).toHaveProperty('create');
  });

  it('不送內核：等內核的列不含模型列', async () => {
    const snapshot = await sync(new LeafTree({ bridgeLater: true }), [modelRow('cli-script')]);
    expect(active(snapshot.verdict('cli-script')).modelServices?.provider).toBeDefined();
  });

  it('送進內核的那一份沒有模型列：內核看到兩列同名的 model.provider 會拒，整份提交一起退回', async () => {
    const commits: (readonly KernelRow[])[] = [];
    const tree = new LeafTree();
    tree.bindKernelSink({
      commit(rows) {
        commits.push(rows);
        return Promise.resolve(allActive(rows));
      },
    });
    const live = row('live-model', {
      contract: 'v2',
      manifest: livePlugin.manifest as never,
      leafModule: livePlugin,
      provides: [MODEL_PROVIDER_SERVICE.name, MODEL_CATALOG_SERVICE.name],
    });
    const snapshot = await sync(tree, [live, modelRow('cli-script')]);
    expect(commits.flat().map((row) => row.manifest.name)).toEqual([]);
    expect(active(snapshot.verdict('live-model')).modelServices?.provider).toBeDefined();
    expect(active(snapshot.verdict('cli-script')).modelServices?.provider).toBeDefined();
  });

  it('列 id 不等於 manifest id（另插一列腳本）：掉在 apply，指名插件 id；cli-script 照常', async () => {
    const snapshot = await sync(new LeafTree(), [modelRow('cli-script'), modelRow('test-script')]);
    expect(active(snapshot.verdict('cli-script')).modelServices?.provider).toBeDefined();
    expect(snapshot.verdict('test-script')).toMatchObject({ kind: 'dropped', stage: 'apply' });
    expect(droppedMessage(snapshot.verdict('test-script'))).toMatch(
      /v2 的列 id 要等於插件 id（cli-script），這一列的 id 是 test-script/,
    );
  });

  it('停用的模型列是 off', async () => {
    const snapshot = await sync(new LeafTree(), [modelRow('cli-script', { disabled: true })]);
    expect(snapshot.verdict('cli-script')).toEqual({ kind: 'off' });
  });

  it('沒帶 manifest 或 apply：掉在 apply，指名那一列', async () => {
    const snapshot = await sync(new LeafTree(), [
      modelRow('no-manifest', { manifest: undefined }),
      modelRow('no-apply', { leafModule: { manifest: scriptPlugin.manifest } }),
    ]);
    expect(droppedMessage(snapshot.verdict('no-manifest'))).toMatch(
      /no-manifest 是模型供應端卻沒有帶 manifest 或 apply/,
    );
    expect(droppedMessage(snapshot.verdict('no-apply'))).toMatch(
      /no-apply 是模型供應端卻沒有帶 manifest 或 apply/,
    );
  });

  it('設定驗不過：掉在 apply，訊息是驗證的錯', async () => {
    const snapshot = await sync(new LeafTree(), [
      modelRow('cli-script', { config: { turns: [] } }),
    ]);
    expect(droppedMessage(snapshot.verdict('cli-script'))).toMatch(/turns/);
  });

  it('manifest 宣告提供、apply 卻沒回傳：掉在 apply，指名那個服務', async () => {
    const leafModule = { ...scriptPlugin, apply: () => ({}) };
    const snapshot = await sync(new LeafTree(), [modelRow('cli-script', { leafModule })]);
    expect(droppedMessage(snapshot.verdict('cli-script'))).toMatch(
      /cli-script 的 manifest 宣告提供 model\.provider，apply 卻沒有回傳它/,
    );
  });

  it('列宣告提供 model.provider、樹上卻取不到：判 dropped，不讓選它的組裝拿不到模型（assignModelServices）', async () => {
    const manifest = { ...scriptPlugin.manifest, provides: [] };
    const snapshot = await sync(new LeafTree(), [
      modelRow('cli-script', { manifest: manifest as never }),
    ]);
    expect(droppedMessage(snapshot.verdict('cli-script'))).toMatch(
      /宣告提供 model\.provider，樹上卻取不到它的服務（讀不到，或讀到的不是契約服務）/,
    );
  });

  it('服務版本不在宿主要的範圍裡：判在 requires（assignModelServices）', async () => {
    const manifest = {
      ...scriptPlugin.manifest,
      provides: scriptPlugin.manifest.provides.map((provide) => ({ ...provide, version: '2.0.0' })),
    };
    const verdict = (
      await sync(new LeafTree(), [modelRow('cli-script', { manifest: manifest as never })])
    ).verdict('cli-script');
    expect(verdict).toMatchObject({ kind: 'dropped', stage: 'requires' });
    expect(droppedMessage(verdict)).toMatch(/宿主要的服務 model\.provider 是 \^1\.0\.0/);
  });
});

describe('限制類的列裝不上標成不能少（#4401）', () => {
  const RESTRICTING = [
    'tools:gate',
    'thread:gate',
    'tools:gateRules',
    'thread:admit',
    'thread:tools/execute',
    'tools/pre-execute',
    'tools/execute',
  ] as const;
  const fatalOf = async (hooks: readonly HookName[]) => {
    const tree = new LeafTree();
    tree.bindKernelSink({
      commit: () =>
        Promise.resolve(
          new Map([['echo', { kind: 'dropped', stage: 'apply', message: '裝不上' }] as const]),
        ),
    });
    const manifest = { ...echoManifest, hooks: defineHooks(...hooks) } as never;
    const snapshot = await sync(tree, [row('echo', { contract: 'v2', manifest })]);
    const verdict = snapshot.verdict('echo');
    if (verdict.kind !== 'dropped') throw new Error(verdict.kind);
    return verdict.fatal === true;
  };

  it.each(RESTRICTING)('宣告 %s 的列：掉了就不開對話', async (hook) => {
    expect(await fatalOf([hook])).toBe(true);
  });

  it('其他接法、什麼都沒宣告：掉了對話照開', async () => {
    const others = (Object.keys(HOOKS) as HookName[]).filter(
      (hook) => !(RESTRICTING as readonly string[]).includes(hook),
    );
    expect(await fatalOf(others)).toBe(false);
    expect(await fatalOf([])).toBe(false);
  });

  it.each([
    [['thread:admit'], true],
    [[], false],
  ] as const)('宿主服務版本不合才掉（宣告 %j）：標不標跟內核那一步一樣', async (hooks, fatal) => {
    const tree = new LeafTree();
    tree.bindKernelSink({
      commit: () => Promise.resolve(new Map([['echo', { kind: 'active' }] as const])),
    });
    tree.adoptKernelService('echo', 'messageFeedback', '99.0.0', {});
    const manifest = { ...echoManifest, hooks: defineHooks(...hooks) } as never;
    const verdict = (await sync(tree, [row('echo', { contract: 'v2', manifest })])).verdict('echo');
    if (verdict.kind !== 'dropped') throw new Error(verdict.kind);
    expect(verdict.stage).toBe('requires');
    expect(verdict.fatal === true).toBe(fatal);
  });
});
