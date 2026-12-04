/**
 * 宿主兩位閘門（submit-record、embed-profile）經真的核准步驟判出來的決定與理由。只走 `registry.approvals.listeners()` 與
 * `runApprovalGate`，不碰閘門怎麼登記，所以改登記方式時這份照跑。mcp 那一位在插件套件裡（`approval-behavior.test.ts`）。
 */

import { createRegistry, loadPlugins, runApprovalGate } from '@nexus/core';
import type { PluginEntry } from '@nexus/core';
import { MCP_PLUGIN_NAME } from '@nexus/tools';
import { toLangChainTool } from '@nexus/tool-adapter';
import { tool } from '@langchain/core/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { embedApprovalEntry } from './embed/profile.js';
import { createSubmitRecordPlugin } from './submit-record.fixture.js';

const MCP_TOOL = 'mcp__crm__record_order';

function fakeMcpRow(): PluginEntry {
  return {
    plugin: {
      name: MCP_PLUGIN_NAME,
      apply: (registry) => {
        registry.tools.register(
          tool(() => 'ok', { name: MCP_TOOL, description: 'd', schema: z.object({}) }),
        );
      },
    },
  };
}

async function decisions(plugins: PluginEntry[], names: readonly string[]) {
  const { registry, dispose } = await loadPlugins(
    plugins,
    createRegistry({ adaptTool: toLangChainTool }),
  );
  try {
    const out: Record<string, unknown> = {};
    for (const name of names) {
      out[name] = await runApprovalGate(registry.approvals.listeners(), {
        name,
        args: {},
        callId: 'c',
      });
    }
    return out;
  } finally {
    await dispose();
  }
}

const ALLOW = { kind: 'allow' };
const embedAsk = (name: string) => ({
  kind: 'ask',
  reason: `嵌入的對話框裡，工具 ${name} 沒標唯讀，要先讓人看過`,
});
const hostAsk = (name: string) => ({
  kind: 'ask',
  reason: `嵌入的頁面要執行 ${name}，這支不在 serve 設定的免核准名單上，要先讓人看過`,
});
const SUBMIT_ASK = { kind: 'ask', reason: '這一列要寫出去，先讓人看過' };

describe('閘門的決定與理由', () => {
  it('submit-record：只問 submit_record', async () => {
    expect(
      await decisions([createSubmitRecordPlugin()], ['submit_record', 'submit_records', 'ls']),
    ).toEqual({ submit_record: SUBMIT_ASK, submit_records: ALLOW, ls: ALLOW });
  });

  it('embed：唯讀、自己問人的、MCP、免核准的宿主頁工具放行，其餘問', async () => {
    expect(
      await decisions(
        [fakeMcpRow(), embedApprovalEntry(new Set(['search']))],
        [
          'ls',
          'history_search',
          'ask_user_question',
          'request_sandbox_escalation',
          MCP_TOOL,
          'mcp__ghost__x',
          'write_file',
          'create_goal',
          'page__search',
          'page__save',
          'page__ls',
          'search',
        ],
      ),
    ).toEqual({
      ls: ALLOW,
      history_search: ALLOW,
      ask_user_question: ALLOW,
      request_sandbox_escalation: ALLOW,
      [MCP_TOOL]: ALLOW,
      mcp__ghost__x: embedAsk('mcp__ghost__x'),
      write_file: embedAsk('write_file'),
      create_goal: embedAsk('create_goal'),
      page__search: ALLOW,
      page__save: hostAsk('save'),
      page__ls: hostAsk('ls'),
      search: embedAsk('search'),
    });
  });

  it('兩位一起掛：先掛的先判', async () => {
    expect(
      await decisions(
        [createSubmitRecordPlugin(), embedApprovalEntry()],
        ['submit_record', 'write_file', 'ls'],
      ),
    ).toEqual({ submit_record: SUBMIT_ASK, write_file: embedAsk('write_file'), ls: ALLOW });
    expect(
      await decisions([embedApprovalEntry(), createSubmitRecordPlugin()], ['submit_record']),
    ).toEqual({ submit_record: embedAsk('submit_record') });
  });
});
