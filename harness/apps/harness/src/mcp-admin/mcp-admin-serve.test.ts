import { MCP_SERVERS_PATH, THREADS_PATH } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchWithCookie, loginToServe } from '../fixtures.js';
import { runServe } from '../serve-run.js';
import type { RunningServe } from '../serve-run.js';
import { SERVE_TEST_TIMEOUT_MS } from '../serve-under-test.fixture.js';

let running: RunningServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
  vi.restoreAllMocks();
});

describe('serve 掛上 MCP 管理路由', () => {
  it(
    'GET 不延長閒置時間，HEAD 會：接線照真的登入表',
    async () => {
      const real = Date.now;
      let skipped = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => real() + skipped);
      running = (await runServe({
        argv: ['--port', '0'],
        log: () => undefined,
        env: {},
      })) as RunningServe;
      const url = new URL(MCP_SERVERS_PATH, `${running.url}/`);
      const dev = fetchWithCookie(await loginToServe(running));
      const send = async (method: string) =>
        (await dev(url, { method, headers: { 'content-type': 'application/json' } })).status;
      const minutes = 60_000;
      skipped = 20 * minutes;
      expect(await send('HEAD')).toBe(409);
      skipped = 40 * minutes;
      expect(await send('GET')).toBe(409);
      skipped = 51 * minutes;
      expect(await send('GET')).toBe(401);
    },
    SERVE_TEST_TIMEOUT_MS,
  );

  it(
    'single：developer-admin 回 409 unsupported，user 回 403，別的路徑不經這條路由',
    async () => {
      running = (await runServe({
        argv: ['--port', '0'],
        log: () => undefined,
        env: {},
      })) as RunningServe;
      const url = new URL(MCP_SERVERS_PATH, `${running.url}/`);
      const headers = { 'content-type': 'application/json' };
      const dev = fetchWithCookie(await loginToServe(running));
      const devAnswer = await dev(url, { headers });
      expect(devAnswer.status).toBe(409);
      expect(await devAnswer.json()).toEqual({ error: 'unsupported' });
      expect((await dev(url, { method: 'HEAD', headers })).status).toBe(409);

      const user = fetchWithCookie(
        await loginToServe(running, { as: { id: 'alice', role: 'user' } }),
      );
      expect((await user(url, { headers })).status).toBe(403);

      const other = await dev(new URL(THREADS_PATH, `${running.url}/`), { headers });
      expect(other.status).toBe(200);
    },
    SERVE_TEST_TIMEOUT_MS,
  );
});
