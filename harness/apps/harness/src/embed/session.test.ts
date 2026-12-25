/**
 * 嵌入 cookie 與兌換：cookie 跟獨立頁面那顆不能互換、兌換的每一種結果。
 * 接線（路由、`admit` 的放行範圍）在 `embed/serve-login.test.ts`。
 */

import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { issueTestCookie, testLoginSessions } from '../fixtures.js';
import { memoryAudit } from './audit.fixture.js';
import type { EmbedIdentityResolver } from './login.js';
import { EmbedTicketStore } from './login.js';
import {
  createEmbedSession,
  EMBED_SESSION_PATH,
  EmbedSessionCookies,
  MAX_SESSION_BODY_BYTES,
} from './session.js';
import type { EmbedIdentityCheck, EmbedSessionOptions } from './session.js';

const SECRET = Buffer.alloc(32, 7);
const AUTHORITY = '127.0.0.1:8787';
const IDENTITY = {
  embedder: 'crm',
  subject: 'alice',
  userId: 'u-alice',
  sessionIdSha256: 'h'.repeat(64),
};

/** 表上什麼都有（對方帳號 `x` 對到 `u-x`）：只量 cookie 本身的那幾條。 */
const ALL_MAPPED: EmbedIdentityCheck = {
  resolve: (_embedder, subject) => ({ kind: 'accepted', userId: `u-${subject}` }),
};

/** 從 `Set-Cookie` 取出 `name=value`。 */
function cookiePair(setCookie: string): string {
  return setCookie.split(';', 1)[0]!;
}

function headersWith(cookie: string, host = AUTHORITY): Headers {
  return new Headers({ host, cookie });
}

describe('EmbedSessionCookies', () => {
  it('簽出來的 cookie 驗得回同一個身分；屬性同獨立頁面那顆', () => {
    const cookies = new EmbedSessionCookies(SECRET, 900, ['crm'], ALL_MAPPED, () => 1_000_000);
    const { setCookie, expiresAt } = cookies.issue(AUTHORITY, IDENTITY, false);
    expect(expiresAt).toBe(1_000_000 + 900_000);
    expect(setCookie).toMatch(/^nexus-embed-[A-Za-z0-9_-]+=e1\./u);
    expect(setCookie).toContain('Max-Age=900; Path=/;');
    expect(setCookie).toContain('HttpOnly; SameSite=Strict');
    expect(setCookie).not.toContain('Domain');
    expect(cookies.authenticate(headersWith(cookiePair(setCookie)))).toEqual({
      kind: 'embed',
      ...IDENTITY,
    });
  });

  it('到期、換了 authority、被改過、別的密鑰簽的：都驗不過', () => {
    let now = 1_000_000;
    const cookies = new EmbedSessionCookies(SECRET, 900, ['crm'], ALL_MAPPED, () => now);
    const pair = cookiePair(cookies.issue(AUTHORITY, IDENTITY, false).setCookie);
    expect(cookies.authenticate(headersWith(pair, '127.0.0.1:9999'))).toBeUndefined();
    const [name, value] = pair.split('=') as [string, string];
    const [tag, body, signature] = value.split('.') as [string, string, string];
    const forged = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')),
        userId: 'u-admin',
      }),
    ).toString('base64url');
    expect(
      cookies.authenticate(headersWith(`${name}=${tag}.${forged}.${signature}`)),
    ).toBeUndefined();
    const cookieKey = createHmac('sha256', SECRET).update('nexus-embed-session-v1').digest();
    const notJson = Buffer.from('{').toString('base64url');
    const notJsonSignature = createHmac('sha256', cookieKey).update(notJson).digest('base64url');
    expect(
      cookies.authenticate(headersWith(`${name}=${tag}.${notJson}.${notJsonSignature}`)),
    ).toBeUndefined();
    expect(cookies.authenticate(headersWith(`${name}=e2.${body}.${signature}`))).toBeUndefined();
    expect(
      new EmbedSessionCookies(
        Buffer.alloc(32, 8),
        900,
        ['crm'],
        ALL_MAPPED,
        () => now,
      ).authenticate(headersWith(pair)),
    ).toBeUndefined();
    now += 900_000;
    expect(cookies.authenticate(headersWith(pair))).toBeUndefined();
  });

  it('嵌入方從設定拿掉之後，它簽出去還沒到期的 cookie 驗不過', () => {
    const pair = cookiePair(
      new EmbedSessionCookies(SECRET, 900, ['crm', 'erp'], ALL_MAPPED).issue(
        AUTHORITY,
        IDENTITY,
        false,
      ).setCookie,
    );
    expect(
      new EmbedSessionCookies(SECRET, 900, ['erp'], ALL_MAPPED).authenticate(headersWith(pair)),
    ).toBeUndefined();
  });

  it('從表上拿掉之後，手上沒到期的 cookie 下一次就驗不過；問表時帶的是 cookie 上的那組對應', () => {
    const asked: unknown[] = [];
    let mapped = true;
    const cookies = new EmbedSessionCookies(SECRET, 900, ['crm'], {
      resolve: (embedder, subject) => {
        asked.push({ embedder, subject });
        return mapped
          ? { kind: 'accepted', userId: 'u-alice' }
          : { kind: 'rejected', reason: 'not_mapped' };
      },
    });
    const pair = cookiePair(cookies.issue(AUTHORITY, IDENTITY, false).setCookie);
    expect(cookies.authenticate(headersWith(pair))).toMatchObject({ userId: 'u-alice' });
    mapped = false;
    expect(cookies.authenticate(headersWith(pair))).toBeUndefined();
    expect(asked).toEqual([
      { embedder: 'crm', subject: 'alice' },
      { embedder: 'crm', subject: 'alice' },
    ]);
  });

  it('身分指紋只看嵌入方與使用者代號，換密鑰就不一樣，不是 cookie 子鑰算的', () => {
    const cookies = new EmbedSessionCookies(SECRET, 900, ['crm'], ALL_MAPPED);
    const alice = cookies.identityFingerprint(IDENTITY);
    expect(alice).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(cookies.identityFingerprint({ embedder: 'crm', userId: 'u-alice' })).toBe(alice);
    expect(cookies.identityFingerprint({ embedder: 'crm', userId: 'u-bob' })).not.toBe(alice);
    expect(cookies.identityFingerprint({ embedder: 'erp', userId: 'u-alice' })).not.toBe(alice);
    // 欄位接起來不能撞：("a:b", "c") 跟 ("a", "b:c") 是兩個人。
    expect(cookies.identityFingerprint({ embedder: 'a:b', userId: 'c' })).not.toBe(
      cookies.identityFingerprint({ embedder: 'a', userId: 'b:c' }),
    );
    expect(
      new EmbedSessionCookies(Buffer.alloc(32, 8), 900, ['crm'], ALL_MAPPED).identityFingerprint(
        IDENTITY,
      ),
    ).not.toBe(alice);
    // 不是 cookie 子鑰算的：那樣回給瀏覽器的值就是一個有效簽章。
    const cookieKey = createHmac('sha256', SECRET).update('nexus-embed-session-v1').digest();
    expect(alice).not.toBe(
      createHmac('sha256', cookieKey)
        .update(JSON.stringify([IDENTITY.embedder, IDENTITY.userId]))
        .digest('base64url'),
    );
  });

  it('同一把密鑰：嵌入 cookie 的值放到帳號登入的名字底下不算登入，反過來也不是嵌入身分', () => {
    const browser = testLoginSessions(SECRET);
    const cookies = new EmbedSessionCookies(SECRET, 900, ['crm'], ALL_MAPPED);
    const embedPair = cookiePair(cookies.issue(AUTHORITY, IDENTITY, false).setCookie);
    const ownerPair = issueTestCookie(browser, AUTHORITY);
    const embedName = embedPair.split('=')[0]!;
    const embedValue = embedPair.slice(embedName.length + 1);
    const ownerName = ownerPair.split('=')[0]!;
    const ownerValue = ownerPair.slice(ownerName.length + 1);

    expect(browser.authenticate(headersWith(ownerPair))?.kind).toBe('account');
    expect(browser.authenticate(headersWith(embedPair))).toBeUndefined();
    expect(browser.authenticate(headersWith(`${ownerName}=${embedValue}`))).toBeUndefined();
    expect(cookies.authenticate(headersWith(ownerPair))).toBeUndefined();
    expect(cookies.authenticate(headersWith(`${embedName}=${ownerValue}`))).toBeUndefined();
  });

  it('check 帶回驗不過的原因；撤權與嵌入方被拿掉時，過期的 cookie 照樣報撤權那一種', () => {
    let now = 1_000_000;
    let answer: ReturnType<EmbedIdentityResolver['resolve']> = {
      kind: 'accepted',
      userId: 'u-alice',
    };
    const cookies = new EmbedSessionCookies(
      SECRET,
      900,
      ['crm'],
      { resolve: () => answer },
      () => now,
    );
    const pair = cookiePair(cookies.issue(AUTHORITY, IDENTITY, false).setCookie);
    const reason = (headers: Headers) => {
      const verdict = cookies.check(headers);
      return verdict.ok ? 'ok' : verdict.reason;
    };
    expect(reason(headersWith(pair))).toBe('ok');
    expect(reason(new Headers({ host: AUTHORITY }))).toBe('no_cookie');
    expect(reason(headersWith('other=1'))).toBe('no_cookie');
    expect(reason(headersWith(pair, '127.0.0.1:9999'))).toBe('no_cookie');
    expect(reason(headersWith(`${pair.split('=', 1)[0]!}=e1.x.y`))).toBe('bad_cookie');
    expect(
      new EmbedSessionCookies(SECRET, 900, ['erp'], ALL_MAPPED, () => now).check(headersWith(pair)),
    ).toEqual({ ok: false, reason: 'embedder_removed' });
    answer = { kind: 'rejected', reason: 'identity_table_invalid' };
    expect(reason(headersWith(pair))).toBe('table_invalid');
    answer = { kind: 'accepted', userId: 'u-bob' };
    expect(reason(headersWith(pair))).toBe('not_mapped');
    now += 900_000;
    expect(reason(headersWith(pair))).toBe('not_mapped');
    answer = { kind: 'rejected', reason: 'not_mapped' };
    expect(reason(headersWith(pair))).toBe('not_mapped');
    answer = { kind: 'accepted', userId: 'u-alice' };
    expect(reason(headersWith(pair))).toBe('expired');
  });

  it('recheckOpenStream：只有過期、而且同一條登入已換到還沒到期的才算過；撤權不看續期', () => {
    let now = 1_000_000;
    let mapped = true;
    const cookies = new EmbedSessionCookies(
      SECRET,
      900,
      ['crm'],
      {
        resolve: () =>
          mapped
            ? { kind: 'accepted', userId: 'u-alice' }
            : { kind: 'rejected', reason: 'not_mapped' },
      },
      () => now,
    );
    const old = headersWith(cookiePair(cookies.issue(AUTHORITY, IDENTITY, false).setCookie));
    now += 900_000;
    expect(cookies.recheckOpenStream(old)).toEqual({ ok: false, reason: 'expired' });

    // 別條登入（對方的 session id 不同）續期，不算這一條續上。
    cookies.recordRenewal({ ...IDENTITY, sessionIdSha256: 'k'.repeat(64) }, now + 900_000);
    expect(cookies.recheckOpenStream(old)).toEqual({ ok: false, reason: 'expired' });

    cookies.recordRenewal(IDENTITY, now + 900_000);
    expect(cookies.recheckOpenStream(old)).toEqual({
      ok: true,
      principal: { kind: 'embed', ...IDENTITY },
    });
    // authenticate 不看續期：舊 cookie 開不了新的。
    expect(cookies.authenticate(old)).toBeUndefined();

    mapped = false;
    expect(cookies.recheckOpenStream(old)).toEqual({ ok: false, reason: 'not_mapped' });
    mapped = true;
    now += 900_000;
    expect(cookies.recheckOpenStream(old)).toEqual({ ok: false, reason: 'expired' });
  });
});

const aliceOnly: EmbedIdentityResolver = {
  resolve: (_embedder, subject) =>
    subject === 'alice'
      ? { kind: 'accepted', userId: 'u-alice' }
      : { kind: 'rejected', reason: 'not_mapped' },
};

function setup(
  options: {
    identity?: EmbedIdentityResolver;
    tickets?: EmbedTicketStore;
    now?: () => number;
    latestThread?: EmbedSessionOptions['latestThread'];
    warn?: (line: string) => void;
    scheme?: EmbedSessionOptions['scheme'];
  } = {},
) {
  const recorded = memoryAudit();
  const tickets = options.tickets ?? new EmbedTicketStore(60_000);
  const cookies = new EmbedSessionCookies(SECRET, 900, ['crm'], ALL_MAPPED, options.now);
  const session = createEmbedSession({
    tickets,
    cookies,
    identity: options.identity ?? aliceOnly,
    audit: recorded.audit,
    ...(options.latestThread !== undefined && { latestThread: options.latestThread }),
    ...(options.warn !== undefined && { warn: options.warn }),
    ...(options.scheme !== undefined && { scheme: options.scheme }),
  });
  const issue = (subject = 'alice') =>
    tickets.issue({ embedder: 'crm', subject, userId: 'u-alice', sessionIdSha256: 'h' })!.ticket;
  return { session, tickets, cookies, issue, ...recorded };
}

function redeem(
  init: {
    body?: unknown;
    rawBody?: string;
    method?: string;
    host?: string;
    contentType?: string;
    headers?: Record<string, string>;
  } = {},
): Request {
  const method = init.method ?? 'POST';
  return new Request(`http://${AUTHORITY}${EMBED_SESSION_PATH}`, {
    method,
    headers: {
      host: init.host ?? AUTHORITY,
      'content-type': init.contentType ?? 'application/json',
      ...init.headers,
    },
    ...(method !== 'GET' &&
      method !== 'HEAD' && { body: init.rawBody ?? JSON.stringify(init.body ?? {}) }),
  });
}

describe('POST /embed/session', () => {
  it('兌換成功：200 帶到期時間與 Set-Cookie，那顆 cookie 驗得回票上的身分；稽核記一筆、不記票', async () => {
    const { session, cookies, issue, redeems } = setup({ now: () => 5_000 });
    const ticket = issue();
    const response = await session.handle(redeem({ body: { ticket } }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      expiresAt: 5_000 + 900_000,
      identityFingerprint: cookies.identityFingerprint({ embedder: 'crm', userId: 'u-alice' }),
    });
    const setCookie = response.headers.get('set-cookie')!;
    expect(cookies.authenticate(headersWith(cookiePair(setCookie)))).toMatchObject({
      kind: 'embed',
      userId: 'u-alice',
      embedder: 'crm',
    });
    expect(redeems).toEqual([
      {
        outcome: 'redeemed',
        embedder: 'crm',
        subject: 'alice',
        userId: 'u-alice',
        sessionIdSha256: 'h',
        cookieExpiresAt: new Date(5_000 + 900_000).toISOString(),
      },
    ]);
    expect(JSON.stringify(redeems)).not.toContain(ticket);
  });

  it('cookie 帶不帶 Secure 看 serve 的 listener：走 TLS 帶，走 HTTP 不帶', async () => {
    const setCookie = async (scheme?: 'https:') => {
      const { session, issue } = setup({ ...(scheme !== undefined && { scheme }) });
      const response = await session.handle(redeem({ body: { ticket: issue() } }));
      return response.headers.get('set-cookie')!;
    };
    expect(await setCookie('https:')).toMatch(/; HttpOnly; SameSite=Strict; Secure$/u);
    expect(await setCookie()).toMatch(/; HttpOnly; SameSite=Strict$/u);
  });

  it('HTTP listener 不看 x-forwarded-proto：帶 https 的兌換照樣沒有 Secure', async () => {
    const { session, issue } = setup();
    const response = await session.handle(
      redeem({ body: { ticket: issue() }, headers: { 'x-forwarded-proto': 'https' } }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).not.toContain('Secure');
  });

  it('這一次登入開過對話：200 多帶最新那條的 threadId；問的是票上的身分與登入', async () => {
    const asked: unknown[] = [];
    const { session, cookies, issue } = setup({
      now: () => 5_000,
      latestThread: async (owner) => {
        asked.push(owner);
        return 't-latest';
      },
    });
    const response = await session.handle(redeem({ body: { ticket: issue() } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      expiresAt: 5_000 + 900_000,
      identityFingerprint: cookies.identityFingerprint({ embedder: 'crm', userId: 'u-alice' }),
      threadId: 't-latest',
    });
    expect(asked).toEqual([{ userId: 'u-alice', embedder: 'crm', loginSessionSha256: 'h' }]);
  });

  it('查最新那條失敗：兌換照常，不帶 threadId，講進伺服器日誌', async () => {
    const lines: string[] = [];
    const { session, issue } = setup({
      latestThread: async () => {
        throw new Error('磁碟讀不動');
      },
      warn: (line) => lines.push(line),
    });
    const response = await session.handle(redeem({ body: { ticket: issue() } }));
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('threadId');
    expect(response.headers.get('set-cookie')).not.toBeNull();
    expect(lines.join('\n')).toContain('磁碟讀不動');
  });

  it('同一張票兌換第二次：401 ticket_invalid，不設 cookie，合併計數', async () => {
    const { session, issue, unattributed } = setup();
    const ticket = issue();
    expect((await session.handle(redeem({ body: { ticket } }))).status).toBe(200);
    const again = await session.handle(redeem({ body: { ticket } }));
    expect(again.status).toBe(401);
    expect(await again.json()).toEqual({ error: 'ticket_invalid' });
    expect(again.headers.get('set-cookie')).toBeNull();
    expect(unattributed).toEqual(['redeem']);
  });

  it('沒有這張票與用過的票，回的一模一樣', async () => {
    const { session, issue } = setup();
    const ticket = issue();
    await session.handle(redeem({ body: { ticket } }));
    const used = await session.handle(redeem({ body: { ticket } }));
    const unknown = await session.handle(redeem({ body: { ticket: 'x'.repeat(43) } }));
    expect([used.status, await used.text()]).toEqual([unknown.status, await unknown.text()]);
  });

  it('票過期：401 ticket_expired，記一筆', async () => {
    let monotonic = 0;
    const tickets = new EmbedTicketStore(60_000, 1024, () => monotonic);
    const { session, issue, redeems } = setup({ tickets });
    const ticket = issue();
    monotonic += 60_000;
    const response = await session.handle(redeem({ body: { ticket } }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'ticket_expired' });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(redeems.map((record) => record.outcome)).toEqual(['ticket_expired']);
  });

  it('換票之後對應被撤掉：403 identity_rejected，不設 cookie，記原因', async () => {
    let mapped = true;
    const identity: EmbedIdentityResolver = {
      resolve: () =>
        mapped
          ? { kind: 'accepted', userId: 'u-alice' }
          : { kind: 'rejected', reason: 'not_mapped' },
    };
    const { session, issue, redeems } = setup({ identity });
    const ticket = issue();
    mapped = false;
    const response = await session.handle(redeem({ body: { ticket } }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'identity_rejected' });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(redeems).toMatchObject([{ outcome: 'identity_rejected', reason: 'not_mapped' }]);
  });

  it('換票之後對應到別人：403，原因是 user_changed', async () => {
    const identity: EmbedIdentityResolver = {
      resolve: () => ({ kind: 'accepted', userId: 'u-bob' }),
    };
    const { session, issue, redeems } = setup({ identity });
    const response = await session.handle(redeem({ body: { ticket: issue() } }));
    expect(response.status).toBe(403);
    expect(redeems).toMatchObject([{ outcome: 'identity_rejected', reason: 'user_changed' }]);
  });

  it.each([
    ['content-type 不是 JSON', { contentType: 'text/plain' }, 'content_type'],
    ['不是 JSON', { rawBody: '{' }, 'body_json'],
    ['沒有 ticket', { body: {} }, 'body_shape'],
    ['多欄位', { body: { ticket: 't', extra: 1 } }, 'body_shape'],
    ['ticket 不是字串', { body: { ticket: 1 } }, 'body_shape'],
    ['ticket 太長', { body: { ticket: 'a'.repeat(257) } }, 'body_shape'],
    ['本文超過上限', { rawBody: ' '.repeat(MAX_SESSION_BODY_BYTES + 1) }, 'body_too_large'],
  ])('本文不對（%s）：400，合併計數、不寫一筆一行', async (_name, init, reason) => {
    const { session, redeems, unattributed } = setup();
    const response = await session.handle(redeem(init));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'bad_request', reason });
    expect(redeems).toEqual([]);
    expect(unattributed).toEqual(['redeem']);
  });

  it('圍欄先於一切：Host 不是 loopback 回 403，票不會被用掉', async () => {
    const { session, tickets, issue, unattributed } = setup();
    const ticket = issue();
    const response = await session.handle(redeem({ body: { ticket }, host: 'evil.example' }));
    expect(response.status).toBe(403);
    expect(tickets.size).toBe(1);
    expect(unattributed).toEqual([]);
  });

  it('只收 POST', async () => {
    const { session } = setup();
    const response = await session.handle(redeem({ method: 'GET' }));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('稽核寫不進去：500，不設 cookie', async () => {
    const { session, issue, failNextWrite } = setup();
    const ticket = issue();
    failNextWrite();
    const response = await session.handle(redeem({ body: { ticket } }));
    expect(response.status).toBe(500);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('兌換成功才記續期：稽核寫不進去的那一次，已開的下行手上那顆過期了照樣不算續上', async () => {
    let now = 0;
    const { session, cookies, issue, failNextWrite } = setup({ now: () => now });
    const login = { embedder: 'crm', subject: 'alice', userId: 'u-alice', sessionIdSha256: 'h' };
    const old = headersWith(cookiePair(cookies.issue(AUTHORITY, login, false).setCookie));
    now += 840_000;
    failNextWrite();
    expect((await session.handle(redeem({ body: { ticket: issue() } }))).status).toBe(500);
    now += 60_000;
    expect(cookies.recheckOpenStream(old)).toEqual({ ok: false, reason: 'expired' });

    now -= 60_000;
    expect((await session.handle(redeem({ body: { ticket: issue() } }))).status).toBe(200);
    now += 60_000;
    expect(cookies.recheckOpenStream(old)).toMatchObject({ ok: true });
  });

  it('續期：同一個人再兌換一張新票，拿到一顆新的 cookie', async () => {
    let now = 0;
    const { session, issue } = setup({ now: () => now });
    const first = await session.handle(redeem({ body: { ticket: issue() } }));
    now += 600_000;
    const second = await session.handle(redeem({ body: { ticket: issue() } }));
    expect(second.status).toBe(200);
    expect(((await second.json()) as { expiresAt: number }).expiresAt).toBeGreaterThan(
      ((await first.json()) as { expiresAt: number }).expiresAt,
    );
    expect(second.headers.get('set-cookie')!.split('=', 1)[0]).toBe(
      first.headers.get('set-cookie')!.split('=', 1)[0],
    );
  });
});
