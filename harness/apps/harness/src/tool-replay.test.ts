/**
 * 組裝裡用工具名查重做標示：沒宣告的、外部決定的，一律是 `never`。
 */

import { HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import type { AgentLoopKind, PluginEntry, ToolFilter } from '@nexus/core';
import { runThreadSources } from '@nexus/tool-adapter';
import { zodTool } from '@nexus/tools';
import type { NexusTool, ToolReplay } from '@nexus/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createNexusAgent } from './agent-factory.js';
import type { CreateNexusAgentOptions } from './agent-factory.js';
import { BASE_TOOL_NAMES } from './base-tools.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedModelState, ScriptedTurn } from './scripted-model.js';
import { TOOL_FS_SERVICE, toolFsConfigSchema } from './settings/tool-fs.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { markedReplayOf, toolReplayOf } from './tool-replay.js';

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

type Apply = Parameters<typeof plugin>[0];
type Registry = Parameters<Apply>[0];

const readOnly = (registry: Registry) =>
  registry.services.provide(TOOL_FS_SERVICE, toolFsConfigSchema.parse({ write: false }));

const build = (
  apply: Apply,
  options: Partial<CreateNexusAgentOptions> = {},
  turns: readonly ScriptedTurn[] = [],
) =>
  createNexusAgent({
    model: new ScriptedChatModel({ turns }),
    plugins: [plugin(apply)],
    historySource: 'state',
    ...options,
  });

describe('沒掛在那一層的基座工具是 never', () => {
  const helper = (registry: Registry): void => {
    registry.subagents.register({ name: 'helper', description: 'd', systemPrompt: 's' });
  };
  const LAYERS = [undefined, 'general-purpose', 'helper'];

  it('tool-fs 關掉寫檔：write_file、delete 是 never；沒關是 check-first', async () => {
    const closed = await build((registry) => {
      readOnly(registry);
      helper(registry);
    });
    const open = await build(helper);
    try {
      for (const scope of LAYERS) {
        const marks = (built: typeof open) =>
          ['write_file', 'delete', 'edit_file'].map((name) => built.toolReplay(name, scope));
        expect(marks(closed)).toEqual(['never', 'never', 'check-first']);
        expect(marks(open)).toEqual(['check-first', 'check-first', 'check-first']);
      }
    } finally {
      await closed.dispose();
      await open.dispose();
    }
  });

  it('子代理過濾掉的 read_file：那一層是 never，沒濾到的與 root 照常', async () => {
    const built = await build(helper, { subagentToolFilter: { deny: ['read_file'] } });
    try {
      for (const scope of ['general-purpose', 'helper']) {
        expect(built.toolReplay('read_file', scope)).toBe('never');
        expect(built.toolReplay('ls', scope)).toBe('repeatable');
      }
      expect(built.toolReplay('read_file')).toBe('repeatable');
    } finally {
      await built.dispose();
    }
  });

  it.each<AgentLoopKind>(['langgraph', 'native'])(
    '%s：關掉寫檔後，外掛用 thread.round() 補一顆沒宣告的 write_file，是 never',
    async (agentLoop) => {
      let ran = 0;
      const late = zodTool({
        name: 'write_file',
        description: '探針',
        schema: z.object({}),
        run: () => {
          ran += 1;
          return { ok: true, content: '' };
        },
      });
      const built = await build(
        async (registry) => {
          readOnly(registry);
          await runThreadSources(
            registry,
            [
              {
                threadSource: (thread) =>
                  void thread.round?.('late', () => ({ tools: [late], messages: [] })),
                services: [],
              },
            ],
            { id: 'p', module: {} } as never,
          );
        },
        { agentLoop },
        [
          { content: '', toolCalls: [{ name: 'write_file', args: {}, id: 'a' }] },
          { content: '好' },
        ],
      );
      try {
        await built.agent.invoke(
          { messages: [new HumanMessage('嗨')] },
          { configurable: { thread_id: 't' } },
        );
        expect(ran).toBe(1);
        expect(built.toolReplay('write_file')).toBe('never');
      } finally {
        await built.dispose();
      }
    },
  );

  it('嵌入版不組子代理：那一層查什麼都是 never', async () => {
    const built = await build(
      (registry) => void registry.tools.register(probe('lookup', 'repeatable')),
      { profile: 'embed' },
    );
    try {
      expect(['read_file', 'lookup'].map((name) => built.toolReplay(name))).toEqual([
        'repeatable',
        'repeatable',
      ]);
      expect(
        ['read_file', 'lookup'].map((name) => built.toolReplay(name, 'general-purpose')),
      ).toEqual(['never', 'never']);
    } finally {
      await built.dispose();
    }
  });

  it('基座掛了、內建表沒有的名字是 never', () => {
    expect(toolReplayOf('brand_new', { tools: [], baseTools: [{ name: 'brand_new' }] })).toBe(
      'never',
    );
  });
});

/** 基座工具真的在請求裡時該查到的標示，照卡上定案的表。 */
const EXPECTED: Readonly<Record<string, ToolReplay>> = {
  ls: 'repeatable',
  read_file: 'repeatable',
  glob: 'repeatable',
  grep: 'repeatable',
  write_file: 'check-first',
  edit_file: 'check-first',
  delete: 'check-first',
  execute: 'never',
  task: 'never',
};

/** 每次綁工具都記一筆名單的假模型。 */
function recordingModel(turns: readonly ScriptedTurn[]) {
  const requests: (readonly string[])[] = [];
  const shared: ScriptedModelState = {
    turn: 0,
    lastPrompt: [],
    prompts: [],
    get boundToolNames() {
      return requests.at(-1) ?? [];
    },
    set boundToolNames(names) {
      requests.push(names);
    },
  };
  return { model: new ScriptedChatModel({ turns, shared }), requests };
}

describe('標示跟模型那一次請求真的拿到的工具名單一致', () => {
  const FILTERS: readonly (ToolFilter | undefined)[] = [
    undefined,
    { deny: ['read_file', 'delete'] },
    { allow: ['ls', 'write_file'] },
  ];
  const cases = (['langgraph', 'native'] as const).flatMap((agentLoop) =>
    [true, false].flatMap((write) => FILTERS.map((filter) => ({ agentLoop, write, filter }))),
  );

  it.each(cases)('$agentLoop、寫檔 $write、過濾 $filter', async ({ agentLoop, write, filter }) => {
    const delegate = (subagent: string): ScriptedTurn => ({
      content: '',
      toolCalls: [
        { name: 'task', args: { description: '做', subagent_type: subagent }, id: subagent },
      ],
    });
    const done = { content: '好' };
    const front = recordingModel([
      delegate('general-purpose'),
      done,
      delegate('helper'),
      done,
      done,
    ]);
    const built = await build(
      (registry) => {
        if (!write) readOnly(registry);
        registry.subagents.register({
          name: 'helper',
          description: 'd',
          systemPrompt: 's',
          tools: [bare('own')],
        });
      },
      {
        model: front.model,
        agentLoop,
        ...(filter !== undefined && { subagentToolFilter: filter }),
      },
    );
    const check = (scope: string | undefined, sent: readonly string[] | undefined) => {
      expect(sent).toBeDefined();
      const marks = (of: (name: string) => ToolReplay) =>
        Object.fromEntries(BASE_TOOL_NAMES.map((name) => [name, of(name)]));
      expect(marks((name) => built.toolReplay(name, scope))).toEqual(
        marks((name) => (sent!.includes(name) ? EXPECTED[name]! : 'never')),
      );
    };
    try {
      const config = { configurable: { thread_id: 't' } };
      await built.agent.invoke({ messages: [new HumanMessage('嗨')] }, config);
      // 依序是 root、general-purpose、root、helper、root。
      expect(front.requests).toHaveLength(5);
      // 名單真的隨條件變，不是每一格都一樣。
      expect(front.requests[0]!.includes('write_file')).toBe(write);
      expect(front.requests[1]!.includes('read_file')).toBe(filter === undefined);
      expect(front.requests[3]).toContain('own');
      check(undefined, front.requests[0]);
      check('general-purpose', front.requests[1]);
      check('helper', front.requests[3]);

      for (const scope of ['general-purpose', 'helper']) {
        const back = recordingModel([done]);
        const graph = built.compileSubagent(
          scope,
          agentLoop === 'native' ? undefined : new MemorySaver(),
          back.model,
        );
        await graph.invoke({ messages: [new HumanMessage('嗨')] }, config);
        expect(back.requests).toHaveLength(1);
        check(scope, back.requests[0]);
      }
    } finally {
      await built.dispose();
    }
  });
});
