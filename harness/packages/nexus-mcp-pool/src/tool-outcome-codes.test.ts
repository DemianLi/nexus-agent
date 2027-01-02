import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { MCP_FAILURE_CODES } from './call-failure.js';

it('組合行程算結果不明用的碼表列了每一個 MCP_FAILURE_CODES', () => {
  const table = JSON.parse(
    readFileSync(
      new URL('../../../native/sandbox-spawner/session-log-outcome-codes.json', import.meta.url),
      'utf8',
    ),
  ) as Record<string, readonly string[]>;
  expect(Object.values(table).flat()).toEqual(
    expect.arrayContaining(Object.values(MCP_FAILURE_CODES)),
  );
});
