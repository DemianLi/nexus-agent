/**
 * serve 自己走 TLS 時，嵌入版從 `runServe` 起走完換票與兌換：拿到的 cookie 帶 `Secure`，帶著它打得開嵌入路由。
 *
 * **零憑證、零外部連線**：憑證是測試自簽的，不打模型。
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { bodyLog } from '../fixtures.js';
import { HARNESS_HOME_ENV } from '../harness-home.js';
import { SERVE_TEST_TIMEOUT_MS } from '../serve-under-test.fixture.js';
import { runServe } from '../serve-run.js';
import type { RunningServe } from '../serve-run.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { EMBED_IDENTITIES_FILE } from './identities.js';
import { EMBED_EXCHANGE_PATH } from './login.js';
import { EMBED_SESSION_PATH } from './session.js';

const { tempDir } = useTempDirs();
let running: RunningServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

function layout() {
  const base = tempDir('nexus-embed-tls-');
  chmodSync(base, 0o700);
  const home = join(base, 'home');
  const cwd = join(base, 'project');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(cwd);
  const patch = join(base, 'patch.yml');
  writeFileSync(
    patch,
    '- id: embed-login\n  config:\n    embedders:\n      - id: crm\n    ticketTtlSeconds: 60\n',
  );
  writeFileSync(
    join(home, EMBED_IDENTITIES_FILE),
    JSON.stringify({
      version: 1,
      mappings: [{ embedder: 'crm', subject: 'alice', userId: 'alice' }],
    }),
    { mode: 0o600 },
  );
  const certFile = join(base, 'cert.pem');
  const keyFile = join(base, 'key.pem');
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
      ...['-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
      ...['-keyout', keyFile, '-out', certFile],
    ],
    { stdio: 'pipe' },
  );
  return { home, cwd, patch, certFile, keyFile };
}

interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** 只信 `ca` 那一張自簽憑證的 HTTPS 請求（全域 `fetch` 給不了自訂的 CA）。 */
function send(
  ca: Buffer,
  url: string,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body?: unknown,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, { ca, method, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    request.on('error', reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

describe('serve 走 TLS 的嵌入版', () => {
  it(
    '兌換到的 cookie 帶 Secure，帶著它打得開嵌入路由',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const where = layout();
      running = await runServe({
        argv: [
          ...['--port', '0', '--patch', where.patch],
          ...['--tls-cert', where.certFile, '--tls-key', where.keyFile],
        ],
        log: bodyLog([]),
        env: { [HARNESS_HOME_ENV]: where.home },
        cwd: where.cwd,
      });
      const { url } = running!;
      expect(url).toMatch(/^https:/u);
      const ca = readFileSync(where.certFile);
      const credential = readFileSync(join(where.home, 'embed-credential-crm'), 'utf8').trim();

      const exchanged = await send(
        ca,
        `${url}${EMBED_EXCHANGE_PATH}`,
        'POST',
        { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
        { subject: 'alice', sessionId: 's-1' },
      );
      expect(exchanged.status).toBe(200);
      const { ticket } = JSON.parse(exchanged.body) as { ticket: string };
      const redeemed = await send(
        ca,
        `${url}${EMBED_SESSION_PATH}`,
        'POST',
        { 'content-type': 'application/json' },
        { ticket },
      );
      expect(redeemed.status).toBe(200);
      const setCookie = String(redeemed.headers['set-cookie']);
      expect(setCookie).toMatch(/^nexus-embed-/u);
      expect(setCookie).toContain('; Secure');

      const history = `${url}/embed/threads/t-none/history`;
      const headers = { origin: url, 'content-type': 'application/json' };
      expect((await send(ca, history, 'GET', headers)).status).toBe(401);
      const cookie = setCookie.split(';', 1)[0]!;
      expect((await send(ca, history, 'GET', { ...headers, cookie })).status).not.toBe(401);
    },
  );
});
