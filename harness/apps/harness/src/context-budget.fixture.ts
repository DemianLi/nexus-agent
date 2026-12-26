import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HumanMessage } from '@langchain/core/messages';
import { expect, vi } from 'vitest';

import { createCliAgent } from './assembly-root.js';
import { toCompletionsTool } from './base-chat-openai.js';
import { CompositionProbe } from './eval/l1/composition.js';
import { shippedServePlugins, withScriptedModel } from './fixtures.js';
import { ScriptedChatModel } from './scripted-model.js';

export const FIXED_PROFILES: readonly (readonly [string, Record<string, unknown>])[] = [
  ['完整版', { stepInbox: true, backgroundSubagents: { maxActive: 8 } }],
  ['嵌入版', { stepInbox: true, profile: 'embed', hostTools: {} }],
];

export interface Block {
  readonly name: string;
  readonly bytes: number;
}

export interface Fixed {
  readonly systemText: string;
  readonly system: readonly Block[];
  readonly tools: readonly Block[];
  readonly wires: readonly unknown[];
  readonly toolsBytes: number;
}

export const bytesOf = (text: string): number => Buffer.byteLength(text);

function systemBlocks(text: string): Block[] {
  return text.split(/\n(?=<[a-z_]+>|#)/).map((part) => ({
    name: part.trimStart().split('\n')[0]!.slice(0, 60),
    bytes: bytesOf(part),
  }));
}

export async function measureFixed(
  invocation: Record<string, unknown>,
  options: { readonly toolResultStash?: boolean } = {},
): Promise<Fixed> {
  const root = await mkdtemp(join(tmpdir(), 'context-budget-'));
  let bound: readonly unknown[] = [];
  const bindTools = ScriptedChatModel.prototype.bindTools;
  const spy = vi.spyOn(ScriptedChatModel.prototype, 'bindTools').mockImplementation(function (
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
      historySource: 'state',
      ...(options.toolResultStash === true && {
        toolResultStash: { rootDir: join(root, 'tool-results'), session: join(root, 'session') },
      }),
      ...invocation,
    },
    withScriptedModel(await shippedServePlugins(), [{ content: '好。' }]),
    root,
  );
  try {
    await built.agent.invoke(
      { messages: [new HumanMessage('你好')] },
      { configurable: { thread_id: 'context-budget' }, callbacks: [probe] },
    );
  } finally {
    await built.dispose();
    spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
  const first = probe.first;
  if (first === undefined) throw new Error('組裝沒有送出任何一次模型呼叫');
  const wires = bound.map(
    (tool) => toCompletionsTool(tool, {}) as { readonly function: { readonly name: string } },
  );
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
    wires,
    toolsBytes: bytesOf(JSON.stringify(wires)),
  };
}
