/**
 * 由 serve 服務 `dist`。
 */

import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createWebStaticHandler } from './web-static.js';

const AUTHORITY = 'localhost:8787';
const INDEX = '<!doctype html><title>nexus</title>';
const LOGIN = '<!doctype html><title>login</title>';

const SIGNED_IN = 'nexus-acct-test=signed-in';
/** 只有帶 {@link SIGNED_IN} 的請求算登入；怎麼驗 cookie 是 `accounts/login-sessions.ts` 的事。 */
const isSignedIn = (headers: Headers): boolean => headers.get('cookie') === SIGNED_IN;
const cookie = SIGNED_IN;

const HASHED = [
  'assets/index-BQhdFMY1.js',
  'assets/index-C_dr-2wy.css',
  'assets/KaTeX_Caligraphic-Regular-CTRA-rTL.woff',
];
const NOT_LONG_CACHED = [
  'embed.js',
  'assets/fonts/Geist-OFL.txt',
  'assets/fonts/nested-BQhdFMY1.js',
];

let dist: string;
let handle: (request: Request) => Promise<Response>;

function get(
  path: string,
  init: {
    readonly cookie?: string;
    readonly method?: string;
    readonly ifNoneMatch?: string;
  } = {},
): Request {
  return new Request(`http://${AUTHORITY}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      host: AUTHORITY,
      ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
      ...(init.ifNoneMatch === undefined ? {} : { 'if-none-match': init.ifNoneMatch }),
    },
  });
}

beforeAll(async () => {
  dist = join(await mkdtemp(join(tmpdir(), 'nexus-dist-')), 'dist');
  await mkdir(join(dist, 'assets', 'fonts'), { recursive: true });
  await writeFile(join(dist, 'index.html'), INDEX);
  await writeFile(join(dist, 'assets', 'app.js'), 'console.log(1);');
  await writeFile(join(dist, 'assets', 'app.css'), 'body{}');
  await writeFile(join(dist, 'assets', 'fonts', 'inter.woff2'), 'font');
  await writeFile(join(dist, 'assets', 'data.bin'), 'bin');
  await writeFile(join(dist, 'nexus-chat.d.ts'), 'declare const nexus: 1;');
  await writeFile(join(dist, 'login.html'), LOGIN);
  for (const name of [...HASHED, ...NOT_LONG_CACHED]) await writeFile(join(dist, name), name);
  await writeFile(join(dist, '..', 'secret.txt'), 'outside');

  handle = createWebStaticHandler({ distRoot: dist, isSignedIn });
});

describe('createWebStaticHandler', () => {
  it('/login 沒登入也給（讀 dist/login.html）、不快取；HEAD 只給標頭；沒有那個檔就 404', async () => {
    for (const init of [{}, { cookie }]) {
      const served = await handle(get('/login', init));
      expect(served.status).toBe(200);
      expect(served.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(served.headers.get('cache-control')).toBe('no-store');
      expect(await served.text()).toBe(LOGIN);
    }
    const head = await handle(get('/login', { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const missing = createWebStaticHandler({ distRoot: join(dist, 'assets'), isSignedIn });
    expect((await missing(get('/login'))).status).toBe(404);
  });

  it('index 沒登入：GET 與 HEAD 都 303 到相對的 ./login、不快取、沒有本文', async () => {
    for (const path of ['/', '/index.html']) {
      for (const method of ['GET', 'HEAD']) {
        const denied = await handle(get(path, { method }));
        expect({ path, method, status: denied.status }).toEqual({ path, method, status: 303 });
        expect(denied.headers.get('location')).toBe('./login');
        expect(denied.headers.get('cache-control')).toBe('no-store');
        expect(denied.headers.get('set-cookie')).toBeNull();
        expect(await denied.text()).toBe('');
      }
    }
    // 放在反向代理的子路徑底下：瀏覽器對著 `/nexus/` 解析，回到同一層的登入頁。
    expect(new URL('./login', 'https://app.example/nexus/').href).toBe(
      'https://app.example/nexus/login',
    );
  });

  it('index 登入了：給 index.html，帶 cache-control: no-store', async () => {
    for (const path of ['/', '/index.html']) {
      const served = await handle(get(path, { cookie }));
      expect(served.status).toBe(200);
      expect(served.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(served.headers.get('cache-control')).toBe('no-store');
      expect(await served.text()).toBe(INDEX);
    }
  });

  it('網址上的 ?token= 沒有特殊意義：沒登入照樣 303 到登入頁、不發 cookie；登入了照樣給 index', async () => {
    for (const path of ['/?token=wrong', '/?token=a&token=b', '/index.html?token=x']) {
      const denied = await handle(get(path));
      expect({ path, status: denied.status }).toEqual({ path, status: 303 });
      expect(denied.headers.get('location')).toBe('./login');
      expect(denied.headers.get('set-cookie')).toBeNull();
      const served = await handle(get(path, { cookie }));
      expect({ path, status: served.status }).toEqual({ path, status: 200 });
      expect(served.headers.get('set-cookie')).toBeNull();
    }
  });

  it('其他檔案公開，依副檔名給 content-type', async () => {
    const cases: readonly [string, string, string][] = [
      ['/assets/app.js', 'text/javascript; charset=utf-8', 'console.log(1);'],
      ['/assets/app.css', 'text/css; charset=utf-8', 'body{}'],
      ['/assets/fonts/inter.woff2', 'font/woff2', 'font'],
      ['/assets/data.bin', 'application/octet-stream', 'bin'],
      ['/assets/fonts/Geist-OFL.txt', 'text/plain; charset=utf-8', 'assets/fonts/Geist-OFL.txt'],
      ['/nexus-chat.d.ts', 'text/plain; charset=utf-8', 'declare const nexus: 1;'],
    ];
    for (const [path, type, body] of cases) {
      const response = await handle(get(path));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(type);
      expect(response.headers.get('cache-control')).toBe('no-cache');
      expect(await response.text()).toBe(body);
    }
  });

  it('assets/ 底下帶雜湊的資產：GET 與 HEAD 都長快取加 immutable', async () => {
    for (const name of HASHED) {
      for (const method of ['GET', 'HEAD']) {
        const served = await handle(get(`/${name}`, { method }));
        expect({ name, method, cache: served.headers.get('cache-control') }).toEqual({
          name,
          method,
          cache: 'public, max-age=31536000, immutable',
        });
        expect(served.headers.get('etag')).toBeNull();
      }
    }
  });

  it('固定檔名的檔（embed.js、字型授權、assets 子目錄裡的）帶 no-cache 與弱 ETag', async () => {
    for (const name of NOT_LONG_CACHED) {
      for (const method of ['GET', 'HEAD']) {
        const served = await handle(get(`/${name}`, { method }));
        expect({
          name,
          status: served.status,
          cache: served.headers.get('cache-control'),
        }).toEqual({ name, status: 200, cache: 'no-cache' });
        expect(served.headers.get('etag')).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
      }
    }
  });

  it('If-None-Match 對得上：304、不帶本體', async () => {
    const etag = (await handle(get('/embed.js'))).headers.get('etag') ?? '';
    for (const method of ['GET', 'HEAD']) {
      const again = await handle(get('/embed.js', { method, ifNoneMatch: etag }));
      expect(again.status).toBe(304);
      expect(again.headers.get('etag')).toBe(etag);
      expect(again.headers.get('cache-control')).toBe('no-cache');
      expect(again.body).toBeNull();
    }
  });

  it('檔案改了：舊 ETag 拿到 200 的新內容與新 ETag', async () => {
    const file = join(dist, 'embed-changing.js');
    await writeFile(file, 'old');
    const etag = (await handle(get('/embed-changing.js'))).headers.get('etag') ?? '';
    await writeFile(file, 'new');
    const after = await handle(get('/embed-changing.js', { ifNoneMatch: etag }));
    expect(after.status).toBe(200);
    expect(after.headers.get('etag')).not.toBe(etag);
    expect(await after.text()).toBe('new');
  });

  it('直接打 /login.html 也不快取', async () => {
    const served = await handle(get('/login.html'));
    expect(served.status).toBe(200);
    expect(served.headers.get('cache-control')).toBe('no-store');
  });

  it('不存在的雜湊檔名回 404、不帶快取標頭', async () => {
    const missing = await handle(get('/assets/index-DEADBEEF.js'));
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBeNull();
  });

  it('找不到、是目錄、中間不是目錄：404', async () => {
    for (const path of ['/missing.js', '/assets', '/assets/app.js/child']) {
      expect((await handle(get(path))).status).toBe(404);
    }
  });

  it('解碼後跑出 dist：403，讀不到外面的檔', async () => {
    for (const path of [
      '/..%2Fsecret.txt',
      '/assets/..%2F..%2Fsecret.txt',
      '/%2E%2E%2Fsecret.txt',
    ]) {
      const response = await handle(get(path, { cookie }));
      expect(response.status).toBe(403);
      expect(await response.text()).toBe('');
    }
  });

  it('不是 GET／HEAD 回 405；HEAD 只給標頭', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      for (const path of ['/assets/app.js', '/', '/login']) {
        expect((await handle(get(path, { method, cookie }))).status).toBe(405);
      }
    }
    const head = await handle(get('/assets/app.js', { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await head.text()).toBe('');
    const headIndex = await handle(get('/', { method: 'HEAD', cookie }));
    expect(headIndex.status).toBe(200);
    expect(await headIndex.text()).toBe('');
  });

  it('百分比編碼解不開、讀檔失敗（找不到以外）：往外拋，交給 wire-server 回 400', async () => {
    await expect(handle(get('/%E0%A4%A'))).rejects.toThrow(URIError);
    if (process.platform !== 'win32') {
      const locked = join(dist, 'assets', 'locked.js');
      await writeFile(locked, 'secret');
      await chmod(locked, 0o000);
      try {
        await expect(handle(get('/assets/locked.js'))).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        await chmod(locked, 0o600);
      }
    }
  });

  it('dist 還沒 build：index 與資產都是 404，不拋', async () => {
    const empty = createWebStaticHandler({ distRoot: join(dist, 'not-built'), isSignedIn });
    expect((await empty(get('/', { cookie }))).status).toBe(404);
    expect((await empty(get('/assets/app.js'))).status).toBe(404);
    expect((await empty(get('/login'))).status).toBe(404);
    // 登入檢查仍然排在讀檔之前。
    expect((await empty(get('/'))).status).toBe(303);
  });
});

const INLINE = '\n      (function () {\n        document.title = "x";\n      })();\n    ';
const sourceOf = (script: string): string =>
  `'sha256-${createHash('sha256').update(script).digest('base64')}'`;
const pageWith = (script: string): string =>
  `<!doctype html><script>${script}</script><script type="module" src="./assets/app.js"></script>`;

describe('HTML 的安全標頭', () => {
  let root: string;
  let serve: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'nexus-csp-'));
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), pageWith(INLINE));
    await writeFile(join(root, 'login.html'), pageWith(INLINE.replaceAll('\n', '\r\n')));
    await writeFile(join(root, 'bare.html'), '<!doctype html><title>bare</title>');
    await writeFile(join(root, 'assets', 'app.js'), 'console.log(1);');
    serve = createWebStaticHandler({ distRoot: root, isSignedIn });
  });

  const csp = (scripts: string): string =>
    `script-src ${scripts}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`;

  it('index、/login、直接打 login.html：拒絕被框住，內嵌腳本列 hash（GET 與 HEAD）', async () => {
    for (const path of ['/', '/index.html', '/login', '/login.html']) {
      for (const method of ['GET', 'HEAD']) {
        const served = await serve(get(path, { cookie, method }));
        expect({
          path,
          method,
          frame: served.headers.get('x-frame-options'),
          csp: served.headers.get('content-security-policy'),
        }).toEqual({ path, method, frame: 'DENY', csp: csp(`'self' ${sourceOf(INLINE)}`) });
      }
    }
  });

  it("沒有內嵌腳本的 HTML：script-src 只有 'self'", async () => {
    const served = await serve(get('/bare.html'));
    expect(served.headers.get('content-security-policy')).toBe(csp("'self'"));
    expect(served.headers.get('x-frame-options')).toBe('DENY');
  });

  it('不是 HTML 的資產不帶這兩個標頭', async () => {
    const served = await serve(get('/assets/app.js'));
    expect(served.status).toBe(200);
    expect(served.headers.get('content-security-policy')).toBeNull();
    expect(served.headers.get('x-frame-options')).toBeNull();
  });
});
