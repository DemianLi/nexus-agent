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

// `--in-process` 是對照組：走行程內的單一 server（經 Cordis），證明上面的擋法抓得到。
const inProcess = process.argv.indexOf('--in-process');
if (inProcess === -1) {
  const { serveMain } = await import('./serve-run.js');
  await serveMain();
} else {
  process.argv.splice(inProcess, 1);
  const { serveInProcessMain } = await import('./serve-in-process.js');
  await serveInProcessMain();
}
