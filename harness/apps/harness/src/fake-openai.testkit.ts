import { createServer } from 'node:http';
import type { RequestListener, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Envelope {
  /** 沒給就不帶 id。 */
  id: string | undefined;
  model?: string;
  created?: number;
}

export interface ChatCompletion extends Envelope {
  content: string | null;
  tool_calls?: readonly unknown[];
  finishReason?: string;
  usage?: Record<string, number>;
}

export function chatCompletionBody(reply: ChatCompletion) {
  const { id, model = 'fake', created = 0, content, tool_calls } = reply;
  const finish_reason = reply.finishReason ?? (tool_calls === undefined ? 'stop' : 'tool_calls');
  const usage = reply.usage ?? { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  const message = { role: 'assistant', content, tool_calls };
  const choices = [{ index: 0, message, finish_reason }];
  return { id, object: 'chat.completion', created, model, choices, usage };
}

export function replyCompletion(response: ServerResponse, reply: ChatCompletion): void {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(chatCompletionBody(reply)));
}

export function sseChunk(
  envelope: Envelope,
  payload: { choices?: readonly unknown[]; usage?: unknown },
): string {
  const { id, model = 'fake', created = 0 } = envelope;
  return `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, ...payload })}\n\n`;
}

export async function listenHttp(handler?: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${String(port)}`;
  return {
    server,
    port,
    origin,
    baseUrl: `${origin}/v1`,
    close: (options: { closeAllConnections?: boolean } = {}) =>
      new Promise<void>((resolve) => {
        if (options.closeAllConnections === true) server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
