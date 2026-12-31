import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { MCP_SERVERS_PATH } from '@nexus/wire';
import type { AccountRole, McpConnection } from '@nexus/wire';
import type { PluginEntry } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { HOUR, MINUTE, fakeClock } from '../accounts/account.fixture.js';
import { LoginSessions } from '../accounts/login-sessions.js';
import {
  ACCOUNT_AUDIT_FILE,
  openAccountAudit,
  type AccountAudit,
  type AccountAuditRecord,
} from '../accounts/account-audit.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import type { AccountPrincipal } from '../wire-principal.js';
import { McpControlError, type McpAdminHost, type McpControlAction } from './mcp-admin-host.js';
import {
  createMcpAdminRoutes,
  isMcpAdminPath,
  mcpServerNames,
  type McpAdminRoutesOptions,
} from './mcp-admin-routes.js';

const { tempDir } = useTempDirs();
const HOST = 'localhost:8787';

const ROLES: Readonly<Record<string, AccountRole>> = {
  alice: 'user',
  buyer: 'buyer-admin',
  dev: 'developer-admin',
};

function principal(who: string): AccountPrincipal {
  const role = ROLES[who];
  if (role === undefined) throw new Error(who);
  return { kind: 'account', accountId: who, role, loginId: `login-${who}` };
}

const LIVE: McpConnection = { label: 'docs#1', status: 'connected', attempt: null, maxAttempts: 5 };

interface Calls {
  readonly host: { server: string; action: McpControlAction }[];
  readonly order: string[];
}

function fakeHost(
  calls: Calls,
  answer: (server: string, action: McpControlAction) => readonly McpConnection[] = () => [LIVE],
): McpAdminHost {
  return {
    async control(server, action) {
      calls.order.push(`host:${action}:${server}`);
      calls.host.push({ server, action });
      return answer(server, action);
    },
    close: () => undefined,
  };
}

function setup(
  options: {
    host?: McpAdminHost | 'single';
    audit?: AccountAudit;
    auditFails?: boolean | ((event: string) => boolean);
    servers?: readonly string[];
    warn?: (line: string) => void;
    now?: () => number;
    authenticate?: McpAdminRoutesOptions['authenticate'];
  } = {},
) {
  const calls: Calls = { host: [], order: [] };
  const audits: AccountAuditRecord[] = [];
  const audit: AccountAudit = options.audit ?? {
    async record(entry) {
      calls.order.push(`audit:${entry.event}`);
      const fails =
        typeof options.auditFails === 'function'
          ? options.auditFails(entry.event)
          : options.auditFails === true;
      if (fails) throw new Error('磁碟滿了');
      audits.push(entry);
    },
    close: async () => undefined,
  };
  const routes = createMcpAdminRoutes({
    authenticate:
      options.authenticate ??
      ((headers) => {
        const who = headers.get('x-who');
        return who === null ? undefined : principal(who);
      }),
    host: options.host === 'single' ? undefined : (options.host ?? fakeHost(calls)),
    servers: () => options.servers ?? ['docs', 'tickets'],
    audit,
    ...(options.warn !== undefined && { warn: options.warn }),
    ...(options.now !== undefined && { now: options.now }),
  });
  const call = (
    who: string | undefined,
    init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> => {
    const method = init.method ?? 'GET';
    return routes.handle(
      new Request(`http://${HOST}${MCP_SERVERS_PATH}`, {
        method,
        headers: {
          host: HOST,
          'content-type': 'application/json',
          ...(who !== undefined && { 'x-who': who }),
          ...init.headers,
        },
        ...(method !== 'GET' &&
          method !== 'HEAD' && {
            body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body ?? {}),
          }),
      }),
    );
  };
  return { call, calls, audits };
}

describe('isMcpAdminPath', () => {
  it('只認管理路徑本身', () => {
    expect(isMcpAdminPath(MCP_SERVERS_PATH)).toBe(true);
    expect(isMcpAdminPath(`${MCP_SERVERS_PATH}/docs`)).toBe(false);
    expect(isMcpAdminPath('/admin/accounts')).toBe(false);
  });
});

describe('mcpServerNames', () => {
  function entry(serverName: unknown, extra: Partial<PluginEntry> = {}): PluginEntry {
    return { plugin: 'mcp', config: { serverName }, ...extra } as unknown as PluginEntry;
  }

  it('只列沒停用的 MCP 列，照清單順序、同名留第一個', () => {
    const docs = entry('docs');
    const off = entry('off', { disabled: true });
    const other = entry('not-mcp');
    const again = entry('docs');
    const nameless = entry(42);
    const tickets = entry('tickets');
    const rows = new Map<PluginEntry, { id: string; module: string }>([
      [docs, { id: 'mcp-docs', module: '@nexus/plugin-mcp' }],
      [off, { id: 'mcp-off', module: '@nexus/plugin-mcp' }],
      [other, { id: 'other', module: '@nexus/plugin-other' }],
      [again, { id: 'mcp-docs-2', module: '@nexus/plugin-mcp' }],
      [nameless, { id: 'mcp-x', module: '@nexus/plugin-mcp' }],
      [tickets, { id: 'mcp-tickets', module: '@nexus/plugin-mcp' }],
    ]);
    expect(mcpServerNames({ plugins: [docs, off, other, again, nameless, tickets], rows })).toEqual(
      ['docs', 'tickets'],
    );
  });
});

describe('MCP 管理路由的權限', () => {
  it('user、buyer-admin 查與操作都 403，不叫宿主也不記', async () => {
    for (const who of ['alice', 'buyer']) {
      const { call, calls, audits } = setup();
      expect((await call(who)).status, who).toBe(403);
      expect(
        (await call(who, { method: 'POST', body: { server: 'docs', action: 'disable' } })).status,
      ).toBe(403);
      expect(calls.host).toEqual([]);
      expect(audits).toEqual([]);
    }
  });

  it('沒登入 401', async () => {
    const { call, calls } = setup();
    expect((await call(undefined)).status).toBe(401);
    expect(calls.host).toEqual([]);
  });

  it('不信任的 Host 403', async () => {
    const { call, calls } = setup();
    const response = await call('dev', { headers: { host: 'evil.example' } });
    expect(response.status).toBe(403);
    expect(calls.host).toEqual([]);
  });

  it('developer-admin 查得到每台的狀態', async () => {
    const { call, calls } = setup();
    const response = await call('dev');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      servers: [
        { name: 'docs', connections: [LIVE] },
        { name: 'tickets', connections: [LIVE] },
      ],
    });
    expect(calls.host).toEqual([
      { server: 'docs', action: 'status' },
      { server: 'tickets', action: 'status' },
    ]);
  });

  it('single（沒有宿主）回 unsupported；非 developer-admin 照樣先 403', async () => {
    const { call } = setup({ host: 'single' });
    expect((await call('alice')).status).toBe(403);
    const response = await call('dev');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'unsupported' });
  });
});

describe('MCP 管理路由的 HEAD', () => {
  it('developer-admin 204，不叫宿主也不記', async () => {
    const { call, calls, audits } = setup();
    expect((await call('dev', { method: 'HEAD' })).status).toBe(204);
    expect(calls.host).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('其他角色 403、single 409', async () => {
    expect((await setup().call('alice', { method: 'HEAD' })).status).toBe(403);
    expect((await setup().call('buyer', { method: 'HEAD' })).status).toBe(403);
    expect((await setup({ host: 'single' }).call('dev', { method: 'HEAD' })).status).toBe(409);
  });
});

describe('MCP 管理路由的操作', () => {
  it('重連、停用、啟用都叫宿主並回做完的狀態', async () => {
    for (const action of ['reconnect', 'disable', 'enable'] as const) {
      const { call, calls } = setup();
      const response = await call('dev', { method: 'POST', body: { server: 'docs', action } });
      expect(response.status, action).toBe(200);
      expect(await response.json()).toEqual({ name: 'docs', connections: [LIVE] });
      expect(calls.host).toEqual([{ server: 'docs', action }]);
    }
  });

  it('不在清單上的名字 404，不叫宿主', async () => {
    for (const server of ['ghost', 'bad name', 'x'.repeat(40)]) {
      const { call, calls, audits } = setup();
      const response = await call('dev', {
        method: 'POST',
        body: { server, action: 'disable' },
      });
      expect(response.status, server).toBe(404);
      expect(await response.json()).toEqual({ error: 'server_not_found' });
      expect(calls.host).toEqual([]);
      expect(audits).toEqual([]);
    }
  });

  it('本文不合宣告或讀不了 400，不叫宿主', async () => {
    for (const body of [
      { server: 'docs', action: 'status' },
      { server: 'docs', action: 'disable', extra: 1 },
      { server: '', action: 'disable' },
      { action: 'disable' },
    ]) {
      const { call, calls } = setup();
      const response = await call('dev', { method: 'POST', body });
      expect(response.status, JSON.stringify(body)).toBe(400);
      const answer = (await response.json()) as { error: string; message: string };
      expect(answer.error).toBe('invalid');
      expect(answer.message.length).toBeGreaterThan(0);
      expect(calls.host).toEqual([]);
    }
  });

  it('本文不是 JSON 400，說讀不了', async () => {
    for (const body of ['{"server":', '[]']) {
      const { call, calls } = setup();
      const response = await call('dev', { method: 'POST', body });
      expect(response.status, body).toBe(400);
      const answer = (await response.json()) as { error: string; message: string };
      expect(answer.error).toBe('invalid');
      expect(answer.message.startsWith('本文讀不了：')).toBe(true);
      expect(calls.host).toEqual([]);
    }
  });

  it('不是 JSON 415；不是 GET、POST 405', async () => {
    const { call, calls } = setup();
    expect((await call('dev', { headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect(calls.host).toEqual([]);
    expect(
      (await call('dev', { method: 'POST', headers: { 'content-type': 'text/plain' } })).status,
    ).toBe(415);
    expect((await call('dev', { method: 'DELETE' })).status).toBe(405);
  });

  it('宿主拒絕回 409 refused，帶宿主的原因', async () => {
    const host: McpAdminHost = {
      control: () => Promise.reject(new McpControlError('refused', '池裡沒有叫 docs 的連線')),
      close: () => undefined,
    };
    const { call, audits } = setup({ host });
    const response = await call('dev', {
      method: 'POST',
      body: { server: 'docs', action: 'disable' },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'refused', message: '池裡沒有叫 docs 的連線' });
    expect(audits.at(-1)).toMatchObject({
      event: 'mcp_control_result',
      outcome: 'refused',
      message: '池裡沒有叫 docs 的連線',
    });
  });

  it('叫不到宿主（McpControlError 或其他錯）回 503 unavailable', async () => {
    for (const error of [
      new McpControlError('unavailable', '還沒拿到連宿主的 token'),
      new Error('socket 斷了'),
      'socket 斷了（不是 Error）',
    ]) {
      const host: McpAdminHost = {
        control: () => Promise.reject(error),
        close: () => undefined,
      };
      const { call, audits } = setup({ host });
      const response = await call('dev', {
        method: 'POST',
        body: { server: 'docs', action: 'enable' },
      });
      const message = error instanceof Error ? error.message : error;
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: 'unavailable',
        message: `連不上宿主：${message}`,
      });
      expect(audits.at(-1)).toMatchObject({
        event: 'mcp_control_result',
        outcome: 'unavailable',
        message,
      });
    }
  });

  it('查狀態時有一台叫不到宿主：整個回那一台的錯，後面的不查', async () => {
    const calls: Calls = { host: [], order: [] };
    const host: McpAdminHost = {
      async control(server, action) {
        calls.host.push({ server, action });
        if (server === 'docs') throw new McpControlError('refused', '宿主不收');
        return [LIVE];
      },
      close: () => undefined,
    };
    const { call } = setup({ host, servers: ['docs', 'tickets'] });
    const response = await call('dev');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'refused', message: '宿主不收' });
    expect(calls.host).toEqual([{ server: 'docs', action: 'status' }]);
  });
});

describe('MCP 管理路由的稽核', () => {
  it('先記再叫宿主、叫完記結果：誰、對哪台、做什麼、結果', async () => {
    const { call, calls, audits } = setup();
    await call('dev', { method: 'POST', body: { server: 'tickets', action: 'disable' } });
    expect(calls.order).toEqual([
      'audit:mcp_control',
      'host:disable:tickets',
      'audit:mcp_control_result',
    ]);
    const target = { server: 'tickets', action: 'disable', by: 'dev', byLoginId: 'login-dev' };
    expect(audits).toEqual([
      { event: 'mcp_control', ...target },
      { event: 'mcp_control_result', ...target, outcome: 'ok', connections: [LIVE] },
    ]);
  });

  it('查狀態也逐台記', async () => {
    const { call, audits } = setup();
    await call('dev');
    expect(audits.map((entry) => [entry.event, 'server' in entry && entry.server])).toEqual([
      ['mcp_control', 'docs'],
      ['mcp_control_result', 'docs'],
      ['mcp_control', 'tickets'],
      ['mcp_control_result', 'tickets'],
    ]);
  });

  it('稽核寫不進去就不叫宿主、回 503', async () => {
    const { call, calls } = setup({ auditFails: true });
    const response = await call('dev', {
      method: 'POST',
      body: { server: 'docs', action: 'disable' },
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'unavailable',
      message: '稽核紀錄寫不進去，沒有做',
    });
    expect(calls.host).toEqual([]);
  });

  it('結果那一筆寫不進去：回應照常，記一行伺服器日誌', async () => {
    const lines: string[] = [];
    const { call, calls } = setup({
      auditFails: (event) => event === 'mcp_control_result',
      warn: (line) => lines.push(line),
    });
    const response = await call('dev', {
      method: 'POST',
      body: { server: 'docs', action: 'disable' },
    });
    expect(response.status).toBe(200);
    expect(calls.host).toEqual([{ server: 'docs', action: 'disable' }]);
    expect(lines).toEqual(['[MCP 管理] 稽核紀錄寫不進去：Error: 磁碟滿了']);
  });

  it('沒給 warn 時稽核寫不進去照樣回 503', async () => {
    const { call } = setup({ auditFails: true });
    expect((await call('dev')).status).toBe(503);
  });

  it('寫進 account-audit.jsonl 的每一行帶時間', async () => {
    const home = tempDir('nexus-mcp-admin-audit-');
    const file = join(home, ACCOUNT_AUDIT_FILE);
    const audit = await openAccountAudit(file, { now: () => Date.UTC(2026, 11, 21, 1, 2, 3) });
    const { call } = setup({ audit });
    await call('dev', { method: 'POST', body: { server: 'docs', action: 'enable' } });
    await audit.close();
    const lines = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([
      expect.objectContaining({
        at: '2026-12-21T01:02:03.000Z',
        event: 'mcp_control',
        server: 'docs',
        action: 'enable',
        by: 'dev',
      }),
      expect.objectContaining({
        at: '2026-12-21T01:02:03.000Z',
        event: 'mcp_control_result',
        server: 'docs',
        action: 'enable',
        by: 'dev',
        outcome: 'ok',
      }),
    ]);
  });
});

describe('開著的頁面每 5 秒讀一次', () => {
  const POLL_MS = 5_000;

  it('三台、一小時：稽核 42 筆；中間按一次停用照樣兩筆，每次讀都問宿主', async () => {
    const clock = fakeClock();
    const { call, calls, audits } = setup({ servers: ['a', 'b', 'c'], now: clock.now });
    for (let elapsed = 0; elapsed <= HOUR; elapsed += POLL_MS) {
      expect((await call('dev')).status).toBe(200);
      if (elapsed === 25 * MINUTE) {
        await call('dev', { method: 'POST', body: { server: 'a', action: 'disable' } });
      }
      clock.advance(POLL_MS);
    }
    const isStatus = (entry: AccountAuditRecord) => 'action' in entry && entry.action === 'status';
    expect(audits.filter(isStatus)).toHaveLength(42);
    expect(audits.filter((entry) => !isStatus(entry)).map(({ event }) => event)).toEqual([
      'mcp_control',
      'mcp_control_result',
    ]);
    expect(calls.host.filter(({ action }) => action === 'status')).toHaveLength(3 * 721);
  });

  it('滿 10 分鐘才再記；別的登入、別台各算各的', async () => {
    const clock = fakeClock();
    const { call, audits } = setup({ servers: ['docs'], now: clock.now });
    await call('dev');
    clock.advance(10 * MINUTE - 1);
    await call('dev');
    expect(audits).toHaveLength(2);
    clock.advance(1);
    await call('dev');
    expect(audits).toHaveLength(4);

    const servers = ['docs'];
    let loginId = 'one';
    const other = setup({
      servers,
      now: clock.now,
      authenticate: () => ({ ...principal('dev'), loginId }),
    });
    await other.call('dev');
    loginId = 'two';
    await other.call('dev');
    expect(other.audits).toHaveLength(4);
    servers.push('tickets');
    await other.call('dev');
    expect(other.audits).toHaveLength(6);
  });

  it('同時來的兩次只記一組', async () => {
    const { call, audits } = setup({ servers: ['docs'] });
    await Promise.all([call('dev'), call('dev')]);
    expect(audits).toHaveLength(2);
  });

  it('動作前那一筆寫不進去：503、不叫宿主，下一次再記', async () => {
    let full = true;
    const { call, calls, audits } = setup({ servers: ['docs'], auditFails: () => full });
    const answers = await Promise.all([call('dev'), call('dev')]);
    expect(answers.map(({ status }) => status)).toEqual([503, 503]);
    expect(calls.host).toEqual([]);
    full = false;
    expect((await call('dev')).status).toBe(200);
    expect(audits.map(({ event }) => event)).toEqual(['mcp_control', 'mcp_control_result']);
  });

  it('叫不到宿主也只記一組結果', async () => {
    const host: McpAdminHost = {
      control: () => Promise.reject(new McpControlError('unavailable', '斷了')),
      close: () => undefined,
    };
    const { call, audits } = setup({ servers: ['docs'], host });
    expect((await call('dev')).status).toBe(503);
    expect((await call('dev')).status).toBe(503);
    expect(audits).toHaveLength(2);
  });

  it('原因回給網頁，不寫進稽核', async () => {
    const connection: McpConnection = {
      ...LIVE,
      status: 'gave-up',
      retry: 'scheduled',
      failure: { code: 'auth', httpStatus: 401, at: 1 },
    };
    const calls: Calls = { host: [], order: [] };
    const { call, audits } = setup({
      servers: ['docs'],
      host: fakeHost(calls, () => [connection]),
    });
    expect(await (await call('dev')).json()).toEqual({
      servers: [{ name: 'docs', connections: [connection] }],
    });
    expect(audits.at(-1)).toEqual(
      expect.objectContaining({ connections: [{ ...LIVE, status: 'gave-up' }] }),
    );
  });

  function signedIn() {
    const clock = fakeClock();
    const sessions = new LoginSessions(
      Buffer.alloc(32, 5),
      { idleTimeoutMinutes: 30, maxSessionHours: 12 },
      {
        get: (id) => ({ id, role: 'developer-admin', disabled: false }) as never,
        isDisabled: () => false,
      },
      clock.now,
    );
    const issued = sessions.issue(HOST, { id: 'dev', mustChangePassword: false }, false);
    const cookie = issued?.setCookie.split(';', 1)[0] ?? '';
    const { call } = setup({
      now: clock.now,
      authenticate: (headers, options) => sessions.authenticate(headers, options),
    });
    const send = async (method: string): Promise<number> =>
      (
        await call(undefined, {
          method,
          headers: { cookie },
          body: { server: 'docs', action: 'reconnect' },
        })
      ).status;
    return { clock, send };
  }

  it('只有讀狀態：閒置 30 分鐘就 401', async () => {
    const { clock, send } = signedIn();
    let elapsed = 0;
    while ((await send('GET')) === 200) {
      clock.advance(POLL_MS);
      elapsed += POLL_MS;
    }
    expect(elapsed).toBe(30 * MINUTE);
    expect(await send('GET')).toBe(401);
  });

  it.each(['HEAD', 'POST'])('%s 照舊算活動', async (method) => {
    const { clock, send } = signedIn();
    clock.advance(29 * MINUTE);
    expect(await send(method)).toBeLessThan(300);
    clock.advance(29 * MINUTE);
    expect(await send('GET')).toBe(200);
    clock.advance(MINUTE);
    expect(await send('GET')).toBe(401);
  });
});
