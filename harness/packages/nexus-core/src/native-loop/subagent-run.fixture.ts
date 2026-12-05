/**
 * 「格計數」測試共用的那一輪：root 叫 `alpha` → 委派 `general-purpose` 子代理、子代理叫 `alpha` → 子代理答「子代理好了」→ root 答「好了」。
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
  /** 除了 `alpha` 之外 plugin 還要登記的東西。 */
  readonly register?: (registry: PluginRegistry) => void;
  /** `defaultBackend` 與 `events` 由這裡給。 */
  readonly fold: Omit<FoldOptions, 'defaultBackend' | 'events'>;
  /** 預設 `native`。 */
  readonly loop?: AgentLoopKind;
  /** 給了就在 fold 之前綁到 registry。 */
  readonly sessions?: SessionRegistry;
  /** 每一則模型回覆怎麼造；不給就是不帶用量的 `AIMessage`。 */
  readonly reply?: (fields: { content: string; tool_calls?: ToolCallScript[] }) => AIMessage;
  /** fold 之後、組裝之前。 */
  readonly beforeAssemble?: (params: ReturnType<typeof foldRegistry>) => void;
  /** 排在 root 最後一則回覆之前的回覆。 */
  readonly beforeLast?: readonly (AIMessage | Error)[];
  /** 接在「動手」後面的人話。 */
  readonly padding?: readonly string[];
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
    { messages: ['動手', ...(options.padding ?? [])].map((text) => new HumanMessage(text)) },
    { configurable: { thread_id: 't' } },
  );
  return { messages: state.messages as BaseMessage[] };
}
