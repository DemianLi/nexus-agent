import { describe, expect, it } from 'vitest';

import {
  credentialValuesIn,
  redactReport,
  renderFailureReport,
  REPORT_TAIL_CHARS,
} from './per-thread-failure-report.fixture.js';

describe('per-thread 失敗時印的內容', () => {
  it('手上知道的值不管長什麼樣都遮，網址編碼過的也遮', () => {
    expect(redactReport('a=pa ss/1; b=pa%20ss%2F1', ['pa ss/1'])).toBe(
      'a=[redacted]; b=[redacted]',
    );
  });

  it.each([
    ['nvapi- 開頭', '用 nvapi-Ab_9-x 連', '用 [redacted] 連'],
    ['sk- 開頭', 'key sk-abc123。', 'key [redacted]。'],
    ['Bearer', 'authorization: Bearer abc.def', 'authorization: Bearer [redacted]'],
    ['Basic', 'Basic dXNlcg==', 'Basic [redacted]'],
    ['網址裡的帳密', 'http://me:pw@host/x', 'http://[redacted]@host/x'],
    ['網址的 query', 'http://host/mcp?token=abc&x=1', 'http://host/mcp?token=[redacted]&x=1'],
    ['JSON 欄位', '{"password":"abc","x":1}', '{"password":"[redacted]","x":1}'],
    ['名字帶前綴的環境變數', 'NVIDIA_API_KEY=abc 起動', 'NVIDIA_API_KEY=[redacted] 起動'],
    ['secret 欄位', 'client_secret=abc', 'client_secret=[redacted]'],
    ['沒有 Bearer 的 authorization', 'authorization: abc', 'authorization: [redacted]'],
    ['cookie 標頭', 'cookie: abc=def', 'cookie: [redacted]'],
  ])('不知道的值照形狀遮：%s', (_, text, expected) => {
    expect(redactReport(text, [])).toBe(expected);
  });

  it('查 stalled 要看的那幾行原樣留著', () => {
    const lines = [
      '[nexus-supervisor] 對話行程 4242 起了 30000 ms 還沒 ready，殺掉',
      '[nexus-supervisor] 對話行程 4242 已經 15000 ms 沒有回報（壓住時停住的時間不算），殺掉',
      '{"role":"conversation","thread":"thread-lag-2","pid":4242,"cause":"stalled","signal":9}',
      '[對話 4242] maxTokens: 4096, tokens=12',
    ].join('\n');
    expect(redactReport(lines, ['serve-test-password-0001'])).toBe(lines);
  });

  it('先遮再截：憑證跨在截斷點上也不留半截', () => {
    const secret = 'known-secret-value';
    const tail = 'x'.repeat(REPORT_TAIL_CHARS - 6);
    const report = renderFailureReport({ logs: [secret + tail], audits: [], secrets: [secret] });
    expect(report).toContain(tail);
    expect(report).not.toContain('[redacted]');
    expect(report).not.toContain('value');
  });

  it('每台一段日誌、每個 home 一份稽核檔；沒有稽核檔就寫沒有', () => {
    const report = renderFailureReport({
      logs: ['第一份日誌', '第二份日誌'],
      audits: [undefined],
      secrets: [],
    });
    expect(report.split('\n')).toEqual([
      '── 第 1 台 serve 的日誌尾段 ──',
      '第一份日誌',
      '── 第 2 台 serve 的日誌尾段 ──',
      '第二份日誌',
      '── 監督行程的稽核檔 ──',
      '（沒有這個檔）',
    ]);
  });

  it.each([
    [
      'refs 的每個值',
      'version: 1\nrefs:\n  A: one-value\n  B: "two value"\n',
      ['one-value', 'two value'],
    ],
    ['沒有 refs', 'version: 1\n', []],
    ['空的', '', []],
    [
      '解不開的：每行冒號後面的字',
      'refs:\n  A: one-value\n  B: [broken\n',
      ['one-value', '[broken'],
    ],
  ])('憑證檔：%s', (_, text, expected) => {
    expect(credentialValuesIn(text)).toEqual(expected);
  });
});
