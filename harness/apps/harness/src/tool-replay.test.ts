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

const assemble = (apply: Parameters<typeof plugin>[0], name = 'probe') =>
  createNexusAgent({
    model: new ScriptedChatModel({ turns: [] }),
    plugins: [{ plugin: { name, apply } } as PluginEntry],
  });

const bare = (name: string) => tool(async () => '', { name, schema: z.object({}) });

describe('組裝的 toolReplay', () => {
  it.each(['copy-file', 'background-delegation'])(
    '外掛叫 %s，沒宣告的工具借不到內建表的標示',
    async (pluginName) => {
      const built = await assemble((registry) => {
        registry.tools.register(probe('list_agents'));
        registry.tools.register(bare('copy_file'));
      }, pluginName);
      try {
        expect(built.toolReplay('list_agents')).toBe('never');
        expect(built.toolReplay('copy_file')).toBe('never');
        // 表上有、這一次組裝沒掛的（沒開背景子代理）：查不到。
        expect(built.toolReplay('interrupt_agent')).toBe('never');
      } finally {
        await built.dispose();
      }
    },
  );

  it('子代理那一層查的是它實際拿到的那顆', async () => {
    const built = await assemble((registry) => {
      registry.tools.register(probe('lookup', 'repeatable'));
      registry.tools.register(probe('shared', 'check-first'));
      registry.tools.register(probe('solo', 'repeatable'), { rootOnly: true });
      registry.subagents.register({
        name: 'helper',
        description: 'd',
        systemPrompt: 's',
        tools: [bare('lookup')],
      });
      registry.tools.register(probe('mine', 'repeatable'), { scope: 'helper' });
      // 同名：該層註冊的蓋過全域的。
      registry.tools.register(probe('shared'), { scope: 'helper' });
    });
    try {
      const marks = (scope?: string) =>
        ['lookup', 'shared', 'solo', 'mine', 'read_file'].map((name) =>
          built.toolReplay(name, scope),
        );
      expect(marks()).toEqual(['repeatable', 'check-first', 'repeatable', 'never', 'repeatable']);
      // 自帶的與該層註冊的蓋掉全域的；root-only 在子代理裡是拒絕樁。
      expect(marks('helper')).toEqual(['never', 'never', 'never', 'repeatable', 'repeatable']);
      // 沒被蓋掉的照常。
      expect(built.toolReplay('lookup', 'general-purpose')).toBe('repeatable');
      expect(built.toolReplay('read_file', 'general-purpose')).toBe('repeatable');
      // 沒有這個子代理：查不到。
      expect(built.toolReplay('read_file', 'nobody')).toBe('never');
      expect(built.toolReplay('lookup', 'nobody')).toBe('never');
    } finally {
      await built.dispose();
    }
  });

  it('內建表沒有的名字是沒人標，原型上的名字也一樣', () => {
    expect(markedReplayOf('no_such_tool')).toBeUndefined();
    expect(markedReplayOf('toString')).toBeUndefined();
  });

  it('內建表的 execute 是不能重做', () => {
    // `execute` 現在不綁給模型，目錄列不出，只能直接查表。
    expect(markedReplayOf('execute')).toBe('never');
  });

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
      backgroundSubagents: {
        maxActive: 1,
        // 有授權清單才註冊 `list_subagent_models`。
        modelSelection: {
          allowedModels: ['any-model'],
          rootModelId: 'any-model',
          catalog: [{ id: 'any-model', contextWindow: 100_000, maxTokens: 4096 }],
        },
      },
    });
    try {
      const names = [
        'copy_file',
        'list_agents',
        'interrupt_agent',
        'list_subagent_models',
        'send_message',
        'subagent',
      ];
      expect(names.map((name) => built.toolReplay(name))).toEqual([
        'check-first',
        'repeatable',
        'repeatable',
        'repeatable',
        'never',
        'never',
      ]);
    } finally {
      await built.dispose();
    }
  });
});
