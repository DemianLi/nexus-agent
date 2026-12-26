/**
 * 看守程式與起 serve 的工具的測試共用：假 serve 的腳本。假 serve 一開跑就把 pid 寫進檔，40 秒後自己結束。
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, expect } from 'vitest';

import { isAlive, readPidFile, signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

/** 印出網址、收登入的假 serve。`login` 是登入回的狀態碼。 */
export function listening(login: 200 | 500): string {
  return `
    import { createServer } from 'node:http';
    import { mkdirSync } from 'node:fs';
    mkdirSync(process.env.NEXUS_AGENT_HOME, { recursive: true });
    const server = createServer((req, res) => {
      res.writeHead(${String(login)}, { 'set-cookie': 'session=fake; Path=/' });
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      console.log('nexus-agent 在 http://127.0.0.1:' + server.address().port + '/');
    });
  `;
}

export function useFakes() {
  const temps = useTempDirs();
  const pidFiles: string[] = [];

  afterEach(async () => {
    for (const file of pidFiles.splice(0)) {
      // 沒寫出 pid 的就是沒起來。
      await readPidFile(file, 100).then(
        (pid) => signalPid(pid, 'SIGKILL'),
        () => false,
      );
    }
  });

  return {
    temps,
    /**
     * 寫一支假 serve。`body` 接在記 pid 與到期之後。
     *
     * @returns 腳本路徑、等它寫好 pid 的函式。
     */
    fake(body = ''): { script: string; dir: string; pid: () => Promise<number> } {
      const dir = temps.tempDir('nexus-fake-serve-');
      const script = join(dir, 'serve.mjs');
      const pidFile = join(dir, 'pid');
      pidFiles.push(pidFile);
      writeFileSync(
        script,
        `import { writeFileSync as record } from 'node:fs';
         record(${JSON.stringify(pidFile)}, String(process.pid));
         setTimeout(() => process.exit(99), 40_000);
         ${body}`,
      );
      return { script, dir, pid: () => readPidFile(pidFile, 20_000) };
    },
    /** 這個 pid 在 `withinMs` 內不在了。 */
    async gone(pid: number, withinMs = 10_000): Promise<void> {
      await expect.poll(() => isAlive(pid), { timeout: withinMs, interval: 20 }).toBe(false);
    },
  };
}
