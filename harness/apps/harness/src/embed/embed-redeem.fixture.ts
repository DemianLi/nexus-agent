import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { expect } from 'vitest';

import { EMBED_AUDIT_FILE } from './audit.js';
import { EMBED_EXCHANGE_PATH } from './login.js';
import { EMBED_SESSION_PATH } from './session.js';

export async function redeemEmbedCookie(
  origin: string,
  home: string,
  login: { readonly embedder: string; readonly subject: string; readonly sessionId: string },
): Promise<{ readonly cookie: string; readonly redeemed: Response }> {
  const { embedder, subject, sessionId } = login;
  const credential = (await readFile(join(home, `embed-credential-${embedder}`), 'utf8')).trim();
  const exchanged = await fetch(`${origin}${EMBED_EXCHANGE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
    body: JSON.stringify({ subject, sessionId }),
  });
  expect(exchanged.status).toBe(200);
  const { ticket } = (await exchanged.json()) as { ticket: string };
  const redeemed = await fetch(`${origin}${EMBED_SESSION_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  expect(redeemed.status).toBe(200);
  return { cookie: redeemed.headers.get('set-cookie')!.split(';', 1)[0]!, redeemed };
}

export async function embedAuditLines(home: string): Promise<Record<string, unknown>[]> {
  return (await readFile(join(home, EMBED_AUDIT_FILE), 'utf8'))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
