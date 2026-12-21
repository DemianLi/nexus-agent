import { ACCOUNTS_PATH, MCP_SERVERS_PATH } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { fetchWithCookie, loginToServe } from '../fixtures.js';
import { runServe } from '../serve-run.js';
import type { RunningServe } from '../serve-run.js';
import { SERVE_TEST_TIMEOUT_MS } from '../serve-under-test.fixture.js';

let running: RunningServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

describe('serve 掛上 MCP 管理路由', () => {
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

      const other = await dev(new URL(ACCOUNTS_PATH, `${running.url}/`), { headers });
      expect(other.status).toBe(200);
    },
    SERVE_TEST_TIMEOUT_MS,
  );
});
