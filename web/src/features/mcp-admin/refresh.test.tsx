import type { McpConnection, McpServerState } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Fetch } from '@/features/mcp-admin/api';
import { FAILURE_TEXT, MCP_ADMIN_COPY } from '@/features/mcp-admin/copy';
import { McpAdminPanel } from '@/features/mcp-admin/panel';
import { REFRESH_MS, REQUEST_LIMIT_MS, SETTLE_MS } from '@/features/mcp-admin/use-mcp-servers';

/** 當地時間 2027/01/01 14:03:20。 */
const START = new Date(2027, 0, 1, 14, 3, 20).getTime();

const conn = (extra: Partial<McpConnection> = {}): McpConnection => ({
  label: 'mcp-client(docs)',
  status: 'connected',
  attempt: null,
  maxAttempts: 10,
  ...extra,
});
const docs = (...connections: McpConnection[]): McpServerState[] => [{ name: 'docs', connections }];
const refused = { code: 'refused', at: START - 1000 };

/** 每個請求都掛著，由測試決定什麼時候回什麼。`stubborn` 的不理會取消。 */
function heldServe({ stubborn = false } = {}) {
  const open: {
    method: string;
    body: unknown;
    signal: AbortSignal;
    answer: (response: Response) => Promise<void>;
  }[] = [];
  const fetch: Fetch = (_, init) =>
    new Promise((resolve, reject) => {
      const signal = init?.signal as AbortSignal;
      open.push({
        method: init?.method ?? 'GET',
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        signal,
        answer: (response) =>
          act(async () => {
            resolve(response);
            await vi.advanceTimersByTimeAsync(0);
          }),
      });
      if (!stubborn) {
        signal.addEventListener('abort', () => reject(new DOMException('x', 'AbortError')));
      }
    });
  const last = () => open.at(-1)!;
  return {
    fetch,
    open,
    last,
    list: (servers: McpServerState[]) => last().answer(Response.json({ servers })),
  };
}

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function hide(hidden: boolean): Promise<void> {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  return act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });
}

function mount(serve: { fetch: Fetch }) {
  const onSignedOut = vi.fn();
  const view = render(<McpAdminPanel fetch={serve.fetch} onSignedOut={onSignedOut} />);
  return { ...view, onSignedOut };
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const blocked = (name: string) => button(name).getAttribute('aria-disabled') === 'true';
const press = (name: string) => act(async () => void fireEvent.click(button(name)));
const alertText = () => screen.getByRole('alert').textContent;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('自動更新', () => {
  it('上一次回來之後隔 5 秒才再讀，不重疊；讀到就換上', async () => {
    const serve = heldServe();
    mount(serve);
    await wait(REFRESH_MS + 1000);
    expect(serve.open).toHaveLength(1);
    await serve.list(docs(conn()));
    await wait(REFRESH_MS - 1);
    expect(serve.open).toHaveLength(1);
    await wait(1);
    expect(serve.open.map(({ method }) => method)).toEqual(['GET', 'GET']);
    await serve.list(docs(conn({ status: 'gave-up', retry: 'scheduled', failure: refused })));
    expect(screen.getByText('連不上，仍在定時重試')).toBeTruthy();
    await wait(REFRESH_MS);
    await serve.list(docs(conn()));
    expect(screen.queryByText(/上次失敗/)).toBeNull();
  });

  it('關掉就停，還沒回來的也取消', async () => {
    const serve = heldServe();
    const { unmount } = mount(serve);
    await serve.list(docs(conn()));
    await wait(REFRESH_MS);
    unmount();
    expect(serve.last().signal.aborted).toBe(true);
    await wait(60_000);
    await hide(false);
    expect(serve.open).toHaveLength(2);
  });

  it('分頁在背景就停，切回來馬上讀一次', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list(docs(conn()));
    await wait(REFRESH_MS);
    await hide(true);
    expect(serve.last().signal.aborted).toBe(true);
    expect(screen.queryByText(/更新失敗/)).toBeNull();
    await wait(60_000);
    expect(serve.open).toHaveLength(2);
    await hide(false);
    expect(serve.open).toHaveLength(3);
    await serve.list(docs(conn({ status: 'disabled' })));
    expect(screen.getByText('已停用')).toBeTruthy();
    expect(screen.queryByText(/更新失敗/)).toBeNull();
  });

  it('更新失敗：清單留著，寫是什麼時候的；成功就拿掉', async () => {
    const serve = heldServe();
    mount(serve);
    await wait(7000);
    await serve.list(docs(conn()));
    await wait(REFRESH_MS);
    await serve.last().answer(Response.json({ error: 'unavailable' }, { status: 503 }));
    expect(screen.getByText('更新失敗，以下是 14:03:27 的狀態')).toBeTruthy();
    expect(screen.getByText('已連線')).toBeTruthy();
    expect(alertText()).toBe('');
    await wait(REFRESH_MS);
    await wait(REQUEST_LIMIT_MS);
    expect(screen.getByText('更新失敗，以下是 14:03:27 的狀態')).toBeTruthy();
    await wait(REFRESH_MS);
    await serve.list(docs(conn()));
    expect(screen.queryByText(/更新失敗/)).toBeNull();
  });

  it('第一次就等滿 10 秒：說沒有回應，之後照樣再讀', async () => {
    const serve = heldServe({ stubborn: true });
    mount(serve);
    await wait(REQUEST_LIMIT_MS - 1);
    expect(screen.getByText(MCP_ADMIN_COPY.loading)).toBeTruthy();
    await wait(1);
    expect(screen.getByText(FAILURE_TEXT.timeout)).toBeTruthy();
    await wait(REFRESH_MS);
    await serve.list(docs(conn()));
    expect(screen.getByText('已連線')).toBeTruthy();
  });

  it('更新回 401：走登入失效，不再讀', async () => {
    const serve = heldServe();
    const { onSignedOut } = mount(serve);
    await serve.list(docs(conn()));
    await wait(REFRESH_MS);
    await serve.last().answer(new Response('x', { status: 401 }));
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    await wait(60_000);
    await hide(false);
    expect(serve.open).toHaveLength(2);
    expect(screen.queryByText(/更新失敗/)).toBeNull();
  });
});

describe('動作與自動更新', () => {
  it('更新還沒回來時按停用：舊的回應晚到也不算', async () => {
    const serve = heldServe({ stubborn: true });
    mount(serve);
    await serve.list(docs(conn()));
    await wait(REFRESH_MS);
    const old = serve.last();
    await press('停用 docs');
    expect(serve.last().body).toEqual({ server: 'docs', action: 'disable' });
    const post = serve.last();
    expect(screen.queryByText(/更新失敗/)).toBeNull();
    await old.answer(Response.json({ servers: docs(conn()) }));
    await post.answer(Response.json(docs(conn({ status: 'disabled' }))[0]));
    await serve.list(docs(conn({ status: 'disabled' })));
    expect(screen.getByText('已停用')).toBeTruthy();
    expect(serve.open.map(({ method }) => method)).toEqual(['GET', 'GET', 'POST', 'GET']);
  });

  it('到重讀完為止不收第二個動作，也不自動更新', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list(docs(conn()));
    await press('重連 docs');
    await wait(REFRESH_MS + 1);
    await press('停用 docs');
    expect(serve.open).toHaveLength(2);
    await serve.last().answer(Response.json(docs(conn())[0]));
    await press('停用 docs');
    expect(serve.open.map(({ method }) => method)).toEqual(['GET', 'POST', 'GET']);
    expect(blocked('停用 docs')).toBe(true);
    await serve.list(docs(conn()));
    await wait(SETTLE_MS);
    await press('停用 docs');
    expect(serve.last().body).toEqual({ server: 'docs', action: 'disable' });
  });

  it('宿主一直不回應：10 秒後說不確定、放開按鈕，更新繼續並寫出失敗', async () => {
    const serve = heldServe({ stubborn: true });
    mount(serve);
    await serve.list(docs(conn()));
    await press('停用 docs');
    await wait(REQUEST_LIMIT_MS - 1);
    expect(alertText()).toBe('');
    await wait(1);
    expect(alertText()).toBe(MCP_ADMIN_COPY.uncertain);
    expect(serve.last().method).toBe('GET');
    await wait(SETTLE_MS);
    expect(blocked('停用 docs')).toBe(false);
    await wait(REQUEST_LIMIT_MS);
    expect(screen.getByText('更新失敗，以下是 14:03:20 的狀態')).toBeTruthy();
    await wait(REFRESH_MS);
    await serve.list(docs(conn({ status: 'disabled' })));
    expect(screen.getByText('已停用')).toBeTruthy();
    expect(alertText()).toBe(MCP_ADMIN_COPY.uncertain);
  });

  it('做成了但重讀等滿 10 秒：也說不確定，放開按鈕', async () => {
    const serve = heldServe({ stubborn: true });
    mount(serve);
    await serve.list(docs(conn()));
    await press('停用 docs');
    await serve.last().answer(Response.json(docs(conn())[0]));
    await wait(REQUEST_LIMIT_MS);
    expect(alertText()).toBe(MCP_ADMIN_COPY.uncertain);
    await wait(SETTLE_MS);
    expect(blocked('停用 docs')).toBe(false);
  });

  it('動作被拒：錯誤那行推開清單，做完後 500 毫秒內不收', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list(docs(conn()));
    await press('停用 docs');
    await serve.last().answer(Response.json({ error: 'refused', message: 'x' }, { status: 409 }));
    await serve.list(docs(conn()));
    await wait(SETTLE_MS - 1);
    expect(blocked('停用 docs')).toBe(true);
    await wait(1);
    expect(blocked('停用 docs')).toBe(false);
  });

  it('動作被拒、重讀又等滿 10 秒：留著被拒的原因', async () => {
    const serve = heldServe({ stubborn: true });
    mount(serve);
    await serve.list(docs(conn()));
    await press('停用 docs');
    await serve.last().answer(Response.json({ error: 'refused', message: 'x' }, { status: 409 }));
    await wait(REQUEST_LIMIT_MS);
    expect(alertText()).toBe('x');
  });

  it('動作的錯誤不被自動更新洗掉，成功失敗都一樣；下一個動作才清', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list(docs(conn()));
    await press('重連 docs');
    await serve
      .last()
      .answer(Response.json({ error: 'refused', message: '池在收' }, { status: 409 }));
    await serve.list(docs(conn()));
    await wait(REFRESH_MS);
    await serve.last().answer(new Response('x', { status: 500 }));
    expect(alertText()).toBe('池在收');
    await wait(REFRESH_MS);
    await serve.list(docs(conn()));
    expect(alertText()).toBe('池在收');
    await wait(SETTLE_MS);
    await press('重連 docs');
    expect(alertText()).toBe('');
  });

  it('同一瞬間按兩下，只送一次', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list(docs(conn()));
    await act(async () => {
      button('重連 docs').click();
      button('重連 docs').click();
    });
    expect(serve.open.map(({ method }) => method)).toEqual(['GET', 'POST']);
  });

  it('重讀途中切回來不另外再讀；切到背景就取消重讀、放開鈕', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list(docs(conn()));
    await press('重連 docs');
    await serve.last().answer(Response.json(docs(conn())[0]));
    await hide(false);
    expect(serve.open.map(({ method }) => method)).toEqual(['GET', 'POST', 'GET']);
    await hide(true);
    expect(serve.last().signal.aborted).toBe(true);
    await wait(SETTLE_MS);
    expect(blocked('重連 docs')).toBe(false);
  });

  it('動作途中切到背景：不重讀、鈕放開；切回來才讀', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list(docs(conn()));
    await press('重連 docs');
    await hide(true);
    await serve.last().answer(Response.json(docs(conn())[0]));
    await wait(60_000);
    expect(serve.open.map(({ method }) => method)).toEqual(['GET', 'POST']);
    expect(blocked('重連 docs')).toBe(false);
    await hide(false);
    expect(serve.open).toHaveLength(3);
  });
});

describe('鈕在游標底下換掉', () => {
  async function refreshTo(serve: ReturnType<typeof heldServe>, servers: McpServerState[]) {
    await wait(REFRESH_MS);
    await serve.list(servers);
  }

  it('重連換成啟用：500 毫秒內按下去不送，焦點接到同一列的第一顆鈕', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list(docs(conn()));
    button('重連 docs').focus();
    await refreshTo(serve, docs(conn({ status: 'disabled' })));
    expect(document.activeElement).toBe(button('啟用 docs'));
    expect(button('啟用 docs').disabled).toBe(false);
    await wait(SETTLE_MS - 1);
    await press('啟用 docs');
    expect(serve.open).toHaveLength(2);
    await wait(1);
    await press('啟用 docs');
    expect(serve.last().body).toEqual({ server: 'docs', action: 'enable' });
  });

  it('上面多了一行字，鈕往下移：也不收', async () => {
    const serve = heldServe();
    mount(serve);
    const other = { name: 'wiki', connections: [conn()] };
    await serve.list([...docs(conn()), other]);
    await refreshTo(serve, [
      ...docs(conn({ status: 'reconnecting', attempt: 1, failure: refused })),
      other,
    ]);
    expect(blocked('停用 wiki')).toBe(true);
  });

  it('「更新失敗」那行出現與消失：也不收', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list(docs(conn()));
    await wait(REFRESH_MS);
    await serve.last().answer(new Response('x', { status: 500 }));
    expect(blocked('停用 docs')).toBe(true);
    await refreshTo(serve, docs(conn()));
    expect(blocked('停用 docs')).toBe(true);
  });

  it.each([
    ['原因換了一種', { code: 'closed', at: 1 }],
    ['狀態碼換了', { code: 'http', httpStatus: 503, at: 1 }],
  ])('%s：字變長會換行，也不收', async (_, failure) => {
    const serve = heldServe();
    mount(serve);
    const failing = (next: McpConnection['failure']) =>
      docs(conn({ status: 'gave-up', retry: 'scheduled', failure: next }));
    await serve.list(failing({ code: 'http', at: 1 }));
    await refreshTo(serve, failing(failure));
    expect(blocked('停用 docs')).toBe(true);
  });

  it('清單上的台換了：也不收', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list([{ name: 'wiki', connections: [conn()] }]);
    await refreshTo(serve, docs(conn()));
    expect(blocked('停用 docs')).toBe(true);
  });

  it('沒有東西移動就照收：內容一樣，或只有失敗的時間換了（數字等寬，不會換行）', async () => {
    const serve = heldServe();
    mount(serve);
    const failing = (at: number) =>
      docs(conn({ status: 'gave-up', retry: 'scheduled', failure: { code: 'refused', at } }));
    await serve.list(failing(START));
    await refreshTo(serve, failing(START));
    expect(blocked('重連 docs')).toBe(false);
    await refreshTo(serve, failing(START + 30_000));
    expect(blocked('重連 docs')).toBe(false);
    expect(screen.getByText(/上次失敗/).className).toContain('tabular-nums');
  });

  it('那一列沒有鈕了：焦點留在對話框的內容裡，不掉回 body', async () => {
    const serve = heldServe();
    const { container } = mount(serve);
    await serve.list(docs(conn()));
    button('停用 docs').focus();
    await refreshTo(serve, docs());
    expect(document.activeElement).toBe(container.firstElementChild);
  });

  it('焦點不在會消失的鈕上就不動', async () => {
    const serve = heldServe();
    mount(serve);
    await serve.list([...docs(conn()), { name: 'wiki', connections: [conn()] }]);
    button('停用 wiki').focus();
    await refreshTo(serve, [
      ...docs(conn({ status: 'disabled' })),
      { name: 'wiki', connections: [conn()] },
    ]);
    expect(document.activeElement).toBe(button('停用 wiki'));
  });
});

describe('連不上的字樣與原因', () => {
  async function shown(connection: McpConnection): Promise<string[]> {
    const serve = heldServe();
    mount(serve);
    await serve.list(docs(connection));
    const row = within(screen.getByRole('list')).getByRole('listitem');
    const texts = [...row.querySelectorAll('p, [data-slot="badge"]')].map((e) => e.textContent!);
    cleanup();
    return texts.slice(1);
  }
  const at = new Date(2027, 0, 1, 14, 3, 7).getTime();

  it.each([
    ['stopped', '連不上，已停止重試'],
    ['scheduled', '連不上，仍在定時重試'],
    ['on-demand', '連不上，有人使用時再試'],
    [undefined, '連不上'],
  ] as const)('放棄之後 %s：%s', async (retry, text) => {
    expect(await shown(conn({ status: 'gave-up', retry }))).toEqual([text]);
  });

  it.each([
    [{ code: 'refused' }, '連線被拒，服務或代理可能沒有啟動'],
    [{ code: 'unreachable' }, '建立連線失敗，請檢查主機名稱、網路、TLS 與代理'],
    [{ code: 'timeout' }, '連線逾時，對方沒有在期限內回應'],
    [{ code: 'auth', httpStatus: 401 }, '認證失敗（HTTP 401），請檢查這台的憑證與權限'],
    [{ code: 'auth' }, '認證失敗，請檢查這台的憑證與權限'],
    [{ code: 'http', httpStatus: 503 }, '對方回了錯誤（HTTP 503）'],
    [{ code: 'http' }, '對方回了錯誤'],
    [{ code: 'command-not-found' }, '啟動不了：指令、工作目錄或直譯器不存在'],
    [{ code: 'spawn-failed' }, '指令啟動不了'],
    [{ code: 'closed' }, '還沒連好，對方就中斷了'],
    [{ code: 'protocol' }, '對方的回應不能用'],
    [{ code: 'lost' }, '連上之後斷線'],
    [{ code: 'unclosed' }, '舊連線沒有關乾淨'],
    [{ code: 'other' }, '連線失敗，詳細原因在伺服器日誌'],
    [{ code: 'constructor' }, '連線失敗，詳細原因在伺服器日誌'],
  ])('%o', async (failure, text) => {
    expect(await shown(conn({ status: 'gave-up', failure: { ...failure, at } }))).toEqual([
      '連不上',
      `上次失敗 2027/01/01 14:03:07：${text}`,
    ]);
  });

  it('連線中、重連中、沒關乾淨也寫；已連線、已停用不寫', async () => {
    const failure = { code: 'lost', at };
    for (const status of ['connecting', 'reconnecting', 'unclosed'] as const) {
      expect(await shown(conn({ status, failure }))).toHaveLength(2);
    }
    for (const status of ['connected', 'disabled'] as const) {
      expect(await shown(conn({ status, failure }))).toHaveLength(1);
    }
  });

  it('同名的兩份：更新多次之後原因還是跟著自己的狀態，沒有 key 警告', async () => {
    const complaint = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const serve = heldServe();
    mount(serve);
    const pair = (time: number) =>
      docs(
        conn({ status: 'gave-up', retry: 'stopped', failure: { code: 'refused', at: time } }),
        conn({ status: 'reconnecting', attempt: 2, failure: { code: 'lost', at: time } }),
      );
    await serve.list(pair(at));
    for (let round = 1; round <= 3; round += 1) {
      await wait(REFRESH_MS);
      await serve.list(pair(at + round * 1000));
      const texts = [...screen.getByRole('listitem').querySelectorAll('[data-slot="badge"]')].map(
        (badge) => [badge.textContent, badge.nextElementSibling?.textContent],
      );
      expect(texts).toEqual([
        [
          '連不上，已停止重試',
          `上次失敗 2027/01/01 14:03:${String(7 + round).padStart(2, '0')}：連線被拒，服務或代理可能沒有啟動`,
        ],
        [
          '重連中（第 2／10 次）',
          `上次失敗 2027/01/01 14:03:${String(7 + round).padStart(2, '0')}：連上之後斷線`,
        ],
      ]);
    }
    expect(complaint).not.toHaveBeenCalled();
  });
});
