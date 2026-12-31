/** 本機的 OpenAI 相容假端點：對話一律回「收到。」；每輪標籤的分類請求照測試給的回，扣得住。零外部連線。 */

import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** 分類請求的使用者訊息開頭（`harness` 的 `turn-label-llm.ts`）。 */
const CLASSIFY = 'Classify this turn:\n';

export interface FakeModel {
  readonly baseUrl: string;
  /** 分類請求問過的題目，照到的先後。 */
  readonly labeled: string[];
  /** 分類請求回哪個標籤。 */
  answerWith(topic: string): void;
  /** 從第幾個分類請求起扣住不回；給 `Infinity` 就全部放行。 */
  holdFrom(count: number): void;
  close(): Promise<void>;
}

export async function startFakeModel(): Promise<FakeModel> {
  const labeled: string[] = [];
  let topic = 'policy';
  let hold = Number.POSITIVE_INFINITY;
  let waiting: { readonly at: number; readonly reply: () => void }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
        stream?: boolean;
        messages: { content: unknown }[];
      };
      const last = String(body.messages.at(-1)?.content);
      if (!last.startsWith(CLASSIFY)) return answer(response, body, '收到。');
      labeled.push((JSON.parse(last.slice(CLASSIFY.length)) as { question: string }).question);
      const reply = (): void =>
        answer(response, body, JSON.stringify({ topics: [topic], status: 'answered' }));
      if (labeled.length >= hold) waiting.push({ at: labeled.length, reply });
      else reply();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    labeled,
    answerWith: (next) => {
      topic = next;
    },
    holdFrom: (count) => {
      hold = count;
      const ready = waiting.filter(({ at }) => at < count);
      waiting = waiting.filter(({ at }) => at >= count);
      for (const { reply } of ready) reply();
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function answer(
  response: ServerResponse,
  { model, stream }: { readonly model: string; readonly stream?: boolean },
  content: string,
): void {
  const envelope = { id: 'fake', created: 0, model };
  if (stream !== true) {
    response.writeHead(200, { 'content-type': 'application/json' });
    const message = { role: 'assistant', content };
    const choices = [{ index: 0, message, finish_reason: 'stop' }];
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    response.end(JSON.stringify({ ...envelope, object: 'chat.completion', choices, usage }));
    return;
  }
  const chunk = (delta: object, finish_reason: string | null): string =>
    `data: ${JSON.stringify({ ...envelope, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(
    `${chunk({ role: 'assistant', content }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`,
  );
}
