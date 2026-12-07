/**
 * 每個 {@link ModelPort} 實作都要跑的合約測試。實作各自建一個 {@link PortHarness}（怎麼造出一顆照 {@link PortScript} 回答的模型、
 * 怎麼數它收到幾次請求），呼叫 {@link describeModelPortContract}。測試檔在各實作那一邊（`harness/apps/harness`、`@nexus/core`），
 * 因為 `@nexus/model` 不認得任何一個實作。
 *
 * @module
 */

import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';

import { collectModelStream } from './assemble.js';
import type { ModelPort, ModelStreamChunk } from './port.js';

/** 合約要求模型回答的一輪：一段文字，可帶一次工具呼叫。 */
export interface PortScript {
  readonly text: string;
  readonly toolCall?: { readonly name: string; readonly args: Record<string, unknown> };
}

/** 一顆照腳本回答的模型，與它的觀測口。 */
export interface PortUnderTest {
  readonly port: ModelPort;
  /** 這顆模型收到（開始處理）的請求次數。 */
  requestsSent(): number;
  /** 測完收尾（關 loopback 伺服器等）。 */
  dispose?(): Promise<void>;
}

/** 一個實作怎麼接上合約。 */
export interface PortHarness {
  /** 實作的名字，進 `describe` 標題。 */
  readonly name: string;
  /** 造一顆只會回 `script` 這一輪的模型。 */
  make(script: PortScript): Promise<PortUnderTest>;
  /**
   * 實作永遠回同一輪（例如永遠再叫一次工具的假模型）時寫在這裡：合約拿它當預期，`make` 收到的 `script` 不看。
   */
  readonly fixed?: PortScript;
}

async function drain(stream: AsyncIterable<ModelStreamChunk>): Promise<ModelStreamChunk[]> {
  const chunks: ModelStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

/** 對一個實作跑整組合約。 */
export function describeModelPortContract(harness: PortHarness): void {
  const messages = [new HumanMessage('你好')];
  const withModel = async (
    script: PortScript,
    body: (subject: PortUnderTest) => Promise<void>,
  ): Promise<void> => {
    const subject = await harness.make(script);
    try {
      await body(subject);
    } finally {
      await subject.dispose?.();
    }
  };

  describe(`ModelPort 合約：${harness.name}`, () => {
    it('描述面：模型名、路由、顯示名都有，路由的模型就是模型名', async () => {
      await withModel({ text: '好' }, (subject) => {
        const described = subject.port.describeModel();
        expect(described.model).not.toBe('');
        expect(described.displayName).not.toBe('');
        expect(described.route.model).toBe(described.model);
        return Promise.resolve();
      });
    });

    it('串流面：迭代才送出請求，吐的 chunk 收完是這一輪的文字', async () => {
      const expected = harness.fixed ?? { text: '合約文字' };
      await withModel({ text: '合約文字' }, async (subject) => {
        const stream = subject.port.streamChunks({ messages });
        expect(subject.requestsSent()).toBe(0);
        const chunks = await drain(stream);
        expect(subject.requestsSent()).toBe(1);
        expect(chunks.length).toBeGreaterThan(0);
        for (const chunk of chunks) expect(Array.isArray(chunk.choices)).toBe(true);
        const { message } = await collectModelStream(
          (async function* () {
            yield* chunks;
          })(),
        );
        expect(message).toBeInstanceOf(AIMessage);
        expect(message.text).toBe(expected.text);
      });
    });

    it('串流面：工具呼叫收完是同名同參數的 tool_call', async () => {
      const call = (
        harness.fixed ?? { text: '', toolCall: { name: 'echo', args: { message: 'x' } } }
      ).toolCall;
      await withModel(
        { text: '', toolCall: { name: 'echo', args: { message: 'x' } } },
        async (subject) => {
          const { message } = await collectModelStream(subject.port.streamChunks({ messages }));
          expect(message.tool_calls?.map((c) => [c.name, c.args])).toEqual([
            [call?.name, call?.args],
          ]);
        },
      );
    });

    it('參數預覽：不送請求，回一個物件', async () => {
      await withModel({ text: '好' }, (subject) => {
        const params = subject.port.previewParams({ params: { seed: 7 } });
        expect(typeof params).toBe('object');
        expect(subject.requestsSent()).toBe(0);
        return Promise.resolve();
      });
    });

    it('已經中止的請求：不吐 chunk，拋出來', async () => {
      await withModel({ text: '好' }, async (subject) => {
        const controller = new AbortController();
        controller.abort();
        await expect(
          drain(subject.port.streamChunks({ messages, signal: controller.signal })),
        ).rejects.toThrow();
      });
    });
  });
}
