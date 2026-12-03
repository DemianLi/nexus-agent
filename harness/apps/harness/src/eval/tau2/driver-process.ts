/**
 * 起 `driver.py` 子行程。τ² 的 repo 與 venv 在版控外（外層 `references/`），路徑由呼叫端給。
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { driverMessageSchema } from './protocol.js';
import type { DriverCommand, DriverMessage, Tau2Driver } from './protocol.js';

export interface DriverProcessOptions {
  /** venv 裡的 python。 */
  readonly python: string;
  /** τ² repo 的根目錄。 */
  readonly tau2Root: string;
  /** 給使用者模擬器的金鑰（litellm 的 `OPENAI_API_KEY`）；離線不給。 */
  readonly apiKey?: string;
}

export const DRIVER_SCRIPT = fileURLToPath(new URL('./driver.py', import.meta.url));

/**
 * 子行程拿到的環境：只留跑 Python 需要的幾項，再加關掉執行期下載的開關。
 * 不繼承父行程整份環境，免得別的憑證跟著進到 τ² 與 litellm。
 */
export function driverEnvironment(
  parent: NodeJS.ProcessEnv,
  apiKey: string | undefined,
): NodeJS.ProcessEnv {
  const kept = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'SSL_CERT_FILE', 'TAU2_LOG_LEVEL'];
  const env: NodeJS.ProcessEnv = {};
  for (const name of kept) if (parent[name] !== undefined) env[name] = parent[name];
  return {
    ...env,
    PYTHONDONTWRITEBYTECODE: '1',
    LITELLM_LOCAL_MODEL_COST_MAP: 'True',
    HF_HUB_OFFLINE: '1',
    // 使用者模擬器只打本機的計數代理，不能被 shell 裡的代理設定帶走。
    NO_PROXY: '127.0.0.1,localhost',
    ...(apiKey === undefined ? {} : { OPENAI_API_KEY: apiKey }),
  };
}

export function startDriverProcess(options: DriverProcessOptions): Tau2Driver {
  const child = spawn(options.python, [DRIVER_SCRIPT, `${options.tau2Root}/src`], {
    env: driverEnvironment(process.env, options.apiKey),
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let failure: Error | undefined;
  child.on('error', (error) => {
    failure = error;
  });
  const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));

  return {
    send(command: DriverCommand): void {
      child.stdin.write(`${JSON.stringify(command)}\n`);
    },
    async next(): Promise<DriverMessage> {
      const line = await lines.next();
      if (line.done === true) {
        throw new Error(`τ² 子行程結束了${failure === undefined ? '' : `：${failure.message}`}`);
      }
      return driverMessageSchema.parse(JSON.parse(line.value));
    },
    async close(): Promise<void> {
      child.stdin.end();
      const killer = setTimeout(() => child.kill(), 5_000);
      await exited;
      clearTimeout(killer);
    },
  };
}
