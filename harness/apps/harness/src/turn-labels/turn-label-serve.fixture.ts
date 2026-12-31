/** 每輪標籤從 `runServe --live` 起量的測試共用：扣得住、延遲得了的假端點、讀落盤的日誌、serve 的 patch。零外部連線。 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { basename, join } from 'node:path';

import { parseGenerationLogFilename } from '@nexus/core';

import { listenHttp, replyCompletion, sseChunk } from '../fake-openai.testkit.js';
import { TIME_CONTEXT_OFF_PATCH_ROWS } from '../fixtures.js';
import { DEFAULT_LIVE_MODEL_ENTRY } from '../live-model.js';
import { labelSystemPrompt } from './turn-label-llm.js';

export const FAKE_KEY = 'nvapi-fake-for-loopback-only';
const MODEL = 'model-a';

interface Seen {
  readonly label: boolean;
  /** 分類請求問的是哪一題。 */
  readonly question: string | undefined;
  readonly system: string;
}

export async function startEndpoint() {
  const seen: Seen[] = [];
  let holding: RegExp | undefined;
  let failing: RegExp | undefined;
  let delayMs = 0;
  let labelReply = '{"topics":["procedure"],"status":"answered"}';
  const waiting: (() => void)[] = [];
  const sockets = new Set<ServerResponse>();
  const { baseUrl, close } = await listenHttp((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string;
        stream?: boolean;
        messages: { role: string; content: unknown }[];
      };
      const first = body.messages[0];
      const system =
        first?.role === 'system' && typeof first.content === 'string' ? first.content : '';
      const label = system === labelSystemPrompt();
      const asked = String(body.messages.at(-1)?.content);
      const question = label
        ? (JSON.parse(asked.slice(asked.indexOf('{'))) as { question: string }).question
        : undefined;
      seen.push({ label, question, system });
      sockets.add(response);
      response.on('close', () => sockets.delete(response));
      const id = `chatcmpl-${String(seen.length)}`;
      const reply = (): void => {
        const failed = question !== undefined && failing?.test(question) === true;
        const text = label ? (failed ? '不是 JSON' : labelReply) : '好';
        if (body.stream !== true) {
          replyCompletion(response, { id, model: body.model, content: text });
          return;
        }
        const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
          sseChunk(
            { id, model: body.model },
            { choices: [{ index: 0, delta, finish_reason: finish }] },
          );
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(chunk({ role: 'assistant', content: text }, null));
        response.write(chunk({}, 'stop'));
        response.end('data: [DONE]\n\n');
      };
      if (question !== undefined && holding?.test(question) === true) waiting.push(reply);
      else if (label && delayMs > 0) setTimeout(reply, delayMs);
      else reply();
    });
  });
  return {
    baseUrl,
    seen,
    setLabelReply(text: string): void {
      labelReply = text;
    },
    delayLabels(ms: number): void {
      delayMs = ms;
    },
    /** 問題對得上的分類請求，回答一律讀不懂。 */
    failLabelsFor(question: RegExp): void {
      failing = question;
    },
    /** 扣住問題對得上的分類請求（省略是全部）；回的那支一叫就全部放行、之後不扣。 */
    holdLabels(question = /(?:)/u): () => void {
      holding = question;
      return () => {
        holding = undefined;
        for (const reply of waiting.splice(0)) reply();
      };
    },
    async close() {
      for (const response of sockets) response.destroy();
      await close({ closeAllConnections: true });
    },
  };
}

export async function until(
  condition: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function threadLogs(home: string): Promise<string[][]> {
  const files = await readdir(home, { recursive: true }).catch(() => [] as string[]);
  const logs: string[][] = [];
  for (const file of files) {
    if (parseGenerationLogFilename(basename(file)) === undefined) continue;
    const text = await readFile(join(home, file), 'utf8').catch(() => '');
    logs.push(
      text
        .split('\n')
        .slice(0, -1)
        .filter((line) => line.length > 0),
    );
  }
  return logs;
}

export async function logLines(home: string): Promise<string[]> {
  return (await threadLogs(home)).flat();
}

export function ofType(lines: readonly string[], type: string): Record<string, unknown>[] {
  return lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event['type'] === type);
}

/** 寫進 `dir`，回路徑。 */
export async function patchFor(
  dir: string,
  baseUrl: string,
  labels: boolean,
  persistence = true,
  extraRows = '',
): Promise<string> {
  const path = join(dir, 'patch.yml');
  const lines = [
    '- id: live-model',
    '  config:',
    `    baseUrl: '${baseUrl}'`,
    '    retryPolicy: { mode: normal, maxRetries: 0 }',
    `    modelId: '${MODEL}'`,
    '    maxConcurrentRequests: 1',
    '    maxWaitMs: 60000',
    `    models: ${JSON.stringify([{ ...structuredClone(DEFAULT_LIVE_MODEL_ENTRY), id: MODEL }])}`,
    '- id: thread-title-llm',
    '  disabled: true',
    ...(labels ? ['- id: turn-label-llm', '  disabled: false'] : []),
    ...(persistence ? [] : ['- id: session-persistence', '  disabled: true']),
  ];
  await writeFile(path, lines.join('\n') + '\n' + TIME_CONTEXT_OFF_PATCH_ROWS + extraRows, 'utf8');
  return path;
}
