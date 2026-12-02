import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import { startCountingProxy } from '../../smoke/counting-proxy.js';
import { installLaunchProxy } from '../../http-proxy-boot.js';
import {
  createLiveModel,
  DEFAULT_LIVE_MODEL_ID,
  LIVE_API_KEY_ENV,
  loadLiveLaunchEnv,
} from '../../live-model.js';
import { liveModelConfigForModel } from '../../settings/live-model.js';

const CAP = 10;

const lookup = tool(() => 'ok', {
  name: 'lookup',
  description: 'Look up one entry by key.',
  schema: z.object({ key: z.string() }),
});

const deferred = tool(() => 'ok', {
  name: 'lookup_deferred',
  description: 'Look up one entry by key (deferred).',
  schema: z.object({ key: z.string() }),
  extras: { defer_loading: true },
});

async function main(): Promise<void> {
  const { credentials, launchEnv, assertKeyLocated } = loadLiveLaunchEnv({ store: false });
  assertKeyLocated(LIVE_API_KEY_ENV);
  await installLaunchProxy(launchEnv, (message) => console.error(message));
  const liveConfig = liveModelConfigForModel(DEFAULT_LIVE_MODEL_ID);
  const proxy = await startCountingProxy({ upstream: liveConfig.baseUrl, cap: CAP });
  try {
    for (const [label, tools] of [
      ['沒有 defer_loading（對照）', [lookup]],
      ['帶 defer_loading: true', [lookup, deferred]],
    ] as const) {
      const model = createLiveModel(
        { ...liveConfig, baseUrl: proxy.baseUrl },
        undefined,
        credentials,
      );
      const bound = (
        model as unknown as {
          bindTools: (t: unknown[]) => { invoke: (m: string) => Promise<unknown> };
        }
      ).bindTools([...tools]);
      try {
        const reply = (await bound.invoke('Reply with the single word: ready.')) as {
          content?: unknown;
          usage_metadata?: { input_tokens?: number };
        };
        console.log(
          `${label}：收下，input_tokens ${String(reply.usage_metadata?.input_tokens)}，回覆 ${JSON.stringify(reply.content).slice(0, 80)}`,
        );
      } catch (error) {
        const e = error as { status?: unknown; message?: unknown };
        console.log(
          `${label}：被拒，status=${String(e.status)}，${String(e.message).slice(0, 200)}`,
        );
      }
    }
    console.log(`出口實際送出 ${proxy.forwardedPosts()} 個 POST／上限 ${CAP}`);
  } finally {
    await proxy.close();
  }
}

await main();
