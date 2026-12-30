import { MCP_WAITING_PROJECTION, MCP_WAITING_VERSION } from '@nexus/wire';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { McpWaitingLine } from './mcp-waiting-line';

afterEach(cleanup);

const projections = (...servers: string[]) => ({
  [MCP_WAITING_PROJECTION]: { version: MCP_WAITING_VERSION, view: { servers } },
});

describe('McpWaitingLine（#4641）', () => {
  it.each([
    [['assets'], '「assets」還沒連上，再問一次會重新嘗試。'],
    [['assets', 'crm'], '「assets」、「crm」還沒連上，再問一次會重新嘗試。'],
  ])('%j 寫成一行，是有名稱的群組、不自動念', (servers, text) => {
    render(<McpWaitingLine projections={projections(...servers)} />);
    const group = screen.getByRole('group', { name: text });
    expect(group.textContent).toBe(text);
    expect(group.closest('[aria-live]')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('32 字的長名整個寫出來、能換行', () => {
    const name = 'a'.repeat(32);
    render(<McpWaitingLine projections={projections(name)} />);
    const text = screen.getByText(`「${name}」還沒連上，再問一次會重新嘗試。`);
    expect(text.className).toContain('wrap-anywhere');
    expect(text.className).not.toContain('truncate');
  });

  it.each([
    ['清單是空的', projections()],
    ['沒有這個投影（舊對話、single）', {}],
  ])('%s就不畫', (_label, value) => {
    const { container } = render(<McpWaitingLine projections={value} />);
    expect(container.childElementCount).toBe(0);
  });
});
