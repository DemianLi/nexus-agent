import { createEchoTool } from '@nexus/plugin-echo';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

import type { Greeter } from './kernel-service-provider.fixture.js';

const greeter = defineHandle<Greeter>()('kernelGreeter', '^1.0.0');
const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export const manifest = defineManifestV2({
  id: 'reload-latecall',
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [greeter, tools],
  config: z.strictObject({}),
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles, _config, signal) {
    const label = handles.kernelGreeter.greet('').trim();
    const held = handles.tools;
    held.register({ ...createEchoTool(label), name: `latecall_${label}` });
    if (label !== 'a') return;
    // 收掉之後還一直想登記（例如沒理 signal 的背景工作）。
    signal.addEventListener('abort', () => {
      let left = 200;
      const again = (): void => {
        try {
          held.register({ ...createEchoTool('舊'), name: 'latecall_stale' });
        } catch {
          // Expired。
        }
        if (--left > 0) setImmediate(again);
      };
      setImmediate(again);
    });
  },
});
