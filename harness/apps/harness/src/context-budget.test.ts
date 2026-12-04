/**
 * 固定佔用的上限（#3515）：系統提示詞與內建工具 schema 的 token，完整版與嵌入版各自、兩項分開，都不超過上限。
 *
 * 地端窗口只有 32K，常駐的部分一長，留給對話的就少。MCP 與宿主頁的 `page__` 工具由部署端決定，不算在內。
 * token 用實際送出內容的位元組除以量到的比例估，跟模型的切詞有出入，所以這是回歸的絆索，不是地端的實數。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HumanMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCliAgent } from './assembly-root.js';
import { toCompletionsTool } from './base-chat-openai.js';
import { CompositionProbe } from './eval/l1/composition.js';
import { shippedServePlugins, withScriptedModel } from './fixtures.js';
import { ScriptedChatModel } from './scripted-model.js';

/** 兩項各自的上限（模型端的 `prompt_tokens`）。 */
const TOKEN_BUDGET = 3500;

/**
 * 送出內容的位元組 ÷ 模型端 token，在 `nemotron-3.5-lightning-30b-a3b` 上量的（#3515）：英文系統提示詞 4,414 B 是 990、
 * 4,295 B 是 966；瘦身後的工具 schema 10,496 B 是 3,375、8,862 B 是 2,910。取略低的值，估出來偏多。換模型或改回中文要重量。
 */
const SYSTEM_BYTES_PER_TOKEN = 4.4;
const TOOL_BYTES_PER_TOKEN = 3.04;

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Block {
  readonly name: string;
  readonly bytes: number;
}

interface Fixed {
  readonly systemText: string;
  /** 系統提示詞按 `<標籤>`／`##` 開頭切的各段；超過上限時列出來。 */
  readonly system: readonly Block[];
  readonly tools: readonly Block[];
  /** 整個工具陣列送出去的位元組。 */
  readonly toolsBytes: number;
}

const bytesOf = (text: string): number => Buffer.byteLength(text);

function systemBlocks(text: string): Block[] {
  return text.split(/\n(?=<[a-z_]+>|#)/).map((part) => ({
    name: part.trimStart().split('\n')[0]!.slice(0, 60),
    bytes: bytesOf(part),
  }));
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
  // 跟模型轉接層送出去的是同一支轉換。
  const wires = bound.map(
    (tool) => toCompletionsTool(tool, {}) as { readonly function: { readonly name: string } },
  );
  // 量到的就是第一次請求送出的那一份工具。
  expect(wires.map((wire) => wire.function.name).sort()).toEqual(
    first.tools.map((t) => t.name).sort(),
  );
  return {
    systemText: first.systemText,
    system: systemBlocks(first.systemText),
    tools: wires.map((wire) => ({
      name: wire.function.name,
      bytes: bytesOf(JSON.stringify(wire)),
    })),
    toolsBytes: bytesOf(JSON.stringify(wires)),
  };
}

function report(label: string, bytes: number, ratio: number, blocks: readonly Block[]): string {
  return [
    `${label}：${bytes} B，約 ${Math.ceil(bytes / ratio)} token（上限 ${TOKEN_BUDGET}）`,
    ...[...blocks]
      .sort((a, b) => b.bytes - a.bytes)
      .map((block) => `  ${block.name} ${block.bytes} B`),
  ].join('\n');
}

describe('固定佔用的上限（#3515）', () => {
  it.each([
    ['完整版', { stepInbox: true, backgroundSubagents: { maxActive: 8 } }],
    ['嵌入版', { stepInbox: true, profile: 'embed', hostTools: {} }],
  ])('%s：系統提示詞與內建工具 schema 各自不超過上限', async (label, invocation) => {
    const fixed = await measureFixed(invocation);
    const systemBytes = bytesOf(fixed.systemText);
    const system = report(`${label}系統提示詞`, systemBytes, SYSTEM_BYTES_PER_TOKEN, fixed.system);
    const tools = report(
      `${label}工具 schema`,
      fixed.toolsBytes,
      TOOL_BYTES_PER_TOKEN,
      fixed.tools,
    );
    process.stdout.write(`${system}\n${tools}\n`);
    expect(fixed.tools.length).toBeGreaterThan(10);
    expect(Math.ceil(systemBytes / SYSTEM_BYTES_PER_TOKEN), system).toBeLessThanOrEqual(
      TOKEN_BUDGET,
    );
    expect(Math.ceil(fixed.toolsBytes / TOOL_BYTES_PER_TOKEN), tools).toBeLessThanOrEqual(
      TOKEN_BUDGET,
    );
    // 回覆語言規則要在實際送出的系統提示詞裡；模型照不照做離線測不到。
    expect(fixed.systemText).toContain('Traditional Chinese (zh-TW)');
  });
});
