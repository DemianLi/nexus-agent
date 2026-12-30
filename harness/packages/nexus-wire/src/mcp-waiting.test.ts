import { describe, expect, it } from 'vitest';

import { MCP_WAITING_PROJECTION, MCP_WAITING_VERSION, mcpWaitingOf } from './mcp-waiting.js';

const read = (projection: object | undefined) =>
  mcpWaitingOf((projection === undefined ? {} : { [MCP_WAITING_PROJECTION]: projection }) as never);
const ok = { version: MCP_WAITING_VERSION, view: { servers: ['crm'] } };

describe('mcpWaitingOf', () => {
  it('讀得到', () => {
    expect(read(ok)).toEqual(['crm']);
  });

  it.each([
    ['沒有', undefined],
    ['拋過', { ...ok, failed: true }],
    ['版本不認得', { ...ok, version: MCP_WAITING_VERSION + 1 }],
    ['view 是 null', { ...ok, view: null }],
    ['view 是字串', { ...ok, view: 'crm' }],
    ['沒有 servers', { ...ok, view: {} }],
    ['servers 不是陣列', { ...ok, view: { servers: 'crm' } }],
    ['有一格不是字串', { ...ok, view: { servers: ['crm', 1] } }],
  ])('%s是空的', (_label, projection) => {
    expect(read(projection)).toEqual([]);
  });
});
