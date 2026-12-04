/**
 * mcp 那一列的閘門經真的核准步驟判出來的決定與理由，走一台真的 stdio server。只走 `registry.approvals.listeners()` 與
 * `runApprovalGate`，不碰閘門怎麼登記，所以改登記方式時這份照跑。
 */

import { fileURLToPath } from 'node:url';

import { runApprovalGate } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import type { McpPluginOptions } from './index.js';
import { loadPlugins, mcpEntry } from './load-with-adapter.js';
import { publicToolName } from './names.js';

const FIXTURE_SERVER = fileURLToPath(new URL('./fixture-server.ts', import.meta.url));

const row = (approval?: McpPluginOptions['approval']) =>
  mcpEntry({
    serverName: 'fixture',
    connection: {
      transport: 'stdio',
      command: process.execPath,
      args: ['--import', 'tsx', FIXTURE_SERVER],
    },
    ...(approval !== undefined && { approval }),
  });

const NAMES = [
  publicToolName('fixture', 'fetch_release_note'),
  publicToolName('fixture', 'legacy.ping'),
  publicToolName('fixture', 'snapshot'),
  publicToolName('fixture', 'not_listed'),
  publicToolName('other', 'snapshot'),
  'submit_record',
];

const ask = (raw: string) => ({
  kind: 'ask',
  reason: `MCP server fixture 的工具 ${raw} 要先讓人看過（設定 approval）`,
});
const ALLOW = { kind: 'allow' };

async function decisions(approval?: McpPluginOptions['approval']) {
  const { registry, dispose } = await loadPlugins([row(approval)]);
  try {
    const out: unknown[] = [];
    for (const name of NAMES) {
      out.push(
        await runApprovalGate(registry.approvals.listeners(), { name, args: {}, callId: 'c' }),
      );
    }
    return out;
  } finally {
    await dispose();
  }
}

describe('mcp 閘門的決定與理由', () => {
  it('沒寫 approval：這一台的每支都問，別人的放行', async () => {
    expect(await decisions()).toEqual([
      ask('fetch_release_note'),
      ask('legacy.ping'),
      ask('snapshot'),
      ALLOW,
      ALLOW,
      ALLOW,
    ]);
  });

  it('exempt 用 raw name 比對', async () => {
    expect(await decisions({ exempt: ['legacy.ping', 'snapshot'] })).toEqual([
      ask('fetch_release_note'),
      ALLOW,
      ALLOW,
      ALLOW,
      ALLOW,
      ALLOW,
    ]);
  });

  it('default: allow：全部放行', async () => {
    expect(await decisions({ default: 'allow' })).toEqual(NAMES.map(() => ALLOW));
  });
});
