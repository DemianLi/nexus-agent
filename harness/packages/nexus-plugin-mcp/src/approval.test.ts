/**
 * MCP 那一列的核准宣告在插件這一層的驗收：設定的形狀、閘門對哪些
 * 工具回 `ask`、閘門跟工具同進同退。
 *
 * 「核准前 server 收不到 `tools/call`」量在 harness 那一側（`harness/apps/harness/src/mcp-approval-wire.test.ts`）：那裡才有核准中介層、
 * 政策與管道。這裡只量閘門自己的決定，走一台**真的 stdio 子行程**，名字對照才是 `tools/list` 真的公告出來的那一份。
 */

import { fileURLToPath } from 'node:url';
import { loadPlugins, mcpEntry } from './load-with-adapter.js';
import { gateRulesListener } from '@nexus/core';
import type { PreToolDecision, PreToolListener } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import {
  approvalReason,
  mcpApprovalRules,
  mcpApprovalSchema,
  mcpLateApprovalRules,
  unknownExempt,
  unlisted,
} from './approval.js';
import type { McpApproval, McpApprovalClaim } from './approval.js';
import { mcpConfigSchema } from './index.js';
import type { McpPluginOptions } from './index.js';
import { publicToolName } from './names.js';

const FIXTURE_SERVER = fileURLToPath(new URL('./fixture-server.ts', import.meta.url));
const MODERN_SERVER = fileURLToPath(new URL('./modern-stdio-server.ts', import.meta.url));

/** 鏈底：真的走到 waterfall 尾巴時的那一格。用一個認得出來的值，才分得出「委派了」與「自己回 allow」。 */
const BOTTOM: PreToolDecision = { kind: 'deny', reason: '鏈底' };

async function decide(gate: PreToolListener, name: string): Promise<PreToolDecision> {
  return gate({ name, args: {}, callId: 'c' }, () => Promise.resolve(BOTTOM));
}

function fixtureRow(approval?: McpPluginOptions['approval'], env?: Record<string, string>) {
  return mcpEntry({
    serverName: 'fixture',
    connection: {
      transport: 'stdio',
      command: process.execPath,
      args: ['--import', 'tsx', FIXTURE_SERVER],
      ...(env !== undefined && { env }),
    },
    ...(approval !== undefined && { approval }),
  });
}

function onlyGate(listeners: readonly { value: PreToolListener }[]): PreToolListener {
  expect(listeners).toHaveLength(1);
  return listeners[0]!.value;
}

describe('設定', () => {
  it('沒寫 approval 等同 default: ask（Q2 (a)）', () => {
    const parsed = mcpConfigSchema.parse({
      serverName: 'x',
      connection: { transport: 'stdio', command: 'x' },
    });
    expect(parsed.approval).toEqual({ default: 'ask' });
  });

  it('default: allow 又寫了 exempt：載入失敗，訊息指名那一列與 exempt（J）', async () => {
    const bad = [
      mcpEntry({
        serverName: 'x',
        connection: { transport: 'stdio', command: 'x' },
        approval: { default: 'allow', exempt: ['get_order'] },
      }),
    ];
    await expect(loadPlugins(bad)).rejects.toThrow('mcp#0 (mcp)');
    await expect(loadPlugins(bad)).rejects.toThrow(/approval\.exempt/);
  });

  it('exempt 寫成空陣列也算寫了：default: allow 配 exempt: [] 一樣拒絕', () => {
    expect(mcpApprovalSchema.safeParse({ default: 'allow', exempt: [] }).success).toBe(false);
    expect(mcpApprovalSchema.safeParse({ default: 'ask', exempt: [] }).success).toBe(true);
  });

  it('不認得的欄位、不認得的 default 都拒絕', () => {
    expect(mcpApprovalSchema.safeParse({ default: 'ask', require: ['x'] }).success).toBe(false);
    expect(mcpApprovalSchema.safeParse({ default: 'never' }).success).toBe(false);
    expect(mcpApprovalSchema.safeParse({ exempt: [''] }).success).toBe(false);
  });
});

describe('repeatable', () => {
  const row = (fields: Record<string, unknown>) => ({
    serverName: 'x',
    connection: { transport: 'stdio', command: 'x' },
    ...fields,
  });

  it('沒寫就沒有這一格；approval 寫 allow 或 ask 都能標，approval 照原來的', () => {
    expect(mcpConfigSchema.parse(row({}))).not.toHaveProperty('repeatable');
    for (const approval of [{ default: 'allow' }, { default: 'ask' }]) {
      expect(mcpConfigSchema.parse(row({ approval, repeatable: ['get'] }))).toMatchObject({
        approval,
        repeatable: ['get'],
      });
    }
  });

  it('不是非空字串的陣列：那一列載入失敗，訊息指名 repeatable', async () => {
    for (const repeatable of ['get', [1], [''], null, { get: true }]) {
      expect(mcpConfigSchema.safeParse(row({ repeatable })).success).toBe(false);
    }
    const bad = mcpEntry({
      serverName: 'x',
      connection: { transport: 'stdio', command: 'x' },
      repeatable: [''],
    });
    await expect(loadPlugins([bad])).rejects.toThrow(/mcp#0 \(mcp\)[^]*repeatable/u);
  });
});

describe('閘門的決定', () => {
  const rawNameOf = new Map([
    [publicToolName('crm', 'update_order'), 'update_order'],
    [publicToolName('crm', 'get_order'), 'get_order'],
    [publicToolName('crm', 'orders.search'), 'orders.search'],
  ]);
  const gate = listenerOf(mcpApprovalSchema.parse({ exempt: ['get_order', 'orders.search'] }))!;

  function listenerOf(approval: McpApproval): PreToolListener | undefined {
    const rules = mcpApprovalRules('crm', approval, rawNameOf);
    return rules === undefined ? undefined : gateRulesListener(rules, () => undefined);
  }

  it('要問的工具回 ask，理由帶 server 名與 raw name', async () => {
    expect(await decide(gate, 'mcp__crm__update_order')).toEqual({
      kind: 'ask',
      reason: 'MCP server crm 的工具 update_order 要先讓人看過（設定 approval）',
    });
  });

  it('exempt 用 raw name 比對：被補了指紋的那一支照樣免問，委派給下一位', async () => {
    const fingerprinted = publicToolName('crm', 'orders.search');
    expect(fingerprinted).not.toBe('mcp__crm__orders.search');
    expect(await decide(gate, fingerprinted)).toBe(BOTTOM);
    expect(await decide(gate, 'mcp__crm__get_order')).toBe(BOTTOM);
  });

  it('不是這一列的工具一律委派，不回 allow', async () => {
    expect(await decide(gate, 'submit_record')).toBe(BOTTOM);
    expect(await decide(gate, 'mcp__other__update_order')).toBe(BOTTOM);
  });

  it('default: allow 不建閘門；default: ask 沒有 exempt 時整台都問', async () => {
    expect(listenerOf(mcpApprovalSchema.parse({ default: 'allow' }))).toBe(undefined);
    const all = listenerOf(mcpApprovalSchema.parse({}))!;
    for (const name of rawNameOf.keys()) expect((await decide(all, name)).kind).toBe('ask');
  });

  it('unknownExempt 只挑出沒列出的名字', () => {
    expect(
      unknownExempt(mcpApprovalSchema.parse({ exempt: ['get_order', 'get_ordr'] }), [
        'get_order',
        'update_order',
      ]),
    ).toEqual(['get_ordr']);
  });

  it('unlisted 精確比對：大小寫不同、只有開頭相同、萬用字元都算沒列出', () => {
    const wrong = ['get', 'get_order_2', 'GET_ORDER', '*', 'get_*', ' get_order'];
    expect(unlisted([...wrong, 'get_order'], ['get_order'])).toEqual(wrong);
    expect(unlisted(undefined, ['get_order'])).toEqual([]);
  });
});

describe('接上一台真的 MCP server', () => {
  it('沒寫 approval：登記一位閘門，每支工具都問，包括被補了指紋的 legacy.ping（L）', async () => {
    const { registry, dispose } = await loadPlugins([fixtureRow()]);
    try {
      const gate = onlyGate(registry.approvals.listeners());
      expect(await decide(gate, 'mcp__fixture__fetch_release_note')).toMatchObject({
        kind: 'ask',
      });
      expect(await decide(gate, publicToolName('fixture', 'legacy.ping'))).toEqual({
        kind: 'ask',
        reason: 'MCP server fixture 的工具 legacy.ping 要先讓人看過（設定 approval）',
      });
      expect(registry.logger.warnings()).toEqual([]);
    } finally {
      await dispose();
    }
  });

  it('exempt 寫 raw name：那幾支委派，其餘照問（E）', async () => {
    const { registry, dispose } = await loadPlugins([
      fixtureRow({ exempt: ['fetch_release_note', 'legacy.ping'] }),
    ]);
    try {
      const gate = onlyGate(registry.approvals.listeners());
      expect(await decide(gate, 'mcp__fixture__fetch_release_note')).toBe(BOTTOM);
      expect(await decide(gate, publicToolName('fixture', 'legacy.ping'))).toBe(BOTTOM);
      expect((await decide(gate, 'mcp__fixture__snapshot')).kind).toBe('ask');
    } finally {
      await dispose();
    }
  });

  it('default: allow：不登記閘門', async () => {
    const { registry, dispose } = await loadPlugins([fixtureRow({ default: 'allow' })]);
    try {
      expect(registry.approvals.listeners()).toEqual([]);
    } finally {
      await dispose();
    }
  });

  it('exempt 有不存在的名字：警告一則指名它，其餘照常（K）', async () => {
    const { registry, dispose } = await loadPlugins([
      fixtureRow({ exempt: ['fetch_release_note', 'no_such_tool'] }),
    ]);
    try {
      expect(registry.logger.warnings()).toHaveLength(1);
      expect(registry.logger.warnings()[0]).toMatchObject({
        origin: { name: 'mcp' },
        message: expect.stringContaining('no_such_tool'),
      });
      expect(registry.logger.warnings()[0]?.message).not.toContain('fetch_release_note');
      const gate = onlyGate(registry.approvals.listeners());
      expect(await decide(gate, 'mcp__fixture__fetch_release_note')).toBe(BOTTOM);
      expect((await decide(gate, 'mcp__fixture__snapshot')).kind).toBe('ask');
    } finally {
      await dispose();
    }
  });

  it('repeatable：標了照樣要核准；跟 exempt 都有不存在的名字時各警告一則，寫明後果', async () => {
    const { registry, dispose } = await loadPlugins([
      mcpEntry({
        serverName: 'fixture',
        connection: {
          transport: 'stdio',
          command: process.execPath,
          args: ['--import', 'tsx', FIXTURE_SERVER],
        },
        approval: { exempt: ['typo'] },
        repeatable: ['fetch_release_note', 'no_such_tool'],
      }),
    ]);
    try {
      expect(registry.logger.warnings().map(({ message }) => message)).toEqual([
        expect.stringMatching(
          /approval\.exempt 有 tools\/list 沒列出的名字：typo（.*照 default 被問）$/u,
        ),
        expect.stringMatching(
          /repeatable 有 tools\/list 沒列出的名字：no_such_tool（.*沒有作用）$/u,
        ),
      ]);
      const gate = onlyGate(registry.approvals.listeners());
      expect((await decide(gate, 'mcp__fixture__fetch_release_note')).kind).toBe('ask');
    } finally {
      await dispose();
    }
  });

  it('列出工具之後才失敗（指引超過上限）：閘門跟工具一起撤掉', async () => {
    const plugin = mcpEntry({
      serverName: 'fixture',
      connection: {
        transport: 'stdio',
        command: process.execPath,
        args: ['--import', 'tsx', FIXTURE_SERVER],
        env: { FIXTURE_INSTRUCTIONS: '字'.repeat(10) },
      },
      maxInstructionBytes: 40,
    });
    const { registry, dispose } = await loadPlugins([plugin]);
    try {
      expect(registry.logger.warnings()[0]?.message).toContain('maxInstructionBytes (40)');
      expect(registry.approvals.listeners()).toEqual([]);
    } finally {
      await dispose();
    }
  });

  it('tools/list 回零支：沒有工具可擋，不登記閘門', async () => {
    const { registry, dispose } = await loadPlugins([
      mcpEntry({
        serverName: 'empty',
        connection: {
          transport: 'stdio',
          command: process.execPath,
          args: ['--import', 'tsx', MODERN_SERVER],
          env: { FIXTURE_NO_TOOLS: '1' },
        },
      }),
    ]);
    try {
      expect(
        [...registry.tools.effective().keys()].filter((name) => name.startsWith('mcp__')),
      ).toEqual([]);
      // 連上了、沒有出錯：不是走「連不上」那條路才沒有閘門。
      expect(registry.logger.warnings()).toEqual([]);
      expect(registry.approvals.listeners()).toEqual([]);
    } finally {
      await dispose();
    }
  });

  it('連不上：沒有工具，也沒有閘門', async () => {
    const { registry, dispose } = await loadPlugins([
      mcpEntry({
        serverName: 'missing',
        connection: { transport: 'stdio', command: process.execPath, args: ['-e', ''] },
      }),
    ]);
    try {
      expect(registry.approvals.listeners()).toEqual([]);
    } finally {
      await dispose();
    }
  });
});

describe('有還沒連上的台時多登記的那一位', () => {
  /** 一台：`tools` 是登記給它的 raw name，沒給就是還沒連上。 */
  const claim = (
    serverName: string,
    approval: Partial<McpApproval>,
    tools?: readonly string[],
    gated = false,
  ): McpApprovalClaim => ({
    serverName,
    approval: mcpApprovalSchema.parse(approval),
    rawNameOf: tools && new Map(tools.map((raw) => [publicToolName(serverName, raw), raw])),
    gated,
  });
  const gateOf = (...claims: McpApprovalClaim[]): PreToolListener =>
    gateRulesListener(mcpLateApprovalRules(claims), () => undefined);
  const asks = (server: string, raw: string): PreToolDecision => ({
    kind: 'ask',
    reason: approvalReason(server, raw),
  });

  it('沒登記的名字比前綴：exempt 的放行（換過字的也是），其餘都問，理由跟一般的一樣；別台的不管', async () => {
    const gate = gateOf(claim('crm', { exempt: ['orders.search'] }));
    expect(await decide(gate, publicToolName('crm', 'orders.search'))).toBe(BOTTOM);
    expect(await decide(gate, 'mcp__crm__update_order')).toEqual(asks('crm', 'update_order'));
    expect((await decide(gate, publicToolName('crm', 'x'.repeat(80)))).kind).toBe('ask');
    expect(await decide(gate, 'mcp__crm2__x')).toBe(BOTTOM);
    // 前綴不重疊的另一台不影響免問。
    const pair = gateOf(claim('crm', { exempt: ['get'] }), claim('wiki', {}));
    expect(await decide(pair, 'mcp__crm__get')).toBe(BOTTOM);
    expect(await decide(gateOf(claim('crm', { default: 'allow' })), 'mcp__crm__x')).toBe(BOTTOM);
  });

  it('server 名最長時，截短的公開名仍帶完整前綴', async () => {
    const server = 's'.repeat(32);
    const gate = gateOf(claim(server, {}));
    expect((await decide(gate, publicToolName(server, 'y'.repeat(80)))).kind).toBe('ask');
  });

  it('登記了的照登記的那一台，不看前綴：兩個方向、補上的與掛載時就有的都是', async () => {
    const [ask, allow] = [{}, { default: 'allow' }] as const;
    // `a` 還沒連上而要問：`a__b` 的照它自己的。
    const outer = gateOf(claim('a', ask), claim('a__b', { exempt: ['free'] }, ['free', 'set']));
    expect(await decide(outer, 'mcp__a__b__free')).toBe(BOTTOM);
    expect(await decide(outer, 'mcp__a__b__set')).toEqual(asks('a__b', 'set'));
    expect(await decide(gateOf(claim('a', ask), claim('a__b', allow, ['z'])), 'mcp__a__b__z')).toBe(
      BOTTOM,
    );
    // `a__b` 還沒連上而要問：`a` 的 `b__q` 照 `a` 的；沒登記的照樣問。
    const inner = gateOf(claim('a', allow, ['b__q']), claim('a__b', ask));
    expect(await decide(inner, 'mcp__a__b__q')).toBe(BOTTOM);
    expect(await decide(inner, 'mcp__a__b__z')).toEqual(asks('a__b', 'z'));
    // 補上的那一台不因另一台不用問就放行。
    expect(
      await decide(gateOf(claim('a', ask, ['b__q']), claim('a__b', allow)), 'mcp__a__b__q'),
    ).toEqual(asks('a', 'b__q'));
    // 掛載時就有的由它自己那一位決定。
    expect(await decide(gateOf(claim('a', ask, ['x'], true)), 'mcp__a__x')).toBe(BOTTOM);
  });

  it('兩台都還沒連上：理由寫前綴最長的，兩台都免問才放行', async () => {
    const both = (a: object, b: object) => gateOf(claim('a', a), claim('a__b', b));
    expect(await decide(both({}, {}), 'mcp__a__b__z')).toEqual(asks('a__b', 'z'));
    expect(await decide(both({ exempt: ['b__z'] }, {}), 'mcp__a__b__z')).toEqual(asks('a__b', 'z'));
    expect(await decide(both({}, { exempt: ['z'] }), 'mcp__a__b__z')).toEqual(asks('a__b', 'z'));
    expect(await decide(both({ exempt: ['b__z'] }, { exempt: ['z'] }), 'mcp__a__b__z')).toBe(
      BOTTOM,
    );
  });
});
