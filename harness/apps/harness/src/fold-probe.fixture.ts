import type { Context } from '@nexus/cordis';
import { goalsToken } from '@nexus/goal';
import type { GoalServices } from '@nexus/goal';
import { projectionsToken } from '@nexus/projections';
import { defineManifest, injectOf, need, service } from '@nexus/sdk';
import { ContractService } from '@nexus/sdk/contract';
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
