/**
 * 一顆**測試用的函式插件**（#3346）：依設定在同一列裡提供 `goals` 服務、讀它的 thread 來源、登記一個投影。
 *
 * 量具用：一列同時提供服務又用 `tools.threadSource` 讀它（thread 來源讀得到同一列剛提供的服務），與兩列登記同一個投影 key
 * （沒有樹的路徑上每一列各掛一次，第二列折進去時撞上 thread 註冊表的重複拒絕）。出貨清單上沒有這樣的插件，所以用夾具。
 */

import type { Context } from '@nexus/cordis';
import { goalsToken } from '@nexus/goal';
import type { GoalServices } from '@nexus/goal';
import { projectionsToken } from '@nexus/projections';
import { ContractService, defineManifest, injectOf, need, service } from '@nexus/sdk';
import { toolsToken } from '@nexus/tools';
import { z } from 'zod';

export const name = 'fold-probe';

export const inject = injectOf(need(toolsToken, '^2.6.0'), need(projectionsToken, '^1.0.0'));

export const Config = z.strictObject({
  /** 提供 `goals` 服務。 */
  provide: z.boolean().optional(),
  /** 登記一個 thread 來源，宣告並讀 `goals`。 */
  read: z.boolean().optional(),
  /** 登記這個 key 的投影。 */
  projection: z.string().optional(),
  /** 讀到的值記在這個 `globalThis` 鍵下。 */
  sink: z.string().optional(),
});
type ProbeConfig = z.infer<typeof Config>;

export const manifest = defineManifest({
  id: 'fold-probe',
  version: '1.0.0',
  owner: '測試',
  provides: [{ token: goalsToken.name, version: goalsToken.version }],
  consumes: [
    { token: toolsToken.name, range: '^2.6.0' },
    { token: projectionsToken.name, range: '^1.0.0' },
  ],
  config: Config,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

class ProbeGoals extends ContractService<GoalServices> implements GoalServices {
  readonly serviceFor: GoalServices['serviceFor'] = () => {
    throw new Error('夾具不實作');
  };
  readonly existingFor: GoalServices['existingFor'] = () => undefined;
  readonly onActivationChanged: GoalServices['onActivationChanged'] = () => () => undefined;

  constructor(ctx: Context) {
    super(ctx, goalsToken);
  }
}

export function apply(ctx: Context, config: ProbeConfig): void {
  if (config.provide === true) new ProbeGoals(ctx);
  if (config.read === true) {
    const sink = config.sink ?? 'fold-probe';
    const tools = service(ctx, toolsToken);
    if (tools.threadSource === undefined) throw new Error('夾具要 tools 的 threadSource');
    tools.threadSource(
      (thread) => {
        const sinks = ((globalThis as Record<string, unknown>)['__foldProbe'] ??= {}) as Record<
          string,
          unknown[]
        >;
        (sinks[sink] ??= []).push(thread.services.get(goalsToken.name));
      },
      { services: [goalsToken.name] },
    );
  }
  if (config.projection !== undefined) {
    service(ctx, projectionsToken).register({
      key: config.projection,
      stateVersion: 1,
      init: () => ({}),
      apply: (state) => state,
      view: (state) => state,
    });
  }
}
