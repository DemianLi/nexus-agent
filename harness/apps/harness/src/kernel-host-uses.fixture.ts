/**
 * 只在測試用的 `v2` 插件（[#3462](https://github.com/DemianLi/nexus-agent/issues/3462)）：把四個宿主服務各用一次——
 * 三個登記處各登記一筆，落盤確認叫一次。
 *
 * @module
 */

import type { CommandRegistry } from '@nexus/commands';
import type { ProjectionRegistry } from '@nexus/projections';
import { defineHandle, defineManifestV2 } from '@nexus/sdk/v2';
import type { SessionDurabilityService, SessionLog } from '@nexus/session';
import type { SkillSourceRegistry } from '@nexus/skills';
import { z } from 'zod';

export const HOST_USES_ID = 'host-uses';
export const HOST_USES_PROJECTION = 'host-uses';
export const HOST_USES_SKILL_SOURCE = '/host-uses-skills/';
export const HOST_USES_COMMAND = 'host-uses';

/** 葉子的 `commands` handle 給的就是這兩個方法。 */
type LeafCommands = Pick<CommandRegistry, 'register' | 'list'>;

const configSchema = z.strictObject({});

export const manifest = defineManifestV2({
  id: HOST_USES_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [
    defineHandle<ProjectionRegistry>()('projections', '^1.0.0'),
    defineHandle<SkillSourceRegistry>()('skillSources', '^1.0.0'),
    defineHandle<LeafCommands>()('commands', '^1.0.0'),
    defineHandle<SessionDurabilityService>()('sessionDurability', '^1.0.0'),
  ],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export async function apply(handles: {
  readonly projections: ProjectionRegistry;
  readonly skillSources: SkillSourceRegistry;
  readonly commands: LeafCommands;
  readonly sessionDurability: SessionDurabilityService;
  readonly log: { info(message: string): void };
}): Promise<void> {
  handles.projections.register({
    key: HOST_USES_PROJECTION,
    stateVersion: 1,
    init: () => 0,
    apply: (state: number) => state,
    view: (state: number) => state,
  });
  handles.skillSources.addSource(HOST_USES_SKILL_SOURCE);
  handles.commands.register({
    name: HOST_USES_COMMAND,
    description: '測試用。',
    handler: () => ({ kind: 'success' }) as never,
  });
  const outcome = await handles.sessionDurability
    .checkpoint({ sessionId: 'host-uses-session' } as SessionLog)
    .then(
      () => '成功',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
  handles.log.info(`checkpoint：${outcome}`);
}
