/**
 * 錯誤路徑的遮蔽：`toolCallOf`、`connectGeneration`、`openClient`
 * 各自把憑證值從拋出去的錯誤裡遮掉；沒有憑證的連線原樣。
 *
 * 逾時那一條是回歸釘：遮過的 `cause` 必須保留 `code`／`name`，連線層（`isRequestTimeout`）靠它們認逾時、才會探活。
 */

import type { Client, Tool } from '@modelcontextprotocol/client';
import type { ToolExec } from '@nexus/tools';
import { describe, expect, it } from 'vitest';
import { isRequestTimeout } from './call-failure.js';
import { connectGeneration, openClient } from './connection.js';
import { serverConfig } from './server-config.fixture.js';
import { createRedactor, NO_REDACTION } from './redact.js';
import { toolCallOf } from './tool-call.js';

/** 帶空白、`/`、`+`：原文、`encodeURIComponent`、form 編碼三種形式互不相同。 */
const SECRET = 'FAKE tok/en+0123456789';
const redactor = createRedactor([SECRET]);
/** form 編碼（空白寫成 `+`）：server 把值當表單欄位回顯時出現的形式。下面幾處把它放進錯誤與 server 回應的文字裡。 */
const FORM = encodeURIComponent(SECRET).replaceAll('%20', '+');

/** 原文與兩種編碼形式都不在。 */
const expectNoSecret = (text: string): void => {
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain(encodeURIComponent(SECRET));
  expect(text).not.toContain(encodeURIComponent(SECRET).replaceAll('%20', '+'));
};

const descriptor = { name: 'probe', inputSchema: { type: 'object' } } as Tool;
const exec = { callId: 'call_1', signal: undefined } as unknown as ToolExec;
const options = (r = redactor) => ({ elicitation: false, timeoutMs: 1000, redactor: r });

/** 只有 `callTool` 的假 client：`behave` 決定它回什麼或拋什麼。 */
function clientThat(behave: () => unknown): Client {
  return {
    getProtocolEra: () => 'legacy',
    callTool: () => Promise.resolve().then(behave),
  } as unknown as Client;
}

const caught = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe('toolCallOf：錯誤送出前遮掉憑證值', () => {
  it('SDK 拋的錯誤：訊息遮掉；cause 換成遮過的副本、保留 code，連線層仍認得逾時', async () => {
    const timeout = Object.assign(
      new Error(`timed out talking to ${SECRET} / ${encodeURIComponent(SECRET)} / ${FORM}`),
      {
        code: 'REQUEST_TIMEOUT',
      },
    );
    const call = toolCallOf(
      clientThat(() => {
        throw timeout;
      }),
      'srv',
      descriptor,
      options(),
    );
    const thrown = (await caught(call({}, exec))) as Error;
    expect(thrown.message).toContain('[redacted]');
    expectNoSecret(thrown.message);
    expectNoSecret((thrown.cause as Error).message);
    expect(thrown.cause).not.toBe(timeout);
    expect(isRequestTimeout(thrown)).toBe(true);
  });

  it('沒有憑證：cause 是原來那個 error', async () => {
    const original = new Error(`plain failure ${SECRET}`);
    const call = toolCallOf(
      clientThat(() => {
        throw original;
      }),
      'srv',
      descriptor,
      options(NO_REDACTION),
    );
    const thrown = (await caught(call({}, exec))) as Error;
    expect(thrown.cause).toBe(original);
  });

  it('isError 結果：文字遮掉', async () => {
    const call = toolCallOf(
      clientThat(() => ({
        isError: true,
        content: [{ type: 'text', text: `denied ${SECRET} ${FORM}` }],
      })),
      'srv',
      descriptor,
      options(),
    );
    const thrown = (await caught(call({}, exec))) as Error;
    expect(thrown.message).toBe('denied [redacted] [redacted]');
  });

  it('McpToolError 訊息帶 server 給的字串：遮掉、保留 class（isError 結果裡有認不得的內容類型）', async () => {
    const call = toolCallOf(
      clientThat(() => ({ isError: true, content: [{ type: SECRET }] })),
      'srv',
      descriptor,
      options(),
    );
    const thrown = (await caught(call({}, exec))) as Error;
    expect(thrown.name).toBe('McpToolError');
    expect(thrown.message).toContain('unexpected content type');
    expect(thrown.message).toContain('[redacted]');
    expectNoSecret(thrown.message);
  });

  it('參數驗不過（catch 路徑的 McpToolError，訊息帶 server 給的工具名）：遮掉、保留 class', async () => {
    const named = {
      name: `tool_${SECRET}`,
      inputSchema: { type: 'object', required: ['x'] },
    } as Tool;
    const call = toolCallOf(
      clientThat(() => ({ content: [] })),
      'srv',
      named,
      options(),
    );
    const thrown = (await caught(call({}, exec))) as Error;
    expect(thrown.name).toBe('McpToolError');
    expect(thrown.message).toContain('Invalid arguments for MCP tool');
    expect(thrown.message).toContain('[redacted]');
    expectNoSecret(thrown.message);
  });

  it('成功結果裡認不得的內容類型：已經執行、結果不能用，訊息同樣遮掉', async () => {
    const call = toolCallOf(
      clientThat(() => ({ content: [{ type: SECRET }] })),
      'srv',
      descriptor,
      options(),
    );
    const thrown = (await caught(call({}, exec))) as Error;
    expect(thrown).toMatchObject({ kind: 'unusable' });
    expect(thrown.message).toContain('[redacted]');
    expectNoSecret(thrown.message);
  });
});

const httpConfig = serverConfig({
  serverName: 'srv',
  connection: { transport: 'http', url: 'http://127.0.0.1:1/mcp' },
});

describe('connectGeneration／openClient：連線階段的錯誤遮掉憑證值', () => {
  it('tools/list 失敗：訊息與 cause 都遮掉', async () => {
    const failing = {
      getProtocolEra: () => 'legacy',
      getInstructions: () => undefined,
      onclose: undefined,
      listTools: () =>
        Promise.reject(
          new Error(`list refused for ${SECRET} / ${encodeURIComponent(SECRET)} / ${FORM}`),
        ),
    } as unknown as Client;
    const thrown = (await caught(
      connectGeneration(() => Promise.resolve(failing), httpConfig, false, redactor),
    )) as Error;
    expect(thrown.message).toContain('Failed to load tools');
    expect(thrown.message).toContain('[redacted]');
    expectNoSecret(thrown.message);
    expectNoSecret((thrown.cause as Error).message);
  });

  it('tools/list 失敗、沒有憑證：cause 是原來那個 error', async () => {
    const original = new Error('list refused');
    const failing = {
      getProtocolEra: () => 'legacy',
      getInstructions: () => undefined,
      listTools: () => Promise.reject(original),
    } as unknown as Client;
    const thrown = (await caught(
      connectGeneration(() => Promise.resolve(failing), httpConfig, false, NO_REDACTION),
    )) as Error;
    expect(thrown.cause).toBe(original);
  });

  it('stdio 連線失敗：訊息與 cause 都遮掉（指令路徑帶著憑證值）', async () => {
    const config = serverConfig({
      serverName: 'srv',
      connection: { transport: 'stdio', command: `/no/such/${SECRET}` },
    });
    const thrown = (await caught(
      openClient(config, new Map([['TOKEN', SECRET]]), () => {}, redactor),
    )) as Error;
    expect(thrown.message).toContain('Failed to connect to stdio server');
    expect(thrown.message).toContain('[redacted]');
    expectNoSecret(thrown.message);
    expectNoSecret((thrown.cause as Error).message);
  }, 30_000);

  it('stdio 連線失敗、沒有憑證：訊息不遮、cause 是原來那個 error（不是副本）', async () => {
    const config = serverConfig({
      serverName: 'srv',
      connection: { transport: 'stdio', command: `/no/such/${SECRET}` },
    });
    const thrown = (await caught(openClient(config, new Map(), () => {}, NO_REDACTION))) as Error;
    expect(thrown.message).toContain('Failed to connect to stdio server');
    expect(thrown.message).toContain(SECRET);
    expect(thrown.cause).toBeInstanceOf(Error);
    // 副本的 stack 從 `scrubbedCopy` 起；原來那個 error 不經過它。
    expect((thrown.cause as Error).stack).not.toContain('scrubbedCopy');
  }, 30_000);
});

describe('toolCallOf：呼叫的身分', () => {
  it('callId 交給 callTool 的選項；空字串（取不到）不帶（#4261）', async () => {
    const seen: object[] = [];
    const client = {
      getProtocolEra: () => 'legacy',
      callTool: (_params: unknown, sent: object) => {
        seen.push(sent);
        return Promise.resolve({ content: [] });
      },
    } as unknown as Client;
    const call = toolCallOf(client, 'srv', descriptor, options(NO_REDACTION));
    const agent = { kind: 'root' } as const;
    await call({}, { ...exec, threadId: 't', agent });
    await call({}, { ...exec, callId: '' });
    expect(seen[0]).toMatchObject({ caller: { callId: 'call_1', threadId: 't', agent } });
    expect(seen[0]).toMatchObject({ callId: 'call_1' });
    expect(seen[1]).not.toHaveProperty('callId');
  });
});

describe('反問超過輪數上限的錯誤', () => {
  it('工具名帶著憑證值：遮掉', async () => {
    const asking = {
      resultType: 'input_required',
      inputRequests: {
        auth: {
          method: 'elicitation/create',
          params: { mode: 'url', message: '請授權', url: 'https://example.test/a' },
        },
      },
    };
    let sent = 0;
    const client = {
      getProtocolEra: () => 'modern',
      // 50 次之後給結果：上限失效時這條是紅的，不會停不下來。
      callTool: () => Promise.resolve((sent += 1) > 50 ? { content: [] } : asking),
    } as unknown as Client;
    const call = toolCallOf(
      client,
      'srv',
      { ...descriptor, name: `probe-${SECRET}` },
      { ...options(), elicitation: true },
    );
    const thrown = (await caught(
      call({}, {
        ...exec,
        interrupt: () => Promise.resolve({ responses: { auth: { action: 'decline' } } }),
      } as ToolExec),
    )) as Error;
    expect(thrown.name).toBe('McpToolError');
    expect(thrown.message).toContain('[redacted]');
    expectNoSecret(thrown.message);
  });
});
