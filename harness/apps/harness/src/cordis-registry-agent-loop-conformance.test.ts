import type { Context } from '@nexus/cordis';
import { checkConformance, defineManifest, injectOf, need, service } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { agentLoopToken } from '@nexus/agent-loop';
import { createAgentLoopProvider } from './cordis-registries.js';

const config = z.strictObject({});

/** 只相依 `@nexus/agent-loop` 與 `@nexus/sdk` 的消費者（三角色紀律的消費者那一角）。 */
const consumer = {
  name: 'agent-loop-consumer',
  inject: injectOf(need(agentLoopToken, '^1.0.0')),
  Config: config,
  manifest: defineManifest({
    id: 'agent-loop-consumer',
    version: '1.0.0',
    owner: '平台團隊',
    provides: [],
    consumes: [{ token: agentLoopToken.name, range: '^1.0.0' }],
    config,
    reload: { code: 'restart', config: 'next-thread' },
    capabilities: [],
  }),
  apply(ctx: Context) {
    service(ctx, agentLoopToken).preStep('ConsumerPreStep', () => undefined);
  },
};

describe('@nexus/agent-loop 的 Cordis 提供者：一致性套件（#3622 自定義套件搬來）', () => {
  it('一致性套件跑在 agentLoop 接縫上：載入→卸載後登記處回到空的、缺件指名', async () => {
    let latest = createAgentLoopProvider();
    const failures = await checkConformance({
      row: 'agent-loop-consumer',
      module: consumer,
      config: {},
      providers: {
        agentLoop: () => {
          latest = createAgentLoopProvider();
          return latest.Provider;
        },
      },
      residue: () => latest.registrations(),
    });
    expect(failures).toEqual([]);
  });
});
