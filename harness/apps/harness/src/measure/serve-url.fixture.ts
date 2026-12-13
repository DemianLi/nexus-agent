import { spawn } from 'node:child_process';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

/**
 * 不印網址就以 3 結束的假 serve，留一個占著 `stream` 的孫行程。孫行程的 pid 寫在同一條輸出上；
 * `killOrphan` 照收到的 pid 收掉它。
 */
export function spawnOrphaningServe(stream: 1 | 2) {
  const stdio =
    stream === 1 ? "['ignore', 'inherit', 'ignore']" : "['ignore', 'ignore', 'inherit']";
  const code = [
    "const { spawn } = require('node:child_process');",
    `const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ${stdio} });`,
    'orphan.unref();',
    `require('node:fs').writeSync(${String(stream)}, 'orphan=' + orphan.pid + '\\n');`,
    'process.exit(3);',
  ].join('\n');
  return spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
}

export function killOrphan(output: string): void {
  const pid = /orphan=(\d+)/u.exec(output)?.[1];
  if (pid === undefined) throw new Error(`輸出裡沒有孫行程的 pid：${output}`);
  signalPid(Number(pid), 'SIGKILL');
}

/** `exit` 之後 1 秒內要有結果；回傳拒絕訊息。 */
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
    timer = setTimeout(resolve, 1000, 'stuck');
  });
  const result = await Promise.race([settled, stuck]);
  clearTimeout(timer);
  return result;
}
