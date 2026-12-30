import { MCP_WAITING_PROJECTION, MCP_WAITING_VERSION } from '@nexus/wire';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from '@/app/App';
import { fakeClient } from '@/test/app-harness.fixture';
import { Script } from '@/test/conversation-frames';

afterEach(cleanup);

describe('主畫面的「還沒連上」那一行（#4641）', () => {
  it('在輸入框上方、對話流外面', async () => {
    const script = new Script();
    const fake = fakeClient([
      script.projection(MCP_WAITING_PROJECTION, MCP_WAITING_VERSION, { servers: ['assets'] }),
    ]);
    render(<App client={fake.client} />);
    const line = await screen.findByTestId('mcp-waiting-line');
    const box = screen.getByLabelText('要說的話');
    expect(line.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(line.closest('[data-slot="scroll-area-viewport"], [role="log"]')).toBeNull();
  });
});
