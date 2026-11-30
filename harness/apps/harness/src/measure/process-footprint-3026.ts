import { spawnSync } from 'node:child_process';

const mb = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10;

const phase = process.argv[2];
if (phase === 'bare') {
  console.log(JSON.stringify({ phase, rssMb: mb(process.memoryUsage().rss) }));
} else if (phase === 'plugins') {
  const { shippedServePlugins } = await import('../fixtures.js');
  const started = performance.now();
  const plugins = await shippedServePlugins();
  const elapsedMs = Math.round(performance.now() - started);
  global.gc?.();
  const usage = process.memoryUsage();
  console.log(
    JSON.stringify({
      phase,
      rows: plugins.length,
      loadMs: elapsedMs,
      rssMb: mb(usage.rss),
      heapUsedMb: mb(usage.heapUsed),
    }),
  );
} else {
  for (const which of ['bare', 'plugins'])
    for (let run = 0; run < 5; run += 1) {
      const out = spawnSync(
        process.execPath,
        ['--expose-gc', '--import', 'tsx', import.meta.filename, which],
        { encoding: 'utf8' },
      );
      process.stdout.write(out.stdout);
      if (out.status !== 0) process.stderr.write(out.stderr);
    }
}
