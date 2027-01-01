/**
 * 組裝裡用工具名查重做標示：沒宣告的、外部決定的，一律是 `never`。
 */

import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import type { PluginEntry } from '@nexus/core';
import { zodTool } from '@nexus/tools';
import type { NexusTool, ToolReplay } from '@nexus/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createNexusAgent } from './agent-factory.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import { ScriptedChatModel } from './scripted-model.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { markedReplayOf } from './tool-replay.js';

const temps = useTempDirs();

const probe = (name: string, replay?: ToolReplay): NexusTool =>
  zodTool({
    name,
    description: '探針',
    schema: z.object({}),
    ...(replay !== undefined && { replay }),
    run: () => ({ ok: true, content: '好' }),
  });

const plugin = (apply: Extract<PluginEntry['plugin'], { apply: unknown }>['apply']) =>
  ({ plugin: { name: 'probe', apply } }) as PluginEntry;

describe('組裝的 toolReplay', () => {
  it('宣告什麼查到什麼；沒宣告、MCP、宿主頁、查不到的名字都是 never', async () => {
    const built = await createNexusAgent({
      model: new ScriptedChatModel({ turns: [] }),
      plugins: [
        plugin((registry) => {
          registry.tools.register(probe('declared', 'repeatable'));
          registry.tools.register(probe('careful', 'check-first'));
          registry.tools.register(probe('silent'));
          registry.tools.register(probe('mcp__docs__search', 'repeatable'));
          registry.tools.register(probe('page__search', 'repeatable'));
          // 用了內建表上名字的插件工具：不能借到表上的標示。
          registry.tools.register(probe('list_agents'));
          registry.tools.register(
            tool(async () => '', { name: 'interrupt_agent', schema: z.object({}) }),
          );
        }),
      ],
    });
    try {
      const marks = (names: readonly string[]) => names.map((name) => built.toolReplay(name));
      expect(marks(['declared', 'careful'])).toEqual(['repeatable', 'check-first']);
      expect(
        marks([
          'silent',
          'mcp__docs__search',
          'page__search',
          'list_agents',
          'interrupt_agent',
          'no_such_tool',
        ]),
      ).toEqual(['never', 'never', 'never', 'never', 'never', 'never']);
      // 基座的工具不在註冊點上，照內建表。
      expect(marks(['read_file', 'write_file', 'task'])).toEqual([
        'repeatable',
        'check-first',
        'never',
      ]);
      // 組裝點掛的內建工具。
      expect(built.toolReplay('history_read')).toBe('repeatable');
    } finally {
      await built.dispose();
    }
  });

  it('組裝自己掛的插件註冊的內建工具查得到內建表的標示', async () => {
    const workspace = temps.tempDir('nexus-tool-replay-');
    const built = await createNexusAgent({
      model: new ScriptedChatModel({ turns: [] }),
      plugins: [],
      backend: new ContainedFilesystemBackend({ rootDir: workspace }),
      checkpointer: new MemorySaver(),
      backgroundSubagents: { maxActive: 1 },
    });
    try {
      const names = ['copy_file', 'list_agents', 'interrupt_agent', 'send_message', 'subagent'];
      expect(names.map((name) => built.toolReplay(name))).toEqual([
        'check-first',
        'repeatable',
        'repeatable',
        'never',
        'never',
      ]);
    } finally {
      await built.dispose();
    }
  });

  it.each(['copy-file', 'background-delegation'])(
    '插件取名 %s，沒宣告的工具借不到內建表的標示',
    async (pluginName) => {
      const built = await createNexusAgent({
        model: new ScriptedChatModel({ turns: [] }),
        plugins: [
          {
            plugin: {
              name: pluginName,
              apply: (registry) => void registry.tools.register(probe('list_agents')),
            },
          },
        ],
      });
      try {
        expect(built.toolReplay('list_agents')).toBe('never');
      } finally {
        await built.dispose();
      }
    },
  );

  it('子代理那一層照它實際拿到的那顆：自帶的蓋過全域，該層註冊的蓋過自帶', async () => {
    const own = (name: string) => tool(async () => '', { name, schema: z.object({}) });
    const built = await createNexusAgent({
      model: new ScriptedChatModel({ turns: [] }),
      plugins: [
        plugin((registry) => {
          registry.tools.register(probe('lookup', 'repeatable'));
          registry.tools.register(probe('fetch', 'repeatable'));
          registry.tools.register(probe('shared', 'repeatable'));
          registry.subagents.register({
            name: 'helper',
            description: 'd',
            systemPrompt: 's',
            tools: [own('lookup'), own('fetch')],
          });
          registry.tools.register(probe('fetch', 'check-first'), { scope: 'helper' });
        }),
      ],
    });
    try {
      expect(['lookup', 'fetch', 'shared'].map((name) => built.toolReplay(name, 'helper'))).toEqual(
        ['never', 'check-first', 'repeatable'],
      );
      expect(built.toolReplay('lookup')).toBe('repeatable');
    } finally {
      await built.dispose();
    }
  });

  it('`execute` 沒有綁給模型、目錄列不出，內建表仍標它不能重做', () => {
    expect(markedReplayOf('execute')).toBe('never');
  });
});
