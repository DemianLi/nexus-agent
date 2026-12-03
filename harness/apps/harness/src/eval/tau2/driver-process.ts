import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { driverMessageSchema } from './protocol.js';
import type { DriverCommand, DriverMessage, Tau2Driver } from './protocol.js';

export interface DriverProcessOptions {
  readonly python: string;
  readonly tau2Root: string;
  readonly apiKey?: string;
}

export const DRIVER_SCRIPT = fileURLToPath(new URL('./driver.py', import.meta.url));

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
