// 暫時的量測（#3851 第 3 項）：量完就撤，不進 develop。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { PROCESS_MODEL_UNDER_TEST, startServeUnderTest } from './serve-under-test.fixture.js';

const RUNS = 5;

it('量 start 時間', async () => {
  const rows: Record<string, number | undefined>[] = [];
  for (let run = 0; run < RUNS; run++) {
    const home = mkdtempSync(join(tmpdir(), 'nexus-start-timing-'));
    const t0 = performance.now();
    const at: Record<string, number | undefined> = {};
    const mark = (key: string): void => {
      at[key] ??= Math.round(performance.now() - t0);
    };
    const server = await startServeUnderTest({
      argv: ['--port', '0'],
      env: { [HARNESS_HOME_ENV]: home },
      log: (line) => {
        if (line.includes('[nexus-supervisor]')) mark('supervisor');
        if (/宿主 \d+ ready/u.test(line)) mark('hostReady');
        if (/nexus-agent 在 http/u.test(line)) mark('listening');
        if (/探針：/u.test(line)) mark('disclosed');
      },
    });
    mark('returned');
    rows.push(at);
    await server?.close();
  }
  process.stderr.write(`START_TIMING ${PROCESS_MODEL_UNDER_TEST} ${JSON.stringify(rows)}\n`);
}, 300_000);
