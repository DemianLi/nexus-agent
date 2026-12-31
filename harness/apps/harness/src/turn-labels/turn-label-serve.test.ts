/**
 * 每輪標籤的產品路徑（#3950）：從 `runServe --live` 起量，對手方是本機假端點。
 *
 * - 那一列打開時，一題收尾後日誌裡有 `turn/label-request` 與 `turn/label`，送給分類模型的不含主對話的系統提示。
 * - 分類請求**不占**主模型的全機並行名額（`maxConcurrentRequests: 1`）：它被扣住時，另一條 thread 的對話請求照樣到端點。
 * - 出廠（那一列關著）不送分類請求。
 *
 * **零憑證、零外部連線。**
 */

import type { ServerResponse } from 'node:http';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { listenHttp, replyCompletion, sseChunk } from '../fake-openai.testkit.js';
import {
  createWireClient,
  TURN_LABEL_CORRECTIONS_PATH,
  TURN_TOPICS_PATH,
  USAGE_STATS_PATH,
} from '@nexus/wire';
import type { UsageStatsReady } from '@nexus/wire';

import { ACCOUNT_AUDIT_FILE } from '../accounts/account-audit.js';
import { HARNESS_HOME_ENV } from '../harness-home.js';
import { FrontForwarder } from '../front-forward.js';
import { runLabelBackfillCli } from '../label-backfill-cli.js';
import {
  bodyLog,
  fetchWithCookie,
  loginToServe,
  serveClient,
  TIME_CONTEXT_OFF_PATCH_ROWS,
} from '../fixtures.js';
import { DEFAULT_LIVE_MODEL_ENTRY, LIVE_API_KEY_ENV } from '../live-model.js';
import { runServe, wireTrustOptions } from '../serve-run.js';
import type { RunningServe } from '../serve-run.js';
import { LABEL_BACKFILL_DIR } from './label-backfill-spool.js';
import { labelSystemPrompt } from './turn-label-llm.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { internalThreadPath } from '../wire-handler.js';
import { OWNER_PRINCIPAL } from '../wire-principal.js';

const FAKE_KEY = 'nvapi-fake-for-loopback-only';
const MODEL = 'model-a';

interface Seen {
  readonly label: boolean;
  readonly system: string;
}

async function startEndpoint() {
  const seen: Seen[] = [];
  let holding = false;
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
      seen.push({ label, system });
      sockets.add(response);
      response.on('close', () => sockets.delete(response));
      const id = `chatcmpl-${String(seen.length)}`;
      const reply = (): void => {
        const text = label ? labelReply : '好';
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
      if (label && holding) waiting.push(reply);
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
    holdLabels(): () => void {
      holding = true;
      return () => {
        holding = false;
        for (const reply of waiting.splice(0)) reply();
      };
    },
    async close() {
      for (const response of sockets) response.destroy();
      await close({ closeAllConnections: true });
    },
  };
}

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function threadLogs(home: string): Promise<string[][]> {
  const files = await readdir(home, { recursive: true }).catch(() => [] as string[]);
  const logs: string[][] = [];
  for (const file of files) {
    if (!file.endsWith('.jsonl') || file.includes('audit')) continue;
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

async function logLines(home: string): Promise<string[]> {
  return (await threadLogs(home)).flat();
}

function ofType(lines: readonly string[], type: string): Record<string, unknown>[] {
  return lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event['type'] === type);
}

const { tempDir } = useTempDirs();

/** serve 在第一次心跳寫完之後才回來（`startBackfillSpool` 等它），所以這時候該有的交件匣已經在了。 */
async function backfillDirs(home: string): Promise<string[]> {
  return (await readdir(home).catch(() => [] as string[])).filter(
    (name) => name === LABEL_BACKFILL_DIR,
  );
}

async function patchFor(baseUrl: string, labels: boolean, persistence = true): Promise<string> {
  const path = join(tempDir('nexus-turn-label-'), 'patch.yml');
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
  await writeFile(path, lines.join('\n') + '\n' + TIME_CONTEXT_OFF_PATCH_ROWS, 'utf8');
  return path;
}

describe('輪詢讀 serve 正在寫的日誌', () => {
  it('最後一行只寫了一半：還沒寫完的那行不算，寫完了才算', async () => {
    const home = tempDir('nexus-turn-label-log-');
    const log = join(home, 'session.jsonl');
    const end = (seq: number): string => JSON.stringify({ type: 'turn/end', seq });
    const second = end(2);
    await writeFile(log, `${end(1)}\n${second.slice(0, 10)}`, 'utf8');
    expect(ofType(await logLines(home), 'turn/end')).toHaveLength(1);
    await writeFile(log, `${end(1)}\n${second}`, 'utf8');
    expect(ofType(await logLines(home), 'turn/end')).toHaveLength(1);
    await writeFile(log, `${end(1)}\n${second}\n`, 'utf8');
    await until(async () => ofType(await logLines(home), 'turn/end').length >= 2, '第二行寫完');
  });
});

describe('管理路由的信任圍欄', () => {
  it('綁了 --host 才帶綁定位址，帶了 TLS 才是 https:', () => {
    const tls = { certFile: 'c.pem', keyFile: 'k.pem' };
    expect(wireTrustOptions({ trustedHosts: ['a.example'] })).toEqual({
      trustedHosts: ['a.example'],
    });
    expect(wireTrustOptions({ trustedHosts: [], host: '10.0.0.7', tls })).toEqual({
      trustedHosts: [],
      bindHost: '10.0.0.7',
      scheme: 'https:',
    });
  });
});

describe('serve --live 的每輪標籤', () => {
  let endpoint: Awaited<ReturnType<typeof startEndpoint>> | undefined;
  let running: RunningServe | undefined;
  const logged: string[] = [];

  beforeEach(() => {
    vi.stubEnv(LIVE_API_KEY_ENV, FAKE_KEY);
    logged.length = 0;
  });
  afterEach(async () => {
    await running?.close();
    running = undefined;
    await endpoint?.close();
    endpoint = undefined;
    vi.unstubAllEnvs();
  });

  async function boot(labels: boolean, live = true, persistence = true) {
    endpoint = await startEndpoint();
    const patch = await patchFor(endpoint.baseUrl, labels, persistence);
    running = (await runServe({
      argv: ['--port', '0', ...(live ? ['--live'] : []), '--patch', patch],
      log: bodyLog(logged),
      env: {},
    })) as RunningServe;
    return { client: await serveClient(running), fake: endpoint, home: running.home };
  }

  /** 統計說的：這台現在會不會貼標籤。 */
  async function labeling(): Promise<boolean> {
    const fetch = fetchWithCookie(
      await loginToServe(running!, { as: { id: 'stats', role: 'buyer-admin' } }),
    );
    return vi.waitFor(async () => {
      const response = await fetch(new URL(USAGE_STATS_PATH, `${running!.url}/`), {
        headers: { 'content-type': 'application/json' },
      });
      const stats = (await response.json()) as UsageStatsReady;
      expect(stats.state).toBe('ready');
      return stats.labeling;
    });
  }

  it('一題收尾後貼上標籤；分類請求被扣住時，另一條 thread 的對話請求照樣到端點', async () => {
    const { client, fake, home } = await boot(true);
    const release = fake.holdLabels();
    await client.runStart('label-a', '請假怎麼請？');
    await until(() => fake.seen.some((request) => request.label), 'A 的分類請求到端點（被扣住）');
    const rootsBefore = fake.seen.filter((request) => !request.label).length;
    await client.runStart('label-b', '第二條');
    await until(
      () => fake.seen.filter((request) => !request.label).length > rootsBefore,
      'B 的對話請求不必等分類請求還名額就到端點',
    );
    // 同一條 thread 的下一句也不等：A 的分類還扣著，A 的第二句照樣送出、收尾。
    const rootsMid = fake.seen.filter((request) => !request.label).length;
    await until(
      async () => ofType(await logLines(home), 'turn/end').length >= 2,
      'A、B 的第一題都收尾',
    );
    await client.runStart('label-a', '那病假呢？');
    await until(
      () => fake.seen.filter((request) => !request.label).length > rootsMid,
      'A 的第二句不必等 A 的分類就到端點',
    );
    await until(async () => ofType(await logLines(home), 'turn/end').length >= 3, 'A 的第二句收尾');
    // 名額 1：第一個分類扣著時，後面兩題的分類都在排隊，端點只看到一個。
    expect(fake.seen.filter((request) => request.label)).toHaveLength(1);
    release();
    await until(
      async () => ofType(await logLines(home), 'turn/label').length >= 3,
      '三題都貼上標籤',
    );
    const lines = await logLines(home);
    const requests = ofType(lines, 'turn/label-request');
    expect(requests).toHaveLength(3);
    // 每一筆請求與標籤都排在它那一題的 turn/end 之後。
    for (const file of await threadLogs(home)) {
      const events = file.map((line) => JSON.parse(line) as Record<string, unknown>);
      const ends = events
        .filter((event) => event['type'] === 'turn/end')
        .map((event) => event['seq'] as number);
      for (const event of events) {
        if (event['type'] !== 'turn/label-request' && event['type'] !== 'turn/label') continue;
        const { turnSeq } = event['data'] as { turnSeq: number };
        const end = ends.find((seq) => seq > turnSeq);
        expect(end).toBeDefined();
        expect(event['seq'] as number).toBeGreaterThan(end!);
      }
    }
    for (const request of requests) expect(request).toMatchObject({ ignorable: true });
    expect(requests.some((request) => JSON.stringify(request).includes('請假怎麼請？'))).toBe(true);
    expect(ofType(lines, 'turn/label')[0]).toMatchObject({
      ignorable: true,
      data: { topic: 'procedure', status: 'answered' },
    });
    const conversationSystems = fake.seen.filter((each) => !each.label).map((each) => each.system);
    expect(conversationSystems.every((system) => system !== labelSystemPrompt())).toBe(true);

    // 管理員經前台更正：寫進那條 thread 的日誌、記一筆稽核。
    const cookie = await loginToServe(running!);
    const admin = (path: string, init: RequestInit = {}) =>
      fetch(new URL(path.slice(1), `${running!.url}/`), {
        ...init,
        headers: { 'content-type': 'application/json', cookie },
      });
    expect((await admin(TURN_TOPICS_PATH)).status).toBe(200);
    const asked = requests.find((request) => JSON.stringify(request).includes('請假怎麼請？'))!;
    const turnSeq = (asked['data'] as { turnSeq: number }).turnSeq;
    const corrected = await admin(TURN_LABEL_CORRECTIONS_PATH, {
      method: 'POST',
      body: JSON.stringify({ threadId: 'label-a', turnSeq, status: 'partial' }),
    });
    expect(corrected.status).toBe(200);
    expect(await corrected.json()).toMatchObject({
      turnSeq,
      topic: 'procedure',
      status: 'partial',
    });
    await until(
      async () => ofType(await logLines(home), 'turn/label-correction').length > 0,
      '更正落盤',
    );
    expect(ofType(await logLines(home), 'turn/label-correction')).toEqual([
      expect.objectContaining({
        ignorable: true,
        data: expect.objectContaining({ turnSeq, status: 'partial' }),
      }),
    ]);
    expect(ofType(await logLines(home), 'turn/label')).toHaveLength(3);
    const audit = await readFile(join(home, ACCOUNT_AUDIT_FILE), 'utf8');
    expect(audit).toContain('"event":"turn_label_correct"');
  }, 60_000);

  it('分類失敗留成未標記；命令列交給跑著的 serve 補上', async () => {
    const { client, fake, home } = await boot(true);
    fake.setLabelReply('不是 JSON');
    await client.runStart('label-late', '請假怎麼請？');
    await until(
      async () =>
        ofType(await logLines(home), 'turn/label-request').length >= 1 &&
        logged.some((line) => line.includes('留成未標記')),
      '第一次分類失敗',
    );
    expect(ofType(await logLines(home), 'turn/label')).toEqual([]);
    fake.setLabelReply('{"topics":["policy"],"status":"answered"}');
    const out: string[] = [];
    const err: string[] = [];
    const code = await runLabelBackfillCli({
      argv: ['--from', '2000-01-01', '--to', '2100-01-01'],
      env: { [HARNESS_HOME_ENV]: home },
      printer: { log: (line) => void out.push(line), error: (line) => void err.push(line) },
    });
    expect({ code, err }).toEqual({ code: 0, err: [] });
    expect(out).toEqual(['補標：1 條 thread、1 題；貼上 1、跳過 0、失敗 0。']);
    await until(
      async () => ofType(await logLines(home), 'turn/label').length > 0,
      '補上的標籤落盤',
    );
    expect(ofType(await logLines(home), 'turn/label')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ topic: 'policy' }) }),
    ]);
    const audit = await readFile(join(home, ACCOUNT_AUDIT_FILE), 'utf8');
    expect(audit).toContain('"event":"turn_label_backfill"');

    // 再跑一次：沒有要補的，日誌一行都不多。
    const before = (await logLines(home)).length;
    const again: string[] = [];
    expect(
      await runLabelBackfillCli({
        argv: ['--from', '2000-01-01', '--to', '2100-01-01'],
        env: { [HARNESS_HOME_ENV]: home },
        printer: { log: (line) => void again.push(line), error: () => undefined },
      }),
    ).toBe(0);
    expect(again).toEqual(['補標：0 條 thread、0 題；貼上 0、跳過 0、失敗 0。']);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await logLines(home)).toHaveLength(before);
  }, 60_000);

  it('補標做到一半時 serve 收尾：手上那一題中止、不再送下一題，請求放回交件匣，收尾不等端點', async () => {
    const { client, fake, home } = await boot(true);
    fake.setLabelReply('不是 JSON');
    for (const [index, thread] of ['close-a', 'close-b'].entries()) {
      await client.runStart(thread, `問題 ${String(index)}`);
      await until(
        async () =>
          ofType(await logLines(home), 'turn/label-request').length > index &&
          logged.filter((line) => line.includes('留成未標記')).length > index,
        `${thread} 的第一次分類失敗`,
      );
    }
    fake.setLabelReply('{"topics":["policy"],"status":"answered"}');
    // 端點扣住補標的分類請求、一直不回。
    const release = fake.holdLabels();
    const labelsBefore = fake.seen.filter((each) => each.label).length;
    const err: string[] = [];
    const cli = runLabelBackfillCli({
      argv: ['--from', '2000-01-01', '--to', '2100-01-01'],
      env: { [HARNESS_HOME_ENV]: home },
      printer: { log: () => undefined, error: (line) => void err.push(line) },
    });
    await until(
      () => fake.seen.filter((each) => each.label).length > labelsBefore,
      '補標的第一個分類請求到端點',
    );
    const labelsAtClose = fake.seen.filter((each) => each.label).length;
    const serve = running!;
    running = undefined;
    const started = Date.now();
    try {
      await serve.close();
      expect(Date.now() - started).toBeLessThan(5000);
      expect(fake.seen.filter((each) => each.label).length).toBe(labelsAtClose);
      const left = await readdir(join(home, LABEL_BACKFILL_DIR));
      expect(left.filter((name) => name.endsWith('.request.json'))).toHaveLength(1);
      expect(left.filter((name) => name.endsWith('.result.json'))).toEqual([]);
      expect(await cli).toBe(1);
      expect(err).toEqual([expect.stringMatching(/^serve 不在收件了/u)]);
    } finally {
      release();
    }
  }, 60_000);

  /** 先讓 `threads` 每條各 `turns` 題分類失敗、留成未標記，再換回正常的回覆。 */
  async function unlabeled(
    client: Awaited<ReturnType<typeof boot>>['client'],
    fake: NonNullable<typeof endpoint>,
    home: string,
    threads: readonly string[],
    turns: number,
  ): Promise<void> {
    fake.setLabelReply('不是 JSON');
    let asked = 0;
    for (const thread of threads) {
      for (let index = 0; index < turns; index += 1) {
        await client.runStart(thread, `${thread} 的第 ${String(index)} 題`);
        asked += 1;
        await until(
          async () =>
            ofType(await logLines(home), 'turn/label-request').length >= asked &&
            logged.filter((line) => line.includes('留成未標記')).length >= asked,
          `${thread} 第 ${String(index)} 題的第一次分類失敗`,
        );
      }
    }
    fake.setLabelReply('{"topics":["policy"],"status":"answered"}');
  }

  it('補標排在同一條 thread 還在飛的即時分類後面時 serve 收尾：不等那一題，收尾不到 5 秒、請求放回', async () => {
    const { client, fake, home } = await boot(true);
    await unlabeled(client, fake, home, ['live-a'], 1);
    // 第二題的即時分類到了端點、一直不回；補標排在它後面。
    const release = fake.holdLabels();
    const before = fake.seen.filter((each) => each.label).length;
    await client.runStart('live-a', '第二題');
    await until(
      () => fake.seen.filter((each) => each.label).length > before,
      '第二題的即時分類到端點',
    );
    const err: string[] = [];
    const cli = runLabelBackfillCli({
      argv: ['--from', '2000-01-01', '--to', '2100-01-01'],
      env: { [HARNESS_HOME_ENV]: home },
      printer: { log: () => undefined, error: (line) => void err.push(line) },
    });
    const dir = join(home, LABEL_BACKFILL_DIR);
    await until(
      async () => (await readdir(dir)).some((name) => name.endsWith('.running.json')),
      '交件匣認領補標',
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const labelsAtClose = fake.seen.filter((each) => each.label).length;
    const serve = running!;
    running = undefined;
    const started = Date.now();
    try {
      await serve.close();
      expect(Date.now() - started).toBeLessThan(5000);
      expect(fake.seen.filter((each) => each.label).length).toBe(labelsAtClose);
      const left = await readdir(dir);
      expect(left.filter((name) => name.endsWith('.request.json'))).toHaveLength(1);
      expect(left.filter((name) => name.endsWith('.result.json'))).toEqual([]);
      expect(await cli).toBe(1);
      expect(err).toEqual([expect.stringMatching(/^serve 不在收件了/u)]);
    } finally {
      release();
    }
  }, 120_000);

  it('補標途中 serve 收尾：handler 關掉之後沒有 thread 被接回來', async () => {
    const { client, fake, home } = await boot(true);
    await unlabeled(client, fake, home, ['back-a', 'back-b'], 3);
    fake.delayLabels(1000);
    const before = fake.seen.filter((each) => each.label).length;
    const cli = runLabelBackfillCli({
      argv: ['--from', '2000-01-01', '--to', '2100-01-01'],
      env: { [HARNESS_HOME_ENV]: home },
      printer: { log: () => undefined, error: () => undefined },
    });
    await until(
      () => fake.seen.filter((each) => each.label).length > before,
      '補標的第一個分類到端點',
    );
    const serve = running!;
    running = undefined;
    const mark = logged.length;
    await serve.close();
    await cli;
    // 晚到的分類回覆與重試都過了，才看收尾之後有沒有 thread 被接回。
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(logged.slice(mark).filter((line) => line.includes('接回來了'))).toEqual([]);
  }, 120_000);

  it('per-thread 的對話行程：前台中止補標的連線，那條 thread 剩下的題目不再送', async () => {
    endpoint = await startEndpoint();
    const fake = endpoint;
    const socketDir = await mkdtemp(join(tmpdir(), 'nx-'));
    const socket = join(socketDir, 's');
    running = (await runServe({
      argv: ['--live', '--patch', await patchFor(fake.baseUrl, true)],
      log: bodyLog(logged),
      env: {},
      conversation: {
        socketPath: socket,
        auth: { authenticate: () => OWNER_PRINCIPAL },
        boundThread: () => 'pt-a',
        onTurn: () => undefined,
      },
    })) as RunningServe;
    const home = running.home;
    const forwarder = new FrontForwarder();
    onTestFinished(() => forwarder.close());
    const client = createWireClient({
      baseUrl: 'http://localhost',
      fetch: (input, init) => forwarder.forward(new Request(input, init), socket),
    });
    await unlabeled(client, fake, home, ['pt-a'], 3);
    const release = fake.holdLabels();
    const before = fake.seen.filter((each) => each.label).length;
    const front = new AbortController();
    const posted = forwarder
      .forward(
        new Request(`http://localhost${internalThreadPath('pt-a', 'label-backfill')}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ from: 0, to: Date.now() + 60_000 }),
          signal: front.signal,
        }),
        socket,
      )
      .catch(() => undefined);
    await until(() => fake.seen.filter((each) => each.label).length > before, '補標的第一題到端點');
    front.abort();
    await posted;
    const atAbort = fake.seen.filter((each) => each.label).length;
    // 放掉扣住的回覆：對話行程沒看到中止的話，接著送第二、三題。
    release();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(fake.seen.filter((each) => each.label).length).toBe(atAbort);
  }, 120_000);

  it('那一列開著但沒帶 --live：沒有分類模型，也不收補標的件', async () => {
    const { home } = await boot(true, false);
    expect(await backfillDirs(home)).toEqual([]);
    expect(await labeling()).toBe(false);
  }, 60_000);

  it('那一列開著、帶 --live 但會話不落盤：沒有日誌可補，不收補標的件', async () => {
    const { home } = await boot(true, true, false);
    expect(await backfillDirs(home)).toEqual([]);
  }, 60_000);

  it('那一列開著、帶 --live、會話落盤：收補標的件', async () => {
    const { home } = await boot(true);
    expect(await backfillDirs(home)).toEqual([LABEL_BACKFILL_DIR]);
    expect(await labeling()).toBe(true);
  }, 60_000);

  it('per-thread 的對話行程：那一列開著也不收補標的件（只有前台收）', async () => {
    endpoint = await startEndpoint();
    const socketDir = await mkdtemp(join(tmpdir(), 'nx-'));
    running = (await runServe({
      argv: ['--live', '--patch', await patchFor(endpoint.baseUrl, true)],
      log: bodyLog(logged),
      env: {},
      conversation: {
        socketPath: join(socketDir, 's'),
        auth: { authenticate: () => OWNER_PRINCIPAL },
        boundThread: () => undefined,
        onTurn: () => undefined,
      },
    })) as RunningServe;
    // 對話行程沒寫東西時 home 還不存在：沒有目錄也就沒有收件匣。
    expect(await backfillDirs(running.home)).toEqual([]);
  }, 60_000);

  it('出廠（那一列關著）：不送分類請求、不貼標籤', async () => {
    const { client, fake, home } = await boot(false);
    await client.runStart('label-off', '請假怎麼請？');
    await until(() => fake.seen.length >= 1, '對話請求到端點');
    await until(async () => ofType(await logLines(home), 'turn/end').length >= 1, '那一題收尾');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(fake.seen.some((request) => request.label)).toBe(false);
    expect(ofType(await logLines(home), 'turn/label-request')).toEqual([]);
    // 沒開就不收補標的件：沒有心跳，命令列拒絕。
    expect(await readdir(home)).not.toContain(LABEL_BACKFILL_DIR);
    expect(await labeling()).toBe(false);
    const err: string[] = [];
    const code = await runLabelBackfillCli({
      argv: ['--from', '2000-01-01', '--to', '2100-01-01'],
      env: { [HARNESS_HOME_ENV]: home },
      printer: { log: () => undefined, error: (line) => void err.push(line) },
    });
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('先用同一個 home 起 serve');
  }, 60_000);
});
