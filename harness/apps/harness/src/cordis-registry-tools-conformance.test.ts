import { tool } from '@langchain/core/tools';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { Context } from '@nexus/cordis';
import { checkConformance, defineManifest, injectOf, need, service } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { toolsToken } from '@nexus/tools';
import { createToolsProvider } from './cordis-registries.js';

const echoTool = (name: string): StructuredToolInterface =>
  tool(({ message }) => message, {
    name,
    description: '測試用',
    schema: z.object({ message: z.string() }),
  });

const config = z.strictObject({ name: z.string().default('probe_tool') });

/** 只相依 `@nexus/tools` 與 `@nexus/sdk` 的消費者（三角色紀律的消費者那一角）。 */
const consumer = {
  name: 'tools-consumer',
  inject: injectOf(need(toolsToken, '^2.0.0')),
  Config: config,
  manifest: defineManifest({
    id: 'tools-consumer',
    version: '1.0.0',
    owner: '平台團隊',
    provides: [],
    consumes: [{ token: toolsToken.name, range: '^2.0.0' }],
    config,
    reload: { code: 'restart', config: 'next-thread' },
    capabilities: [],
  }),
  apply(ctx: Context, cfg: z.infer<typeof config>) {
    service(ctx, toolsToken).register(echoTool(cfg.name));
  },
};

describe('@nexus/tools 的 Cordis 提供者：一致性套件（#3622 自定義套件搬來）', () => {
  it('一致性套件跑在 tools 接縫上：載入→卸載後登記處回到空的、缺件指名', async () => {
    let latest = createToolsProvider();
    const failures = await checkConformance({
      row: 'row-tools-consumer',
      module: consumer,
      providers: {
        tools: () => {
          latest = createToolsProvider();
          return latest.Provider;
        },
      },
      residue: () => latest.entries().length,
    });
    expect(failures).toEqual([]);
  });
});
