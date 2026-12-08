import { describe, expect, it } from 'vitest';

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

const v2Row = (id: string): TreeRowInput => row(id, { contract: 'v2', manifest: { id } as never });

const sync = (tree: LeafTree, rows: readonly TreeRowInput[], durable = false) =>
  tree.sync({ shipped: '', patches: [], rows, durable });

function active(verdict: RowVerdict): Extract<RowVerdict, { kind: 'active' }> {
  if (verdict.kind !== 'active') throw new Error(`不是 active：${JSON.stringify(verdict)}`);
  return verdict;
}

describe('葉子的登記隨列撤（#3622）', () => {
  const NOOP = async () => undefined;
  const cases: readonly [string, (tree: LeafTree) => () => void, (tree: LeafTree) => number][] = [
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
    release();
    expect(count(tree)).toBe(0);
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
  it('沒帶 manifest、列 id 不等於插件 id：掉在 apply，指名原因', async () => {
    const snapshot = await sync(new LeafTree({ bridgeLater: true }), [
      row('bare', { contract: 'v2' }),
      row('renamed', { contract: 'v2', manifest: { id: 'other' } as never }),
    ]);
    expect(snapshot.verdict('bare')).toMatchObject({ kind: 'dropped', stage: 'apply' });
    expect(JSON.stringify(snapshot.verdict('bare'))).toContain('沒有帶 manifest');
    expect(JSON.stringify(snapshot.verdict('renamed'))).toContain('要等於插件 id（other）');
  });
});

describe('組合模式下 mcp 列的網址（#3865）', () => {
  const SECRET = 'SECRET-in-url-0123';
  const mcpRow = (
    id: string,
    connection?: Record<string, unknown>,
    config?: unknown,
  ): TreeRowInput =>
    row(id, {
      module: '@nexus/plugin-mcp',
      contract: 'v2',
      manifest: { id, consumes: [], provides: [] } as never,
      config: config === undefined ? { serverName: id, connection } : config,
    });
  const http = (url: string): Record<string, unknown> => ({ transport: 'http', url });

  it.each([
    ['帳密', `https://user:${SECRET}@mcp.example.test/mcp`],
    ['只有帳號', `https://${SECRET}@mcp.example.test/mcp`],
    ['只有密碼', `https://:${SECRET}@mcp.example.test/mcp`],
    ['query', `https://mcp.example.test/mcp?token=${SECRET}`],
    ['fragment', `https://mcp.example.test/mcp#${SECRET}`],
    ['解析不了', `mcp.example.test/mcp?token=${SECRET}`],
  ])('網址帶%s：在葉子就掉在 apply，不送進內核，原因不印原文', async (_label, url) => {
    const tree = new LeafTree({ bridgeLater: true });
    const committed: string[] = [];
    tree.bindKernelSink({
      commit: async (rows) => {
        committed.push(...rows.map((one) => JSON.stringify(one)));
      },
    });
    const snapshot = await sync(tree, [
      mcpRow('mcp', http(url)),
      mcpRow('clean', http('https://mcp.example.test/mcp')),
    ]);
    const verdict = snapshot.verdict('mcp');
    expect(verdict).toMatchObject({ kind: 'dropped', stage: 'apply' });
    const text = JSON.stringify(verdict);
    expect(text).toContain('組合模式不收帶帳密、query 或 fragment 的 MCP 網址');
    expect(text).not.toContain(SECRET);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toContain('"serverName":"clean"');
    expect(committed.join('\n')).not.toContain(SECRET);
  });

  it('乾淨的網址、stdio、設定不全的 mcp 列與別的插件，都不因網址被擋', async () => {
    const tree = new LeafTree({ bridgeLater: true });
    const snapshot = await sync(tree, [
      mcpRow('clean', http('https://mcp.example.test:8443/mcp')),
      mcpRow('local', { transport: 'stdio', command: 'node' }),
      mcpRow('bare'),
      mcpRow('nothing', undefined, null),
      row('other', {
        contract: 'v2',
        manifest: { id: 'other' } as never,
        config: { connection: http(`https://x.test/?token=${SECRET}`) },
      }),
    ]);
    for (const id of ['clean', 'local', 'bare', 'nothing', 'other']) {
      expect(snapshot.verdict(id).kind, id).toBe('active');
    }
  });
});
