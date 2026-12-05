/**
 * 用量與軌跡投影的三份子代理 wire 測試共用的鷹架：前景與背景子代理的案例表、
 * 帶工具呼叫與用量的子代理、root 的組裝，以及每個案例自己的暫存目錄與要收掉的 handler。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import type { PluginEntry, SessionRegistry } from '@nexus/core';
import { afterEach, beforeEach } from 'vitest';
import { z } from 'zod';

import { createNexusAgent } from './agent-factory.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { WireHandler } from './wire-handler.js';

export async function until(predicate: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('等太久了');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

export const CASES = [
  {
    label: '前景 task',
    name: 'task',
    args: { description: '幹活', subagent_type: 'worker' },
    background: false,
    mode: 'one-shot',
  },
  {
    label: '前景 subagent（run_in_background: false）',
    name: 'subagent',
    args: { description: '幹活', subagent_type: 'worker', run_in_background: false },
    background: true,
    mode: 'one-shot',
  },
  {
    label: '背景 subagent',
    name: 'subagent',
    args: { description: '幹活', subagent_type: 'worker', run_in_background: true },
    background: true,
    mode: 'continuable',
  },
] as const;
export type Case = (typeof CASES)[number];

/** 子代理：叫兩次工具再收尾，每次呼叫都報用量。 */
function hostPlugin(): PluginEntry {
  return {
    plugin: {
      name: 'meter-host',
      apply(registry) {
        registry.subagents.register({
          name: 'worker',
          description: '幹活的。',
          systemPrompt: '你是 worker。',
          model: new ScriptedChatModel({
            turns: [
              {
                content: '',
                toolCalls: [{ name: 'noop', id: 'inner-1', args: {} }],
                usage: { inputTokens: 50, outputTokens: 5 },
              },
              {
                content: '',
                toolCalls: [{ name: 'noop', id: 'inner-2', args: {} }],
                usage: { inputTokens: 60, outputTokens: 6 },
              },
              { content: '做完', usage: { inputTokens: 70, outputTokens: 7 } },
            ],
          }) as never,
        });
        registry.tools.register(
          tool(() => '好', { name: 'noop', description: '什麼都不做。', schema: z.object({}) }),
        );
      },
    },
  };
}

export function childDone(sessions: SessionRegistry): boolean {
  return sessions
    .list()
    .some(
      (each) =>
        each.address.kind === 'subagent' &&
        each.log.events.some(
          (event) => event.type === 'assistant/message' && JSON.stringify(event).includes('做完'),
        ),
    );
}

/**
 * 在測試檔頂層呼叫：當場註冊 `beforeEach`／`afterEach`。`dir` 與 `reported` 每個案例換新，要經回傳物件讀；
 * 推進 `opened` 的 handler 在案例結束時關掉，之後才刪目錄。
 *
 * @param options.prefix 暫存目錄名的前綴。
 * @param options.plugins 子代理那個插件之外要掛的插件；每次 `build` 叫一次。
 */
export function useSubagentWire({
  prefix,
  plugins,
}: {
  prefix: string;
  plugins: () => PluginEntry[];
}) {
  let dir: string;
  const opened: WireHandler[] = [];
  let reported: string[] = [];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), prefix));
    reported = [];
  });
  afterEach(async () => {
    for (const handler of opened.splice(0)) await handler.close();
    await rm(dir, { recursive: true, force: true });
  });

  async function build(entry: Case) {
    return createNexusAgent({
      model: new ScriptedChatModel({
        turns: [
          {
            content: '委派。',
            toolCalls: [{ name: entry.name, id: 'root-call', args: entry.args }],
            usage: { inputTokens: 100, outputTokens: 10 },
          },
          { content: '根收尾', usage: { inputTokens: 120, outputTokens: 20 } },
          { content: '收到結算', usage: { inputTokens: 140, outputTokens: 5 } },
        ],
      }),
      checkpointer: new MemorySaver(),
      plugins: [hostPlugin(), ...plugins()],
      backend: new ContainedFilesystemBackend({
        rootDir: join(dir, 'workspace'),
        mode: 'workspace-write',
      }),
      ...(entry.background && { backgroundSubagents: {} }),
    });
  }

  return {
    get dir() {
      return dir;
    },
    get reported() {
      return reported;
    },
    opened,
    build,
  };
}
