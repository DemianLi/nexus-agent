import { describe, expect, it } from 'vitest';

import { callFailureOf, McpCallFailure, mcpFailureResult } from './call-failure.js';
import type { McpFailureDetails, McpFailureKind } from './call-failure.js';

const resultOf = (kind: McpFailureKind, details: McpFailureDetails = {}) =>
  mcpFailureResult('my_assets', new McpCallFailure(kind, details)) as {
    ok: false;
    content: string;
    error: { code: string };
  };

describe('mcpFailureResult：第一行給使用者，帶錯誤碼', () => {
  it.each<[McpFailureKind, McpFailureDetails, string, string]>([
    [
      'unreachable',
      { waitedMs: 10_000 },
      '「my_assets」目前連不上，已試過重新連線。可以稍後再問一次。',
      'MCP_UNREACHABLE',
    ],
    [
      'unreachable',
      { waitedMs: 0 },
      '「my_assets」目前連不上。可以稍後再問一次。',
      'MCP_UNREACHABLE',
    ],
    ['unreachable', {}, '「my_assets」目前連不上。可以稍後再問一次。', 'MCP_UNREACHABLE'],
    [
      'interrupted',
      {},
      '「my_assets」連線中斷，這次可能已經執行。再試之前請先確認。',
      'MCP_INTERRUPTED',
    ],
    [
      'timeout',
      { limitMs: 60_000 },
      '「my_assets」超過 60 秒沒有完成，可能還在執行。再試之前請先確認。',
      'MCP_TIMEOUT',
    ],
    [
      'timeout',
      { limitMs: 1_500 },
      '「my_assets」超過 1.5 秒沒有完成，可能還在執行。再試之前請先確認。',
      'MCP_TIMEOUT',
    ],
    [
      'unusable',
      {},
      '「my_assets」已經執行完，但結果無法使用。再試之前請先確認。',
      'MCP_RESULT_UNUSABLE',
    ],
    ['tool_gone', {}, '「my_assets」已經沒有這個工具。', 'MCP_TOOL_GONE'],
    ['busy', {}, '「my_assets」目前太忙，這次沒有執行。可以稍後再問一次。', 'MCP_BUSY'],
    ['disabled', {}, '「my_assets」已由管理者停用。', 'MCP_DISABLED'],
  ])('%s %o', (kind, details, sentence, code) => {
    const result = resultOf(kind, details);
    expect(result.ok).toBe(false);
    expect(result.content.split('\n')[0]).toBe(sentence);
    expect(result.error.code).toBe(code);
  });

  it('給模型的：等了幾秒、有沒有可能執行過、什麼時候可以再叫', () => {
    const tried = resultOf('unreachable', { waitedMs: 9_960 }).content;
    expect(tried).toContain('was not executed');
    expect(tried).toContain('Reconnecting was tried for 10 s');
    expect(tried).toContain('the next time the user asks');
    expect(resultOf('unreachable').content).not.toContain('Reconnecting was tried');
    for (const kind of ['interrupted', 'timeout', 'unusable'] as const) {
      const text = resultOf(kind, { limitMs: 60_000 }).content;
      expect(text).not.toContain('not executed');
      expect(text).toContain('It was not retried');
    }
    expect(resultOf('interrupted', { detail: 'HTTP 503' }).content).toContain('Detail: HTTP 503');
  });
});

describe('callFailureOf：只看碼與狀態', () => {
  const classify = (error: unknown, sessionId?: string) =>
    callFailureOf(error, {
      sdk: { transport: { sessionId } },
      limitMs: 60_000,
      scrub: (text) => text.replaceAll('s3cret', '[redacted]'),
    });
  const coded = (fields: object, cause?: unknown) =>
    Object.assign(new Error('boom s3cret', { cause }), fields);

  it.each<[string, unknown, McpFailureKind | undefined]>([
    ['SDK 還沒連上', coded({ code: 'NOT_CONNECTED' }), 'unreachable'],
    ['SDK 連線關了', coded({ code: 'CONNECTION_CLOSED' }), 'interrupted'],
    ['逾時', coded({ code: 'REQUEST_TIMEOUT' }), 'timeout'],
    ['結果型別不對', coded({ code: 'INVALID_RESULT' }), 'unusable'],
    ['內容型別不對', coded({ code: 'CLIENT_HTTP_UNEXPECTED_CONTENT' }), 'unusable'],
    ['5xx', coded({ code: 'CLIENT_HTTP_NOT_IMPLEMENTED', status: 503 }), 'interrupted'],
    ['4xx', coded({ code: 'CLIENT_HTTP_NOT_IMPLEMENTED', status: 403 }), undefined],
    ['fetch 被拒', coded({}, coded({ code: 'ECONNREFUSED' })), 'unreachable'],
    ['fetch 解不了名字', coded({}, coded({ code: 'ENOTFOUND' })), 'unreachable'],
    ['fetch 連線逾時', coded({}, coded({ code: 'UND_ERR_CONNECT_TIMEOUT' })), 'unreachable'],
    ['fetch 的 TLS', coded({}, coded({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })), 'unreachable'],
    ['fetch 送出後斷線', coded({}, coded({ code: 'ECONNRESET' })), 'interrupted'],
    ['fetch 送出後斷線', coded({}, coded({ code: 'UND_ERR_SOCKET' })), 'interrupted'],
    ['server 的 JSON-RPC 錯誤', coded({ code: -32000 }), undefined],
    ['句子像斷線但沒有碼', new Error('Connection closed'), undefined],
  ])('%s', (_label, error, kind) => {
    expect(classify(error)?.kind).toBe(kind);
  });

  it('404 只有帶著 session 才是沒執行', () => {
    expect(classify(coded({ status: 404 }), 'sid')?.kind).toBe('unreachable');
    expect(classify(coded({ status: 404 }))).toBeUndefined();
  });

  it('細節遮過；本來就是的也再遮一次，其餘照舊', () => {
    expect(classify(coded({ code: 'NOT_CONNECTED' }))?.details).toEqual({
      limitMs: 60_000,
      detail: 'Error: boom [redacted]',
    });
    const own = new McpCallFailure('unreachable', { waitedMs: 5, detail: 's3cret' });
    expect(classify(own)).toMatchObject({
      kind: 'unreachable',
      details: { waitedMs: 5, detail: '[redacted]' },
    });
  });
});
