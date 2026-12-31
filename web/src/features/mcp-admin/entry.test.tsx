import type { McpConnection, McpServerState } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { badgeVariants } from '@/components/ui/badge';
import { FAILURE_TEXT, MCP_ADMIN_COPY } from '@/features/mcp-admin/copy';
import { McpAdminDialog, useMcpAdminAccess } from '@/features/mcp-admin/entry';
import { cn } from '@/lib/utils';
import { axeViolations } from '@/test/axe';

type Fetch = typeof globalThis.fetch;

const connected = (label: string): McpConnection => ({
  label,
  status: 'connected',
  attempt: null,
  maxAttempts: 5,
});

interface Call {
  readonly path: string;
  readonly method: string;
  readonly contentType: string | null;
  readonly body: unknown;
}

function fakeServe(
  options: {
    head?: number;
    servers?: McpServerState[];
    post?: (server: string, action: string) => Response | undefined;
    get?: () => Response | Promise<Response> | undefined;
  } = {},
) {
  const servers: McpServerState[] = options.servers ?? [
    { name: 'docs', connections: [connected('docs#1')] },
    { name: 'tickets', connections: [] },
  ];
  const calls: Call[] = [];
  const fetch: Fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    calls.push({
      path,
      method,
      contentType: new Headers(init?.headers).get('content-type'),
      body: init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown),
    });
    if (path !== 'admin/mcp-servers') return new Response('x', { status: 404 });
    if (method === 'HEAD') return new Response(null, { status: options.head ?? 204 });
    if (method === 'GET') return options.get?.() ?? Response.json({ servers });
    const { server, action } = JSON.parse(String(init?.body)) as {
      server: string;
      action: 'reconnect' | 'disable' | 'enable';
    };
    const custom = options.post?.(server, action);
    if (custom !== undefined) return custom;
    const index = servers.findIndex((candidate) => candidate.name === server);
    const target = servers[index]!;
    const status = action === 'disable' ? 'disabled' : 'connected';
    servers[index] = {
      name: server,
      connections: target.connections.map((connection) => ({ ...connection, status })),
    };
    return Response.json(servers[index]);
  };
  return { fetch, calls, servers };
}

function Header({
  fetch,
  onSignedOut = () => undefined,
}: {
  fetch: Fetch;
  onSignedOut?: () => void;
}) {
  const allowed = useMcpAdminAccess(fetch);
  const [open, setOpen] = useState(false);
  return (
    <header>
      {allowed && (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            {MCP_ADMIN_COPY.open}
          </button>
          <McpAdminDialog
            open={open}
            onOpenChange={setOpen}
            fetch={fetch}
            onSignedOut={onSignedOut}
          />
        </>
      )}
      <button type="button">主題</button>
    </header>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(serve: ReturnType<typeof fakeServe>, onSignedOut?: () => void) {
  render(<Header fetch={serve.fetch} {...(onSignedOut ? { onSignedOut } : {})} />);
  fireEvent.click(await screen.findByRole('button', { name: MCP_ADMIN_COPY.open }));
  return screen.findByRole('dialog', { name: MCP_ADMIN_COPY.title });
}

function rowOf(name: string): HTMLElement {
  const list = screen.getByRole('list', { name: MCP_ADMIN_COPY.list });
  const row = within(list)
    .getAllByRole('listitem')
    .find((item) => item.querySelector('p')?.textContent === name);
  if (row === undefined) throw new Error(`清單上沒有 ${name}`);
  return row;
}

function actionButtons(): string[] {
  const list = screen.getByRole('list', { name: MCP_ADMIN_COPY.list });
  return within(list)
    .queryAllByRole('button')
    .map((button) => button.getAttribute('aria-label') ?? '');
}

/** 按不動，但焦點留得住：`aria-disabled`，不是原生 `disabled`。 */
function isBlocked(name: string): boolean {
  const button = screen.getByRole<HTMLButtonElement>('button', { name });
  expect(button.disabled).toBe(false);
  return button.getAttribute('aria-disabled') === 'true';
}

describe('入口：看不看得到照 serve 的 HEAD', () => {
  it('developer-admin（204）才畫入口；載入時只送 HEAD，不讀狀態', async () => {
    const serve = fakeServe();
    render(<Header fetch={serve.fetch} />);
    expect(await screen.findByRole('button', { name: MCP_ADMIN_COPY.open })).toBeTruthy();
    expect(serve.calls).toEqual([
      {
        path: 'admin/mcp-servers',
        method: 'HEAD',
        contentType: 'application/json',
        body: undefined,
      },
    ]);
  });

  async function hiddenFor(head: number) {
    const serve = fakeServe({ head });
    render(<Header fetch={serve.fetch} />);
    await waitFor(() => expect(serve.calls).toHaveLength(1));
    await act(async () => undefined);
    expect(screen.queryByRole('button', { name: MCP_ADMIN_COPY.open })).toBeNull();
  }

  it('其他角色（403）：不畫入口', () => hiddenFor(403));

  it('single（409）：不畫入口', () => hiddenFor(409));

  it('連不上伺服器：不畫入口', async () => {
    render(<Header fetch={() => Promise.reject(new TypeError('network'))} />);
    await act(async () => undefined);
    expect(screen.queryByRole('button', { name: MCP_ADMIN_COPY.open })).toBeNull();
  });
});

describe('清單', () => {
  it('打開才讀；每台一列，還沒連線的沒有操作鈕', async () => {
    const serve = fakeServe();
    const dialog = await open(serve);
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    expect(serve.calls.map((call) => call.method)).toEqual(['HEAD', 'GET']);
    expect(within(rowOf('docs')).getByText('已連線')).toBeTruthy();
    expect(within(rowOf('tickets')).getByText(MCP_ADMIN_COPY.notConnected)).toBeTruthy();
    expect(actionButtons()).toEqual(['重連 docs', '停用 docs']);
  });

  it('重連中帶第幾次；全部停用了只有啟用', async () => {
    const serve = fakeServe({
      servers: [
        {
          name: 'docs',
          connections: [{ label: 'docs#1', status: 'reconnecting', attempt: 2, maxAttempts: 5 }],
        },
        {
          name: 'tickets',
          connections: [{ ...connected('tickets#1'), status: 'disabled' }],
        },
      ],
    });
    const dialog = await open(serve);
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    expect(within(rowOf('docs')).getByText('重連中（第 2／5 次）')).toBeTruthy();
    expect(actionButtons()).toEqual(['重連 docs', '停用 docs', '啟用 tickets']);
  });

  it('讀不到：說原因、可以重試', async () => {
    let fail = true;
    const serve = fakeServe({
      get: () =>
        fail
          ? Response.json({ error: 'unavailable', message: '連不上宿主：x' }, { status: 503 })
          : undefined,
    });
    const dialog = await open(serve);
    expect(await within(dialog).findByText('連不上宿主：x')).toBeTruthy();
    fail = false;
    fireEvent.click(within(dialog).getByRole('button', { name: MCP_ADMIN_COPY.retry }));
    expect(await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list })).toBeTruthy();
  });
});

describe('清單的細節', () => {
  it('讀取中先說一聲，讀到就收起來', async () => {
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const serve = fakeServe({
      get: () => gate.then(() => Response.json({ servers: [] })),
    });
    const dialog = await open(serve);
    await waitFor(() => expect(serve.calls.at(-1)?.method).toBe('GET'));
    expect(within(dialog).getByText(MCP_ADMIN_COPY.loading)).toBeTruthy();
    release();
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    expect(within(dialog).queryByText(MCP_ADMIN_COPY.loading)).toBeNull();
    expect(within(dialog).queryByRole('button', { name: MCP_ADMIN_COPY.retry })).toBeNull();
  });

  async function unreadable(body: unknown) {
    const dialog = await open(fakeServe({ get: () => Response.json(body) }));
    expect(await within(dialog).findByText(FAILURE_TEXT.failed)).toBeTruthy();
    expect(within(dialog).queryByRole('list', { name: MCP_ADMIN_COPY.list })).toBeNull();
  }

  it('清單的 servers 不是陣列：說讀不到', () => unreadable({ servers: 'docs' }));

  it('清單有一台少了 connections：說讀不到', () => unreadable({ servers: [{ name: 'docs' }] }));

  it('清單有一台少了 name：說讀不到', () => unreadable({ servers: [{ connections: [] }] }));

  it('清單只有一台不對也算讀不到', () =>
    unreadable({ servers: [{ name: 'docs', connections: [] }, { name: 'x' }] }));

  it('已連線的 Badge 用 outline、其他用 secondary；同一台有好幾份才帶標籤', async () => {
    const serve = fakeServe({
      servers: [
        {
          name: 'docs',
          connections: [
            connected('docs#1'),
            { label: 'docs#2', status: 'reconnecting', attempt: 2, maxAttempts: 5 },
          ],
        },
        { name: 'wiki', connections: [connected('wiki#1')] },
      ],
    });
    const dialog = await open(serve);
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    const live = within(rowOf('docs')).getByText('已連線');
    const retrying = within(rowOf('docs')).getByText(/^重連中/);
    expect(live.className).toBe(cn(badgeVariants({ variant: 'outline' })));
    expect(retrying.className).toBe(cn(badgeVariants({ variant: 'secondary' })));
    expect([live.title, retrying.title]).toEqual(['docs#1', 'docs#2']);
    expect(within(rowOf('wiki')).getByText('已連線').hasAttribute('title')).toBe(false);
  });

  it('還沒連線的那一列只有名字與狀態，沒有放按鈕的格子', async () => {
    const dialog = await open(fakeServe());
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    expect(rowOf('tickets').children).toHaveLength(1);
    expect(rowOf('docs').children).toHaveLength(2);
  });
});

describe('操作', () => {
  it('做成了 alert 是空的', async () => {
    const serve = fakeServe();
    const dialog = await open(serve);
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    fireEvent.click(within(dialog).getByRole('button', { name: '停用 docs' }));
    await waitFor(() => expect(actionButtons()).toEqual(['啟用 docs']));
    expect(within(dialog).getByRole('alert').textContent).toBe('');
  });

  it('還沒回來之前再按，不再送', async () => {
    const serve = fakeServe();
    const dialog = await open(serve);
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    const button = within(dialog).getByRole('button', { name: '重連 docs' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(serve.calls.at(-1)?.method).toBe('GET'));
    expect(serve.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  async function alertAfterDisable(status: number, body: unknown, text: string) {
    const serve = fakeServe({ post: () => Response.json(body, { status }) });
    const dialog = await open(serve);
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    fireEvent.click(within(dialog).getByRole('button', { name: '停用 docs' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe(text));
  }

  it('不是宿主的錯，帶了 message 也用通用的那句', () =>
    alertAfterDisable(403, { error: 'forbidden', message: 'x' }, FAILURE_TEXT.forbidden));

  it('宿主拒絕但沒帶原因：用通用的那句', () =>
    alertAfterDisable(409, { error: 'refused' }, FAILURE_TEXT.refused));

  it('連不上宿主，帶原因：用宿主的原因', () =>
    alertAfterDisable(503, { error: 'unavailable', message: '連不上宿主：y' }, '連不上宿主：y'));

  it('認不得的錯碼、認不得的狀態碼：說失敗', () =>
    alertAfterDisable(500, { error: 'boom' }, FAILURE_TEXT.failed));

  it('錯誤碼認不得時照狀態碼（403 沒有本文）', () =>
    alertAfterDisable(403, null, FAILURE_TEXT.forbidden));

  it('連不上伺服器：說離線', async () => {
    const serve = fakeServe();
    const fetch: Fetch = (input, init) =>
      init?.method === 'POST' ? Promise.reject(new TypeError('offline')) : serve.fetch(input, init);
    const dialog = await open({ ...serve, fetch });
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    fireEvent.click(within(dialog).getByRole('button', { name: '停用 docs' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe(FAILURE_TEXT.offline),
    );
  });

  it('停用送 POST、做完重讀；啟用之後回到重連與停用', async () => {
    const serve = fakeServe();
    const dialog = await open(serve);
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    fireEvent.click(within(dialog).getByRole('button', { name: '停用 docs' }));
    await waitFor(() => expect(actionButtons()).toEqual(['啟用 docs']));
    expect(serve.calls.slice(2)).toEqual([
      {
        path: 'admin/mcp-servers',
        method: 'POST',
        contentType: 'application/json',
        body: { server: 'docs', action: 'disable' },
      },
      {
        path: 'admin/mcp-servers',
        method: 'GET',
        contentType: 'application/json',
        body: undefined,
      },
    ]);
    expect(within(rowOf('docs')).getByText('已停用')).toBeTruthy();
    await waitFor(() => expect(isBlocked('啟用 docs')).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: '啟用 docs' }));
    await waitFor(() => expect(actionButtons()).toEqual(['重連 docs', '停用 docs']));
  });

  it('宿主拒絕：alert 寫宿主的原因，照樣重讀', async () => {
    const serve = fakeServe({
      post: () =>
        Response.json({ error: 'refused', message: '池裡沒有叫 docs 的連線' }, { status: 409 }),
    });
    const dialog = await open(serve);
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    fireEvent.click(within(dialog).getByRole('button', { name: '重連 docs' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe('池裡沒有叫 docs 的連線'),
    );
    await waitFor(() => expect(serve.calls.at(-1)?.method).toBe('GET'));
  });

  it('清單上沒有了（404）：說一聲並重讀', async () => {
    const serve = fakeServe({
      post: () => Response.json({ error: 'server_not_found' }, { status: 404 }),
    });
    const dialog = await open(serve);
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    fireEvent.click(within(dialog).getByRole('button', { name: '停用 docs' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe(FAILURE_TEXT['not-found']),
    );
  });

  it('讀清單回 401：走登入失效，不寫錯誤', async () => {
    const onSignedOut = vi.fn();
    const dialog = await open(
      fakeServe({ get: () => new Response('x', { status: 401 }) }),
      onSignedOut,
    );
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
    expect(within(dialog).queryByRole('button', { name: MCP_ADMIN_COPY.retry })).toBeNull();
  });

  it('操作回 401：走登入失效，不寫錯誤', async () => {
    const onSignedOut = vi.fn();
    const dialog = await open(
      fakeServe({ post: () => new Response('x', { status: 401 }) }),
      onSignedOut,
    );
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    fireEvent.click(within(dialog).getByRole('button', { name: '停用 docs' }));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
    expect(within(dialog).getByRole('alert').textContent).toBe('');
  });
});

describe('無障礙', () => {
  it('對話框沒有 axe 違規', async () => {
    const dialog = await open(fakeServe());
    await within(dialog).findByRole('list', { name: MCP_ADMIN_COPY.list });
    expect(await axeViolations(dialog)).toEqual([]);
  });
});
