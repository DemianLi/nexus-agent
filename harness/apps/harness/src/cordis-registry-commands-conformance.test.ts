import type { Context } from '@nexus/cordis';
import { checkConformance, defineManifest, injectOf, need, service } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { commandsToken } from '@nexus/commands';
import { createCommandsProvider } from './cordis-registries.js';

const config = z.strictObject({});

/** 只相依 `@nexus/commands` 與 `@nexus/sdk` 的消費者（三角色紀律的消費者那一角）。 */
const consumer = {
  name: 'commands-consumer',
  inject: injectOf(need(commandsToken, '^1.0.0')),
  Config: config,
  manifest: defineManifest({
    id: 'commands-consumer',
    version: '1.0.0',
    owner: '平台團隊',
    provides: [],
    consumes: [{ token: commandsToken.name, range: '^1.0.0' }],
    config,
    reload: { code: 'restart', config: 'next-thread' },
    capabilities: [],
  }),
  apply(ctx: Context) {
    service(ctx, commandsToken).register({
      name: 'hello',
      description: '打招呼',
      handler: () => ({ kind: 'success', text: '嗨' }),
    });
  },
};

describe('@nexus/commands 的 Cordis 提供者：一致性套件（#3622 自定義套件搬來）', () => {
  it('一致性套件跑在 commands 接縫上：載入→卸載後登記處回到空的、缺件指名', async () => {
    let latest = createCommandsProvider();
    const failures = await checkConformance({
      row: 'commands-consumer',
      module: consumer,
      config: {},
      providers: {
        commands: () => {
          latest = createCommandsProvider();
          return latest.Provider;
        },
      },
      residue: () => latest.registrations(),
    });
    expect(failures).toEqual([]);
  });
});
