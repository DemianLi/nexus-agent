import type { Context } from '@nexus/cordis';
import { checkConformance, defineManifest, injectOf, need, service } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { skillSourcesToken } from '@nexus/skills';
import { createSkillSourcesProvider } from './cordis-registries.js';

const config = z.strictObject({});

/** 只相依 `@nexus/skills` 與 `@nexus/sdk` 的消費者（三角色紀律的消費者那一角）。 */
const consumer = {
  name: 'skill-sources-consumer',
  inject: injectOf(need(skillSourcesToken, '^1.0.0')),
  Config: config,
  manifest: defineManifest({
    id: 'skill-sources-consumer',
    version: '1.0.0',
    owner: '平台團隊',
    provides: [],
    consumes: [{ token: skillSourcesToken.name, range: '^1.0.0' }],
    config,
    reload: { code: 'restart', config: 'next-thread' },
    capabilities: [],
  }),
  apply(ctx: Context) {
    service(ctx, skillSourcesToken).addSource('/skills/');
  },
};

describe('@nexus/skills 的 Cordis 提供者：一致性套件（#3622 自定義套件搬來）', () => {
  it('一致性套件跑在 skillSources 接縫上：載入→卸載後登記處回到空的、缺件指名', async () => {
    let latest = createSkillSourcesProvider();
    const failures = await checkConformance({
      row: 'skill-sources-consumer',
      module: consumer,
      config: {},
      providers: {
        skillSources: () => {
          latest = createSkillSourcesProvider();
          return latest.Provider;
        },
      },
      residue: () => latest.registrations(),
    });
    expect(failures).toEqual([]);
  });
});
