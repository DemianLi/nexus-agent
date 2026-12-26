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
