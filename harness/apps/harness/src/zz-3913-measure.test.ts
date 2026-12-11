/** #3913 量測用，只在量測分支，不合併。 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, it } from 'vitest';

import { bodyLog } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { PROCESS_MODEL_UNDER_TEST, startServeUnderTest } from './serve-under-test.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const { tempDir } = useTempDirs();
const ITERATIONS = Number(process.env.MEASURE_ITERATIONS ?? '20');

describe('#3913 close() 分段量測', () => {
  it('立刻關 vs 等 4 秒再關', async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      for (const waitMs of PROCESS_MODEL_UNDER_TEST === 'per-thread' ? [0, 4000] : [0]) {
        const base = tempDir('nexus-m-');
        chmodSync(base, 0o700);
        const home = join(base, 'home');
        const cwd = join(base, 'project');
        mkdirSync(home, { mode: 0o700 });
        mkdirSync(cwd);
        const patch = join(base, 'patch.yml');
        writeFileSync(patch, '- id: ops-endpoints\n  config:\n    probes:\n      drainMs: 2000\n');
        const server = (await startServeUnderTest({
          argv: ['--port', '0', '--patch', patch],
          log: bodyLog([]),
          env: { [HARNESS_HOME_ENV]: home },
          cwd,
        }))!;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        const t0 = Date.now();
        await server.close();
        const closeMs = Date.now() - t0;
        let records = '';
        if (PROCESS_MODEL_UNDER_TEST === 'per-thread') {
          const audit = await readFile(join(home, 'supervisor-audit.jsonl'), 'utf8');
          records = audit
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .map(
              (r) =>
                `${String(r.role ?? r.event)}@+${String(Number(r.ts_ms) - t0)}(${String(r.cause ?? '')} code=${String(r.exit_code)} sig=${String(r.signal)})`,
            )
            .join(' ');
        }
        process.stdout.write(
          `MEASURE model=${PROCESS_MODEL_UNDER_TEST} i=${String(i)} wait=${String(waitMs)} close=${String(closeMs)} ${records}\n`,
        );
      }
    }
  }, 600_000);
});
