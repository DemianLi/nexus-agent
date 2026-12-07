/**
 * 瀏覽器 cookie 的共用小工具。帳號 cookie 本身的行為在 `accounts/login-sessions.test.ts`，
 * 密鑰的載入在 `browser-session-secret.test.ts`。
 */

import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  cookieValue,
  decodeSignedCookie,
  encodeBase64Url,
  requestAuthority,
  tokenMatches,
} from './browser-auth.js';

const SECRET = Buffer.alloc(32, 3);
const TAG = 'v1';

const sign = (body: string): Buffer => createHmac('sha256', SECRET).update(body).digest();

function signedValue(payload: unknown, tag = TAG, key = SECRET): string {
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `${tag}.${body}.${encodeBase64Url(createHmac('sha256', key).update(body).digest())}`;
}

describe('encodeBase64Url', () => {
  it('不補 =、用 - 與 _', () => {
    expect(encodeBase64Url(Uint8Array.from([0xfb, 0xff, 0xfe]))).toBe('-__-');
    expect(encodeBase64Url(Uint8Array.from([1]))).toBe('AQ');
  });
});

describe('requestAuthority', () => {
  it('正規化 Host；缺或解析不了回 undefined', () => {
    expect(requestAuthority(new Headers({ host: 'LocalHost:8787' }))).toBe('localhost:8787');
    expect(requestAuthority(new Headers({ host: 'app.example:80' }))).toBe('app.example');
    expect(requestAuthority(new Headers({ host: '127.0.0.1:3080' }))).toBe('127.0.0.1:3080');
    expect(requestAuthority(new Headers())).toBeUndefined();
    expect(requestAuthority(new Headers({ host: 'bad host' }))).toBeUndefined();
  });
});

describe('tokenMatches', () => {
  it('同值才 true；長度不同不拋', () => {
    expect(tokenMatches('abc', 'abc')).toBe(true);
    expect(tokenMatches('abc', 'abd')).toBe(false);
    expect(tokenMatches('abc', 'abcd')).toBe(false);
    expect(tokenMatches('', 'a')).toBe(false);
  });
});

describe('cookieValue', () => {
  it('只找指名的那一顆，名字要完全相同', () => {
    const header = 'a=1; nexus-acct-x=v1.body.sig ; nexus-acct-xy=2';
    expect(cookieValue(header, 'nexus-acct-x')).toBe('v1.body.sig');
    expect(cookieValue(header, 'nexus-acct-xy')).toBe('2');
    expect(cookieValue(header, 'nexus-acct')).toBeUndefined();
    expect(cookieValue('novalue; b', 'novalue')).toBeUndefined();
  });
});

describe('decodeSignedCookie', () => {
  it('同一把鑰匙簽的、標籤對的，解回原本的 JSON', () => {
    const payload = { version: 1, accountId: 'alice' };
    expect(decodeSignedCookie(signedValue(payload), TAG, sign)).toEqual(payload);
  });

  it('標籤不對、段數不對、簽章被改、別把鑰匙簽的、body 不是 JSON：一律 undefined', () => {
    const value = signedValue({ version: 1 });
    const [, body, signature] = value.split('.') as [string, string, string];
    const notJson = encodeBase64Url(Buffer.from('{', 'utf8'));
    const cases = [
      signedValue({ version: 1 }, 'v2'),
      `${TAG}.${body}`,
      `${value}.extra`,
      `${TAG}.${body}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`,
      // 非 canonical 的 base64url（帶 =）不收。
      `${TAG}.${body}.${signature}=`,
      `${TAG}.${body}.%`,
      signedValue({ version: 1 }, TAG, Buffer.alloc(32, 4)),
      `${TAG}.${notJson}.${encodeBase64Url(sign(notJson))}`,
      'broken',
      '',
    ];
    for (const candidate of cases) {
      expect(decodeSignedCookie(candidate, TAG, sign), candidate).toBeUndefined();
    }
  });
});
