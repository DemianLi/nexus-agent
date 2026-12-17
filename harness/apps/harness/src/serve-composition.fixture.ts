/**
 * `serve-composition.integration.test.ts` 的子行程：平台換成 `darwin`，擋掉 Cordis（`@nexus/cordis*`、`vendor/` 與
 * `cordis-root`，解析就拋，stderr 寫一行 `[模組圖] 載到 Cordis：…`），照 `serve.ts` 的路叫 `serveMain`。
 */

import { registerHooks } from 'node:module';

const CORDIS = /@nexus\/cordis|\/harness\/vendor\/|\/cordis-root\.(ts|js)$/u;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (CORDIS.test(specifier) || CORDIS.test(resolved.url)) {
      process.stderr.write(`[模組圖] 載到 Cordis：${resolved.url}\n`);
      throw new Error(`測試擋掉 Cordis：${specifier}`);
    }
    return resolved;
  },
});

Object.defineProperty(process, 'platform', { value: 'darwin' });

const { serveMain } = await import('./serve-run.js');
await serveMain();
