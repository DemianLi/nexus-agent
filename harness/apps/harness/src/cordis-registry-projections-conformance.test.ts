import type { ProjectionUnit } from '@nexus/core';
import type { Context } from '@nexus/cordis';
import { checkConformance, defineManifest, injectOf, need, service } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { projectionsToken } from '@nexus/projections';
import { createProjectionsProvider } from './cordis-registries.js';

const unit: ProjectionUnit<number, number> = {
  key: 'probe-view',
  stateVersion: 1,
  init: () => 0,
  apply: (state) => state,
  view: (state) => state,
};

const config = z.strictObject({});

/** 只相依 `@nexus/projections` 與 `@nexus/sdk` 的消費者（三角色紀律的消費者那一角）。 */
const consumer = {
  name: 'projections-consumer',
  inject: injectOf(need(projectionsToken, '^1.0.0')),
  Config: config,
  manifest: defineManifest({
    id: 'projections-consumer',
    version: '1.0.0',
    owner: '平台團隊',
    provides: [],
    consumes: [{ token: projectionsToken.name, range: '^1.0.0' }],
    config,
    reload: { code: 'restart', config: 'next-thread' },
    capabilities: [],
  }),
  apply(ctx: Context) {
    service(ctx, projectionsToken).register(unit);
  },
};

describe('@nexus/projections 的 Cordis 提供者：一致性套件（#3622 自定義套件搬來）', () => {
  it('一致性套件跑在 projections 接縫上：載入→卸載後登記處回到空的、缺件指名', async () => {
    let latest = createProjectionsProvider();
    const failures = await checkConformance({
      row: 'projections-consumer',
      module: consumer,
      config: {},
      providers: {
        projections: () => {
          latest = createProjectionsProvider();
          return latest.Provider;
        },
      },
      residue: () => latest.registrations(),
    });
    expect(failures).toEqual([]);
  });
});
