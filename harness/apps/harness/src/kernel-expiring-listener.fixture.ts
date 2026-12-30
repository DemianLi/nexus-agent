import { tool } from '@langchain/core/tools';
import type { Events } from '@nexus/core';
import {
  defineHandle,
  defineHooks,
  defineManifestV2,
  definePluginV2,
  defineSubscribes,
} from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

import { trail } from './kernel-events.fixture.js';
import type { Upstream } from './kernel-expiring-upstream.fixture.js';

export const EXPIRING_ID = 'expiring-listener';
export const EXPIRING_TOOL = 'expiring_probe';

export const configSchema = z.strictObject({
  label: z.string(),
  /** 監聽在哪裡叫別列的服務：`next()` 之前、之後，或只有工具本體叫；`hold` 是叫一個回傳函式的方法。 */
  uses: z.enum(['before', 'after', 'body', 'hold']).default('before'),
});

const consumes = [
  defineHandle<ToolRegistry>()('tools', '^2.0.0'),
  defineHandle<Upstream>()('expiringUpstream', '^1.0.0'),
] as const;

export const manifest = defineManifestV2({
  id: EXPIRING_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes,
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
  hooks: defineHooks('tools/execute'),
  subscribes: defineSubscribes<Events>()('tools/execute'),
});

export const { apply } = definePluginV2({
  manifest,
  apply({ tools, events, expiringUpstream }, { label, uses }) {
    tools.register(
      tool(
        () => {
          trail.push(`body@${label}`);
          if (uses === 'body') expiringUpstream.touch();
          return '本體跑過了';
        },
        { name: EXPIRING_TOOL, description: '測試用。', schema: z.object({ veto: z.boolean() }) },
      ),
    );
    events.on('tools/execute', async (_exec, next) => {
      if (uses === 'before') expiringUpstream.touch();
      if (uses === 'hold') expiringUpstream.hold();
      if (uses !== 'after') trail.push(`heard@${label}`);
      const result = await next();
      if (uses === 'after') {
        expiringUpstream.touch();
        trail.push(`heard@${label}`);
      }
      return result;
    });
  },
});
