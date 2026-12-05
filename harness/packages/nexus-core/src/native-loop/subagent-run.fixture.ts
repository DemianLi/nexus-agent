/**
 * 這一檔 import 了組裝那一串，所以不能在 `vi.mock` 工廠裡用（工廠用的在 `cells.fixture.ts`）。
 */

import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { StateBackend } from 'deepagents';

import { assembleAgent } from '../agent-assembly.js';
import type { AgentLoopKind } from '../agent-assembly.js';
import { fakeModel, fakePlugin, fakeTool } from '../fixtures.js';
import { foldRegistry } from '../fold.js';
import type { FoldOptions } from '../fold.js';
import { loadPlugins } from '../load.js';
import type { PluginRegistry } from '../registry.js';
import type { SessionRegistry } from '../session-registry.js';

export interface SubagentRunOptions {
  readonly register?: (registry: PluginRegistry) => void;
  readonly fold: Omit<FoldOptions, 'defaultBackend' | 'events'>;
  readonly loop?: AgentLoopKind;
  readonly sessions?: SessionRegistry;
  readonly reply?: (fields: { content: string; tool_calls?: ToolCallScript[] }) => AIMessage;
  readonly beforeAssemble?: (params: ReturnType<typeof foldRegistry>) => void;
  readonly beforeLast?: readonly (AIMessage | Error)[];
  readonly extraHumanTexts?: readonly string[];
}

interface ToolCallScript {
  name: string;
  args: Record<string, unknown>;
  id: string;
}

const TASK: ToolCallScript = {
  name: 'task',
  args: { description: '叫一下 alpha', subagent_type: 'general-purpose' },
  id: 'root-task',
};

const alpha = (id: string): ToolCallScript => ({ name: 'alpha', args: {}, id });

export async function runRootTaskSubagent(
  options: SubagentRunOptions,
): Promise<{ messages: BaseMessage[] }> {
  const { registry } = await loadPlugins([
    fakePlugin('tools', (r) => {
      r.tools.register(fakeTool('alpha'));
      options.register?.(r);
    }),
  ]);
  if (options.sessions !== undefined) registry.sessions.bind(options.sessions);
  const backend = new StateBackend();
  const params = foldRegistry(registry, {
    ...options.fold,
    defaultBackend: backend,
    events: registry.dispatch,
  });
  options.beforeAssemble?.(params);

  const model = fakeModel();
  const { reply } = options;
  const callTool = (call: ToolCallScript) =>
    reply === undefined
      ? model.respondWithTools([call])
      : model.respond(reply({ content: '', tool_calls: [call] }));
  const say = (content: string) => model.respond(reply?.({ content }) ?? new AIMessage(content));
  callTool(alpha('root-alpha'));
  callTool(TASK);
  callTool(alpha('sub-alpha'));
  say('子代理好了');
  for (const response of options.beforeLast ?? []) model.respond(response);
  say('好了');

  const agent = assembleAgent({
    ...params,
    model,
    backend: params.backend ?? backend,
    loop: options.loop ?? 'native',
    events: registry.dispatch,
  });
  const state = await agent.invoke(
    {
      messages: ['動手', ...(options.extraHumanTexts ?? [])].map((text) => new HumanMessage(text)),
    },
    { configurable: { thread_id: 't' } },
  );
  return { messages: state.messages as BaseMessage[] };
}
