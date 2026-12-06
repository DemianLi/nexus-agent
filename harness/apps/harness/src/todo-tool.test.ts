/**
 * **`todo_write` 在真的圖上跑一次**——[#132](https://github.com/DemianLi/nexus-agent/issues/132)
 * 的端到端驗收。
 *
 * `@nexus/plugin-todo` 自己的測試走 registry 那一層，證得了工具說了什麼、寫進哪一格；
 * 證不了的是**LangGraph 真的把身分帶到它面前**。這一檔補那一半，而它問兩件事：
 *
 * 1. root 與 subagent 各寫各的清單，落在真的委派上。
 * 2. 寫出來的日誌合乎事件之間的關係，包括 subagent 那份沒有輪的日誌。
 *
 * **零憑證、零外部連線**：後端是 `StateBackend`，模型是 `ScriptedChatModel`。
 */

import { MemorySaver } from '@langchain/langgraph';
import { describe, expect, it } from 'vitest';
import { fromLoggedMessage, SessionRegistry, TOOL_ERROR_PREFIX } from '@nexus/core';
import type { SessionEvent, SessionEventMap, TodoItem } from '@nexus/core';
import { TODO_TOOL_NAME, todoDuplicateMessage } from '@nexus/plugin-todo';
import { createNexusAgent } from './agent-factory.js';

import { toAgentInvocation } from './messages.js';
import { ScriptedChatModel } from './scripted-model.js';
import { shippedPlugins, withoutTimeContext, useCleanup } from './fixtures.js';
import { watchSessionRelationships } from './session-relationships.testkit.js';

const { defer } = useCleanup();

const shipped = withoutTimeContext(await shippedPlugins());

const THREAD_ID = 'todo';

/** 一顆給模型腳本用的 `todo_write` 呼叫。 */
function writeCall(content: string, status: TodoItem['status'] = 'in_progress') {
  return { name: TODO_TOOL_NAME, args: { todos: [{ content, status }] } };
}

interface Run {
  readonly sessions: SessionRegistry;
  readonly violations: readonly string[];
}

/**
 * 跑一輪，回跨筆關係的違規，以及最後的會話註冊表。
 *
 * root 那一輪由這裡包起來，照兩條進入點實際發的順序（`turn/start` → invoke →
 * `turn/end`）——subagent 那份日誌刻意**沒有人替它包**，那正是要驗的東西。
 */
async function run(model: ScriptedChatModel, extraSubagent = true): Promise<Run> {
  const violations: string[] = [];
  const { agent, attachSession, dispose } = await createNexusAgent({
    model,
    checkpointer: new MemorySaver(),
    plugins: [
      ...shipped,
      {
        plugin: {
          name: 'worker-source',
          apply(registry) {
            if (extraSubagent)
              registry.subagents.register({ name: 'worker', description: '幹活的。' });
          },
        },
      },
    ],
  });
  const sessions = new SessionRegistry(THREAD_ID);
  const unwatch = watchSessionRelationships(sessions, violations);
  const detachSession = attachSession(sessions);
  try {
    sessions.root.append('turn/start', { kind: 'message', text: '跑。' });
    await agent.invoke(toAgentInvocation('跑。'), { configurable: { thread_id: THREAD_ID } });
    sessions.root.append('turn/end', {});
  } finally {
    detachSession();
    unwatch();
    await dispose();
  }
  return { sessions, violations };
}

/** 一份日誌裡的 todo 清單們，照寫入順序。 */
function todosIn(events: readonly SessionEvent[]): readonly (readonly TodoItem[])[] {
  return events
    .filter((event) => event.type === 'todo/write')
    .map((event) => (event as SessionEvent<'todo/write'>).data.todos);
}

describe('todo_write 在真的圖上', () => {
  it('root 與 subagent 各自一份清單——單一所有者', async () => {
    const model = new ScriptedChatModel({
      turns: [
        { content: '先規劃。', toolCalls: [writeCall('根的計畫')] },
        {
          content: '委派。',
          toolCalls: [{ name: 'task', args: { description: '幹活', subagent_type: 'worker' } }],
        },
        { content: '子代理也規劃。', toolCalls: [writeCall('子代理的計畫')] },
        { content: '子代理收工。' },
        { content: '根收工。' },
        { content: '根再收一次。' },
      ],
    });
    const { sessions } = await run(model);

    const entries = sessions.list();
    expect(entries.map((entry) => entry.address.kind)).toEqual(['root', 'subagent']);
    expect(todosIn(entries[0]!.log.events)).toEqual([
      [{ content: '根的計畫', status: 'in_progress' }],
    ]);
    expect(todosIn(entries[1]!.log.events)).toEqual([
      [{ content: '子代理的計畫', status: 'in_progress' }],
    ]);
  });

  /**
   * subagent 的日誌上永遠沒有 `turn/start`（[#137](https://github.com/DemianLi/nexus-agent/issues/137)
   * 釘下來的約定：發 turn 事件的是進入點，subagent 不經過進入點）。
   */
  it('subagent 那份沒有輪的日誌，寫進清單不算違規', async () => {
    const model = new ScriptedChatModel({
      turns: [
        {
          content: '委派。',
          toolCalls: [{ name: 'task', args: { description: '幹活', subagent_type: 'worker' } }],
        },
        { content: '子代理規劃。', toolCalls: [writeCall('子代理的計畫')] },
        { content: '子代理收工。' },
        { content: '根收工。' },
        { content: '再收一次。' },
      ],
    });
    const { sessions, violations } = await run(model);

    // 子代理那份真的開出來、真的寫進去了，這一條才問得出東西。
    const subagent = sessions.list().find((entry) => entry.address.kind === 'subagent');
    expect(todosIn(subagent!.log.events)).toHaveLength(1);
    expect(violations).toEqual([]);
  });

  /**
   * **模型送壞清單時，那句話要回得到模型手上。**
   *
   * 那幾句是**穩定的失敗文本**——它們是給模型看的、看完再送一次的。
   * `toTodoList` 是**拋**的，所以這一條真正在問的是：LangGraph 的 ToolNode 把拋
   * 出來的錯收成一則 `ToolMessage` 交回去，還是讓它往上炸掉整輪？
   *
   * 兩者的差別是「模型打錯字之後改一次」與「模型打錯字之後這一輪死掉」。
   */
  it('清單壞掉時，錯誤回到模型手上，而且這一輪跑得完', async () => {
    const model = new ScriptedChatModel({
      turns: [
        {
          content: '規劃。',
          toolCalls: [
            {
              name: TODO_TOOL_NAME,
              args: {
                todos: [
                  { content: '同一句', status: 'pending' },
                  { content: '同一句', status: 'completed' },
                ],
              },
            },
          ],
        },
        { content: '收工。' },
      ],
    });
    const { agent, attachSession, dispose } = await createNexusAgent({
      model,
      checkpointer: new MemorySaver(),
      plugins: [...shipped],
    });
    const sessions = new SessionRegistry('bad-input');
    const detach = attachSession(sessions);

    try {
      const result = await agent.invoke(toAgentInvocation('跑。'), {
        configurable: { thread_id: 'bad-input' },
      });
      const messages = result.messages as { getType(): string; text: string }[];
      const toolMessage = messages.filter((message) => message.getType() === 'tool').at(-1);

      expect(toolMessage?.text).toBe(TOOL_ERROR_PREFIX + todoDuplicateMessage('同一句'));
    } finally {
      detach();
      await dispose();
    }

    // **壞掉的那一次一顆 `todo/write` 都沒留下**：驗證在找日誌之前。日誌上只有圍堵替這次
    // 呼叫記的那一對工具事件（#264），以及前後兩次模型呼叫的起訖（#266）與量測（#528）。
    expect(todosIn(sessions.root.events)).toEqual([]);
    expect(sessions.root.events.map((event) => event.type)).toEqual([
      'request/system',
      'request/header',
      'model/start',
      'assistant/message',
      'model/end',
      'context/measure',
      'tool/call',
      'tool/result',
      'model/start',
      'assistant/message',
      'model/end',
      'context/measure',
    ]);
    // **模型拿到的是一句錯誤，日誌也記成錯誤**（#273）：工具回一則 `status: 'error'` 的
    // ToolMessage，文字就是上面那一句。**不帶碼**——這一類拋的是一般 `Error`，所以
    // 用 `toEqual`，多出一個 `error` 會紅。`message`（#305）是內容，另外比。
    const settled = sessions.root.events[7];
    expect(settled?.type).toBe('tool/result');
    const { message, ...verdict } = settled!.data as SessionEventMap['tool/result'];
    expect(verdict).toEqual({ callId: expect.any(String), isError: true });
    expect(message && fromLoggedMessage(message).text).toBe(
      TOOL_ERROR_PREFIX + todoDuplicateMessage('同一句'),
    );
  });

  it('工具進得了預設清單面向模型的那一面', async () => {
    const model = new ScriptedChatModel({ turns: [{ content: '什麼都不做。' }] });
    const { agent, attachSession, dispose } = await createNexusAgent({
      model,
      checkpointer: new MemorySaver(),
      plugins: [...shipped],
    });
    const detach = attachSession(new SessionRegistry('listing'));
    defer(dispose);
    defer(() => void detach());
    await agent.invoke(toAgentInvocation('跑。'), { configurable: { thread_id: 'listing' } });
    expect(model.boundToolNames).toContain(TODO_TOOL_NAME);
  });
});
