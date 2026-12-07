/**
 * 瀏覽器 cookie 的共用小工具：帳號登入（`accounts/login-sessions.ts`）與嵌入 cookie（`embed/session.ts`）都用它們。
 *
 * 瀏覽器的身分只來自帳號登入；沒有行程啟動 token、也沒有不經帳號就換得到擁有者身分的 cookie。
 * 這一層**防的是同一台機器上的其他使用者與行程**，跟 `request-trust.ts` 那道 Host／Origin 圍欄防的
 * DNS rebinding 是兩件事：圍欄不建立身分，curl 帶一個 loopback 的 Host 就過得去；過了圍欄之後，
 * wire 的每一條路由都能操作 agent。部署主機是多人共用的。
 *
 * 簽章 cookie 的格式是 `<標籤>.<body>.<HMAC-SHA256>`，body 是 base64url 的 JSON；authority（`Host` 正規化）
 * 綁進 cookie 名字與簽章——cookie 不分 port，同一台機器不同 port 上的 serve 因此各有各的名字、不會互相蓋掉。
 * 簽章用 `timingSafeEqual` 比，只收 canonical 的 base64url。
 */

import { timingSafeEqual } from 'node:crypto';

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

/** base64url 編碼（`embed/session.ts` 的嵌入 cookie 共用）。 */
export function encodeBase64Url(value: Uint8Array): string {
  return Buffer.from(value).toString('base64url');
}

/** 只收 canonical 的 base64url。 */
function decodeBase64Url(value: string): Buffer | undefined {
  if (!BASE64URL_PATTERN.test(value)) return undefined;
  const decoded = Buffer.from(value, 'base64url');
  return encodeBase64Url(decoded) === value ? decoded : undefined;
}

/** 正規化過的請求 authority：cookie 名字與簽章裡的 audience 都用它。Host 缺或解析不了回 `undefined`。 */
export function requestAuthority(headers: Headers): string | undefined {
  const host = headers.get('host') ?? undefined;
  if (host === undefined) return undefined;
  try {
    return new URL(`http://${host}`).host;
  } catch {
    // Host 解析不了：沒有 authority，當作沒認證。
    return undefined;
  }
}

/**
 * 常數時間比兩個 token（長度不同直接 false）。`ops-endpoints.ts` 的指標 bearer 比對共用這一支，
 * 兩個出口不各寫一份。
 */
export function tokenMatches(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  return (
    actualBytes.byteLength === expectedBytes.byteLength &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

/** 只找自己產生的那一顆，不實作一般的 Cookie 解碼。 */
export function cookieValue(headerValue: string, name: string): string | undefined {
  for (const segment of headerValue.split(';')) {
    const at = segment.indexOf('=');
    if (at === -1 || segment.slice(0, at).trim() !== name) continue;
    return segment.slice(at + 1).trim();
  }
  return undefined;
}

export function decodeSignedCookie(
  value: string,
  tag: string,
  sign: (body: string) => Buffer,
): unknown {
  const parts = value.split('.');
  const [version, body, encodedSignature] = parts;
  if (
    parts.length !== 3 ||
    version !== tag ||
    body === undefined ||
    encodedSignature === undefined
  ) {
    return undefined;
  }
  const actual = decodeBase64Url(encodedSignature);
  if (actual === undefined) return undefined;
  const expected = sign(body);
  if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) {
    return undefined;
  }
  try {
    const bytes = decodeBase64Url(body);
    return bytes === undefined ? undefined : (JSON.parse(bytes.toString('utf8')) as unknown);
  } catch {
    return undefined;
  }
}
