/** 打真端點的 eval 入口共用的啟動與重試政策。 */

import { installLaunchProxy } from '../http-proxy-boot.js';
import { LIVE_API_KEY_ENV, loadLiveLaunchEnv, type LiveLaunch } from '../live-model.js';
import { liveModelConfigSchema, streamRetryOptionsOf } from '../settings/live-model.js';

/** eval 的重試政策（#1427）：跟出貨預設同一份，不跟任何一台部署的設定走（`settings/live-model.ts` 的「eval 不跟這一列走」）。 */
export const EVAL_RETRY_POLICY = streamRetryOptionsOf(liveModelConfigSchema.parse({}).retryPolicy);

/** 載啟動環境（含金鑰），做舊位置的搬家檢查。 */
export function loadEvalEnv(): LiveLaunch {
  const env = loadLiveLaunchEnv({ store: false });
  // eval 腳本用出廠設定（`liveModelConfigForModel`），金鑰名一律是預設的（#1604），搬家檢查照舊在這裡做。
  env.assertKeyLocated(LIVE_API_KEY_ENV);
  return env;
}

/** 印金鑰來源、裝對外代理。 */
export async function startEvalNetwork(env: LiveLaunch): Promise<void> {
  const keySource = env.keySourceOf(LIVE_API_KEY_ENV);
  if (keySource !== undefined) console.error(keySource);
  // 對外代理（#746）：跟 CLI／serve 同一個時間點，載完環境之後、連模型之前。eval 腳本跑到行程結束，不另收尾。
  await installLaunchProxy(env.launchEnv, (message) => console.error(message));
}

/** {@link loadEvalEnv} 接 {@link startEvalNetwork}；中間不用插東西的入口用這個。 */
export async function prepareEvalLaunch(): Promise<LiveLaunch> {
  const env = loadEvalEnv();
  await startEvalNetwork(env);
  return env;
}
