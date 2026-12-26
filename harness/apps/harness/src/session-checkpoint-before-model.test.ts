/**
 * 模型開始被叫的那一刻，之前記的事件已經落盤。接的是真的持久化協調器，後端的 `append` 延遲才寫下去，
 * 背景寫回窗口開到上限：後端看得到的都是一輪之中的排空寫的。
 *
 * 量兩種模型呼叫，各由一格排空守著：
 *
 * - **插件在 `wrapModelCall` 裡自己叫的那一次**（`request.model.invoke`，同摘要器的叫法）：它在耐久檢查點
 *   （`session-checkpoint-policy.ts`）之後、請求快照送出前的排空之前，所以只有檢查點守得到。
 * - **迴圈自己的那一次**：請求快照送出前（`request-snapshot.ts`）還會再排空一次，拿掉檢查點它照樣成立。
 *
 * **零憑證、零外部連線**：模型是 `ScriptedChatModel`。
 */

import { AIMessage, AIMessageChunk, HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import {
  attachSessionPersistence,
  MAX_PERSISTENCE_WINDOW_MS,
  withModelCallStep,
} from '@nexus/core';
import type { PluginEntry, SessionEvent, SessionStore } from '@nexus/core';
import { createMiddleware } from 'langchain';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createNexusAgent } from './agent-factory.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedTurn } from './scripted-model.js';
import { ThreadPump } from './thread-pump.js';

const SIDE_PROMPT = '插件自己叫的那一次';

const TURNS: readonly ScriptedTurn[] = [
  { content: '', toolCalls: [{ name: 'noop', args: {} }] },
  { content: '收工。' },
];

type Shared = NonNullable<ConstructorParameters<typeof ScriptedChatModel>[0]['shared']>;

/** 模型被叫的那一刻回報一次。插件那一次不吃腳本的輪次。 */
class ProbeModel extends ScriptedChatModel {
  constructor(
    private readonly state: Shared,
    private readonly seen: (kind: 'plugin' | 'loop') => void,
  ) {
    super({ turns: TURNS, shared: state });
  }

  override bindTools(): ProbeModel {
    return new ProbeModel(this.state, this.seen);
  }

  override async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    if (messages.at(-1)?.content !== SIDE_PROMPT) {
      this.seen('loop');
      return super._generate(messages);
    }
    this.seen('plugin');
    return { generations: [{ text: '好', message: new AIMessage('好') }] };
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
  ): AsyncGenerator<ChatGenerationChunk> {
    if (messages.at(-1)?.content !== SIDE_PROMPT) {
      this.seen('loop');
      yield* super._streamResponseChunks(messages);
      return;
    }
    this.seen('plugin');
    yield new ChatGenerationChunk({ text: '好', message: new AIMessageChunk('好') });
  }
}

const SIDE_CALLER: PluginEntry = {
  plugin: {
    name: 'side-caller',
    apply(registry) {
      registry.tools.register(
        tool(() => '好', { name: 'noop', description: '什麼都不做。', schema: z.object({}) }),
      );
      registry.middleware.use(
        withModelCallStep(
          async (request, next) => {
            const { model } = request as { model: ScriptedChatModel };
            await model.invoke([new HumanMessage(SIDE_PROMPT)]);
            return next(request);
          },
          (wrapModelCall) =>
            createMiddleware({ name: 'SideCaller', wrapModelCall: wrapModelCall as never }),
        ),
      );
    },
  },
};

interface Seen {
  readonly kind: 'plugin' | 'loop';
  readonly logged: readonly string[];
  readonly durable: readonly string[];
}

describe.each(['langgraph', 'native'] as const)('模型被叫時前面的事件已經落盤：%s', (loop) => {
  it('插件自己叫的那一次與迴圈那一次，後端都收齊了日誌', async () => {
    const written: SessionEvent[] = [];
    const store: SessionStore = {
      list: () => Promise.reject(new Error('這裡不列會話')),
      open: () => Promise.reject(new Error('這裡不唯讀打開')),
      resume: () => Promise.reject(new Error('這裡不續接')),
      create: () => ({
        append: (events) =>
          new Promise((resolve) => {
            setTimeout(() => {
              written.push(...events);
              resolve();
            }, 20);
          }),
        flush: () => Promise.resolve(),
        close: () => Promise.resolve(),
      }),
    };
    const seen: Seen[] = [];
    let logged = (): readonly string[] => [];
    const model = new ProbeModel(
      { turn: 0, boundToolNames: [], lastPrompt: [], prompts: [] },
      (kind) => {
        seen.push({ kind, logged: logged(), durable: written.map((event) => event.type) });
      },
    );
    const built = await createNexusAgent({
      model,
      checkpointer: new MemorySaver(),
      plugins: [SIDE_CALLER],
      agentLoop: loop,
    });
    const pump = new ThreadPump(built.agent, 'checkpoint-probe');
    const detach = built.attachSession(pump.sessions);
    const persistence = attachSessionPersistence(pump.sessions, store, {
      windowMs: MAX_PERSISTENCE_WINDOW_MS,
    });
    logged = () => pump.sessions.root.events.map((event) => event.type);
    try {
      await pump.submit({ kind: 'message', text: '叫一次工具' });
      await pump.whenIdle();
    } finally {
      await persistence.dispose();
      detach();
      await built.dispose();
    }

    expect(seen.map((call) => call.kind)).toEqual(['plugin', 'loop', 'plugin', 'loop']);
    // 前提：每一次被叫時都有前面的事件要落盤。第二步那兩次之前是上一步的回覆與工具結果。
    expect(seen[0]!.logged).toContain('turn/start');
    expect(seen[2]!.logged).toEqual(expect.arrayContaining(['assistant/message', 'tool/result']));
    // 只有檢查點守得到的那兩次。
    for (const call of [seen[0]!, seen[2]!]) expect(call.durable).toEqual(call.logged);
    // 迴圈那兩次：連 `model/start` 與請求快照都已落盤。
    expect(seen[1]!.logged).toEqual(expect.arrayContaining(['request/header', 'model/start']));
    for (const call of [seen[1]!, seen[3]!]) expect(call.durable).toEqual(call.logged);
  });
});
