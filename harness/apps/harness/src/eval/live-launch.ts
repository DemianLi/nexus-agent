import { installLaunchProxy } from '../http-proxy-boot.js';
import { LIVE_API_KEY_ENV, loadLiveLaunchEnv, type LiveLaunch } from '../live-model.js';
import { liveModelConfigSchema, streamRetryOptionsOf } from '../settings/live-model.js';

export const EVAL_RETRY_POLICY = streamRetryOptionsOf(liveModelConfigSchema.parse({}).retryPolicy);

export function loadEvalEnv(): LiveLaunch {
  const env = loadLiveLaunchEnv({ store: false });
  env.assertKeyLocated(LIVE_API_KEY_ENV);
  return env;
}

export async function startEvalNetwork(env: LiveLaunch): Promise<void> {
  const keySource = env.keySourceOf(LIVE_API_KEY_ENV);
  if (keySource !== undefined) console.error(keySource);
  await installLaunchProxy(env.launchEnv, (message) => console.error(message));
}

export async function prepareEvalLaunch(): Promise<LiveLaunch> {
  const env = loadEvalEnv();
  await startEvalNetwork(env);
  return env;
}
