/**
 * 固定佔用的上限（#3515）：系統提示詞加內建工具 schema 的估算 token，完整版與嵌入版各自不超過上限。
 *
 * 地端窗口只有 32K，常駐的部分一長，留給對話的就少。MCP 與宿主頁的 `page__` 工具由部署端決定，不算在內。
 * 估算用 o200k（`estimateTextTokens`），跟模型實際的切詞有差，所以這是回歸的絆索，不是地端的實數。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HumanMessage } from '@langchain/core/messages';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { estimateTextTokens } from '@nexus/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCliAgent } from './assembly-root.js';
import { CompositionProbe } from './eval/l1/composition.js';
import { shippedServePlugins, withScriptedModel } from './fixtures.js';
import { ScriptedChatModel } from './scripted-model.js';

/** demian 2026-12-03 定的 8–10K 的上緣（模型端的 `prompt_tokens`）。 */
const FIXED_TOKEN_BUDGET = 10_000;

/**
 * 模型端 token ÷ o200k 估算。lightning 30B 上同一份組成（系統提示詞 1,466 B、24 支工具 22,484 B）量到 7,301
 * `prompt_tokens`（扣掉一句使用者訊息的 17），o200k 估 5,671（#3515）。換模型要重量。
 */
const MODEL_TOKENS_PER_ESTIMATE = 1.29;

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Fixed {
  readonly system: number;
  readonly tools: readonly { readonly name: string; readonly tokens: number }[];
  readonly total: number;
}

function wireOf(tool: unknown): { function: { name: string } } {
  const wrapped = tool as { type?: unknown; function?: unknown };
  return (
    wrapped.type !== undefined && wrapped.function !== undefined
      ? tool
      : convertToOpenAITool(tool as never)
  ) as { function: { name: string } };
}

async function measureFixed(invocation: Record<string, unknown>): Promise<Fixed> {
  const root = await mkdtemp(join(tmpdir(), 'context-budget-'));
  dirs.push(root);
  let bound: readonly unknown[] = [];
  const bindTools = ScriptedChatModel.prototype.bindTools;
  vi.spyOn(ScriptedChatModel.prototype, 'bindTools').mockImplementation(function (
    this: ScriptedChatModel,
    ...args: Parameters<typeof bindTools>
  ) {
    if (bound.length === 0) bound = args[0];
    return bindTools.apply(this, args);
  });
  const probe = new CompositionProbe(() => bound);
  const built = await createCliAgent(
    {
      live: false,
      agentLoop: 'native',
      workspace: root,
      sandbox: 'workspace-write',
      ...invocation,
    },
    // 量的是系統提示詞與工具，跟歷史從哪裡來無關；`state` 讓這裡不必接會話日誌。
    withScriptedModel(await shippedServePlugins(), [{ content: '好。' }]).map((entry) =>
      entry.id === 'history-source' ? { ...entry, config: { source: 'state' } } : entry,
    ),
    root,
  );
  try {
    await built.agent.invoke(
      { messages: [new HumanMessage('你好')] },
      { configurable: { thread_id: 'context-budget' }, callbacks: [probe] },
    );
  } finally {
    await built.dispose();
  }
  const first = probe.first;
  if (first === undefined) throw new Error('組裝沒有送出任何一次模型呼叫');
  const system = estimateTextTokens(first.systemText);
  const tools = bound.map((tool) => {
    const wire = wireOf(tool);
    return { name: wire.function.name, tokens: estimateTextTokens(JSON.stringify(wire)) };
  });
  // 量到的就是第一次請求送出的那一份工具。
  expect(tools.map((tool) => tool.name).sort()).toEqual(first.tools.map((t) => t.name).sort());
  return { system, tools, total: system + tools.reduce((sum, tool) => sum + tool.tokens, 0) };
}

function modelTokens(fixed: Fixed): number {
  return Math.ceil(fixed.total * MODEL_TOKENS_PER_ESTIMATE);
}

function report(label: string, fixed: Fixed): string {
  return [
    `${label}：o200k 估 ${fixed.total}，換算模型端約 ${modelTokens(fixed)} token（上限 ${FIXED_TOKEN_BUDGET}）`,
    `  系統提示詞 ${fixed.system}`,
    ...[...fixed.tools]
      .sort((a, b) => b.tokens - a.tokens)
      .map((tool) => `  ${tool.name} ${tool.tokens}`),
  ].join('\n');
}

describe('固定佔用的上限（#3515）', () => {
  it.each([
    ['完整版', { stepInbox: true, backgroundSubagents: { maxActive: 8 } }],
    ['嵌入版', { stepInbox: true, profile: 'embed', hostTools: {} }],
  ])('%s：系統提示詞加內建工具不超過上限', async (label, invocation) => {
    const fixed = await measureFixed(invocation);
    process.stdout.write(`${report(label, fixed)}\n`);
    expect(fixed.tools.length).toBeGreaterThan(10);
    expect(modelTokens(fixed), report(label, fixed)).toBeLessThanOrEqual(FIXED_TOKEN_BUDGET);
  });
});
