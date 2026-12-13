import { spawn } from 'node:child_process';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

export const ORPHANING_SERVE_EXIT_CODE = 3;
const SETTLE_AFTER_EXIT_MS = 1000;

export function spawnOrphaningServe(stream: 1 | 2) {
  const stdio =
    stream === 1 ? "['ignore', 'inherit', 'ignore']" : "['ignore', 'ignore', 'inherit']";
  const code = [
    "const { spawn } = require('node:child_process');",
    `const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ${stdio} });`,
    'orphan.unref();',
    `require('node:fs').writeSync(${String(stream)}, 'orphan=' + orphan.pid + '\\n');`,
    `process.exit(${String(ORPHANING_SERVE_EXIT_CODE)});`,
  ].join('\n');
  return spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
}

export function killOrphan(output: string): void {
  const pid = /orphan=(\d+)/u.exec(output)?.[1];
  if (pid === undefined) throw new Error(`輸出裡沒有孫行程的 pid：${output}`);
  signalPid(Number(pid), 'SIGKILL');
}

export async function rejectionSoonAfterExit(
  proc: ReturnType<typeof spawnOrphaningServe>,
  url: Promise<string>,
): Promise<string> {
  const settled = url.then(
    (value) => `resolved ${value}`,
    (error: unknown) => String(error),
  );
  await new Promise((resolve) => proc.once('exit', resolve));
  let timer: NodeJS.Timeout | undefined;
  const stuck = new Promise<string>((resolve) => {
    timer = setTimeout(resolve, SETTLE_AFTER_EXIT_MS, 'stuck');
  });
  const result = await Promise.race([settled, stuck]);
  clearTimeout(timer);
  return result;
}
