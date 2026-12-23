import { createEchoTool } from '@nexus/plugin-echo';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_CONSUMER_ID = 'reload-consumer';
export const RELOAD_CONSUMER_TOOL = 'reload_consumer';

export const configSchema = z.strictObject({ failOn: z.string().default('') });

const greeter = defineHandle<Greeter>()('kernelGreeter', '^1.0.0');
const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export const manifest = defineManifestV2({
  id: RELOAD_CONSUMER_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [greeter, tools],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

let armed: { reach: () => void; gate: Promise<void> } | undefined;

export function holdNextApply(): { readonly reached: Promise<void>; release(): void } {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  armed = { reach, gate };
  return { reached, release };
}

export const { apply } = definePluginV2({
  manifest,
  async apply(handles, config) {
    if (config.failOn !== '' && handles.kernelGreeter.greet('') === `${config.failOn} `) {
      throw new Error(`遇到提供者 ${config.failOn} 就拋錯`);
    }
    const held = armed;
    armed = undefined;
    held?.reach();
    await held?.gate;
    handles.tools.register({ ...createEchoTool('消費者'), name: RELOAD_CONSUMER_TOOL });
  },
});
