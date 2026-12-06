import { describe, expect, it } from 'vitest';

import { forwardedPrincipal, PRINCIPAL_HEADER, principalHeaders } from './forwarded-principal.js';
import { principalMayReach } from './wire-principal.js';
import type { AccountPrincipal, EmbedPrincipal } from './wire-principal.js';

const EMBED: EmbedPrincipal = {
  kind: 'embed',
  embedder: 'portal',
  subject: 'alice@example',
  userId: 'u-1',
  sessionIdSha256: 'a'.repeat(64),
};

const ACCOUNT: AccountPrincipal = {
  kind: 'account',
  accountId: 'alice',
  role: 'developer-admin',
  loginId: 'L'.repeat(22),
};

describe('forwarded-principal', () => {
  it('嵌入身分來回一致；主機擁有者不帶標頭，對話行程讀成擁有者', () => {
    expect(forwardedPrincipal(new Headers(principalHeaders(EMBED)))).toEqual(EMBED);
    expect(principalHeaders({ kind: 'owner' })).toEqual({});
    expect(forwardedPrincipal(new Headers())).toEqual({ kind: 'owner' });
  });

  it('解不開、種類不對、欄位缺或多：當成沒認證，不退回擁有者', () => {
    const bad = [
      'not-json',
      encodeURIComponent(JSON.stringify({ kind: 'owner' })),
      encodeURIComponent(JSON.stringify({ ...EMBED, userId: undefined })),
      encodeURIComponent(JSON.stringify({ ...EMBED, userId: '' })),
      encodeURIComponent(JSON.stringify({ ...EMBED, extra: 'x' })),
    ];
    for (const value of bad) {
      expect(forwardedPrincipal(new Headers({ [PRINCIPAL_HEADER]: value }))).toBeUndefined();
    }
  });

  it('帳號身分來回一致，而且不會被讀成擁有者', () => {
    const headers = principalHeaders(ACCOUNT);
    expect(Object.keys(headers)).toEqual([PRINCIPAL_HEADER]);
    expect(forwardedPrincipal(new Headers(headers))).toEqual(ACCOUNT);
  });

  it('帳號身分的欄位缺、多、空、角色不認得：當成沒認證，不退回擁有者', () => {
    const bad = [
      { ...ACCOUNT, accountId: undefined },
      { ...ACCOUNT, loginId: '' },
      { ...ACCOUNT, extra: 'x' },
      { ...ACCOUNT, role: 'root' },
      { ...ACCOUNT, role: 7 },
      { kind: 'account' },
    ];
    for (const value of bad) {
      const header = encodeURIComponent(JSON.stringify(value));
      expect(forwardedPrincipal(new Headers({ [PRINCIPAL_HEADER]: header }))).toBeUndefined();
    }
  });

  it('帳號身分在過渡期跟擁有者一樣打得到所有路徑；嵌入身分只打得到 /embed/', () => {
    expect(principalMayReach(ACCOUNT, '/threads')).toBe(true);
    expect(principalMayReach({ kind: 'owner' }, '/threads')).toBe(true);
    expect(principalMayReach(EMBED, '/threads')).toBe(false);
    expect(principalMayReach(EMBED, '/embed/threads')).toBe(true);
  });
});
