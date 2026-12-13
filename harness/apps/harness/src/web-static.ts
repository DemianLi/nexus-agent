/**
 * 由 serve 服務 `web` 建置好的 `dist`。
 *
 * **規則**：
 *
 * - 不是 `GET`／`HEAD` 回 405；
 * - 解出來的路徑跑出 `dist` 回 403；
 * - `/` 與 `/index.html` 先驗帳號登入，都在讀 index 之前：沒登入回 303 到相對的 `./login`（寫相對的：放在反向代理的子路徑
 *   底下時 serve 看不到前綴，瀏覽器對著 `/nexus/` 解析才回得到 `/nexus/login`），登入了才給 index，而且帶 `cache-control: no-store`
 *   （登出之後按上一頁，瀏覽器要重問 serve，不能從快取還原出對話）；
 * - `/login` 是登入頁，沒登入也給（讀 `dist/login.html`；沒有就 404），不快取；
 * - 其他檔案公開，依副檔名給 content-type；不存在、是目錄、路徑中間不是目錄回 404。
 * - 給出檔案時的快取：HTML 一律 `no-store`；`dist/assets/` 那一層裡檔名帶雜湊的資產長快取加 `immutable`（內容一變
 *   檔名就變）；其餘（`embed.js`、字型授權全文這些固定檔名的）帶 `cache-control: no-cache` 與對內容算的弱 ETag，
 *   `If-None-Match` 跟它一字不差就回不帶本體的 304。403、404 不帶。
 * - HTML（含 `/login`）另帶 `x-frame-options: DENY` 與 CSP，`script-src` 是 `'self'` 加這份 HTML 裡內嵌腳本的雜湊。
 *
 * **dist 存不存在在請求當下才判**：沒 build 的時候 serve 照樣起得來，index 回 404。
 *
 * **其他失敗往外拋**：百分比編碼解不開、「找不到」以外的檔案系統錯誤，交給 `wire-server.ts`
 * 那道最後防線記一筆、回 400。
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path';

const HTML_MIME = 'text/html; charset=utf-8';

const LOGIN_PAGE_PATH = '/login';
const LOGIN_PAGE_FILE = 'login.html';
const LOGIN_PAGE_REDIRECT = './login';

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

const INLINE_SCRIPT = /<script(?![^>]*\ssrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;

/** Vite 產出的資產檔名：`<名字>-<8 碼雜湊>.<副檔名>`。 */
const HASHED_ASSET_NAME = /-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;

/** 副檔名對照表，含 `dist` 裡實際會出現的字型與圖檔。 */
const MIME: Readonly<Record<string, string>> = {
  '.html': HTML_MIME,
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  // `nexus-chat.d.ts`：給 `text/plain`，瀏覽器直接開是顯示、不是下載。
  '.ts': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.map': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** 只有這幾種算「找不到」；其他檔案系統失敗照拋（見檔頭）。 */
const STATIC_MISS_CODES: ReadonlySet<string | undefined> = new Set(['ENOENT', 'EISDIR', 'ENOTDIR']);

function cacheHeadersOf(target: string, assetsRoot: string, body: Buffer): Record<string, string> {
  if (dirname(target) === assetsRoot && HASHED_ASSET_NAME.test(basename(target))) {
    return { 'cache-control': IMMUTABLE_CACHE };
  }
  // 弱：`--compression gzip` 會改傳輸的位元組。
  const etag = `W/"${createHash('sha1').update(body).digest('base64url')}"`;
  return { 'cache-control': 'no-cache', etag };
}

function htmlHeaders(html: Buffer): Record<string, string> {
  // 瀏覽器解析時把 CRLF 併成 LF，雜湊要對併完的內容算。
  const text = html.toString('utf8').replace(/\r\n?/g, '\n');
  const hashes = [...text.matchAll(INLINE_SCRIPT)].map(
    ([, script = '']) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`,
  );
  return {
    'content-type': HTML_MIME,
    'cache-control': 'no-store',
    'content-security-policy': [
      ['script-src', "'self'", ...hashes].join(' '),
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'x-frame-options': 'DENY',
  };
}

export interface WebStaticOptions {
  readonly distRoot: string;
  /** 這個請求的標頭驗得出一個可以進對話的登入嗎（「必須改密碼」的登入不算）。只有 index 那一格問它。 */
  readonly isSignedIn: (headers: Headers) => boolean;
}

function isStaticMiss(error: unknown): boolean {
  return STATIC_MISS_CODES.has((error as NodeJS.ErrnoException | null)?.code);
}

/**
 * @param options - `dist` 的位置與 index 的認證。
 * @returns `(Request) => Response`。解不開的網址與「找不到」以外的讀檔失敗會拋，交給 `wire-server.ts`。
 */
export function createWebStaticHandler(
  options: WebStaticOptions,
): (request: Request) => Promise<Response> {
  const distRoot = resolve(options.distRoot);
  const distIndex = join(distRoot, 'index.html');
  const assetsRoot = join(distRoot, 'assets');

  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405 });
    }
    // 解不開的百分比編碼（例如孤立的 `%`）在這裡拋：見檔頭最後一段。
    const pathname = decodeURIComponent(new URL(request.url).pathname);
    if (pathname === LOGIN_PAGE_PATH) {
      try {
        const page = await readFile(join(distRoot, LOGIN_PAGE_FILE));
        return new Response(request.method === 'HEAD' ? null : page, {
          status: 200,
          headers: htmlHeaders(page),
        });
      } catch (error) {
        if (isStaticMiss(error)) return new Response(null, { status: 404 });
        throw error;
      }
    }
    const target = resolve(normalize(join(distRoot, pathname)));
    // `sep` 而不是 '/'：Windows 上 resolve() 給的是反斜線。
    if (target !== distRoot && !target.startsWith(distRoot + sep)) {
      return new Response(null, { status: 403 });
    }
    const isIndex = target === distRoot || target === distIndex;
    if (isIndex && !options.isSignedIn(request.headers)) {
      return new Response(null, {
        status: 303,
        headers: { location: LOGIN_PAGE_REDIRECT, 'cache-control': 'no-store' },
      });
    }
    let body: Buffer;
    try {
      body = await readFile(isIndex ? distIndex : target);
    } catch (error) {
      if (isStaticMiss(error)) return new Response(null, { status: 404 });
      throw error;
    }
    const type = isIndex ? HTML_MIME : (MIME[extname(target)] ?? 'application/octet-stream');
    let headers: Record<string, string>;
    if (type === HTML_MIME) {
      headers = htmlHeaders(body);
    } else {
      const cache = cacheHeadersOf(target, assetsRoot, body);
      if (cache.etag !== undefined && request.headers.get('if-none-match') === cache.etag) {
        return new Response(null, { status: 304, headers: cache });
      }
      headers = { 'content-type': type, ...cache };
    }
    return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers });
  };
}
