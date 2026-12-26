/**
 * 只在測試用的 `v2` 插件：依賴 `kernelGreeter`、登記一個固定名字的工具；下一次 `apply` 可以停住。兩列同掛就撞名。
 *
 * @module
 */

import { createEchoTool } from '@nexus/plugin-echo';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_CONSUMER_ID = 'reload-consumer';
export const RELOAD_CONSUMER_TOOL = 'reload_consumer';

export const configSchema = z.strictObject({});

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

/** 下一次 `apply` 停住；`fail` 讓它放行時拋錯。 */
export function holdNextApply(): {
  readonly reached: Promise<void>;
  release(): void;
  fail(message: string): void;
} {
  let reach!: () => void;
  let release!: () => void;
  let reject!: (error: Error) => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const gate = new Promise<void>((resolve, fail) => {
    release = resolve;
    reject = fail;
  });
  armed = { reach, gate };
  return { reached, release, fail: (message) => reject(new Error(message)) };
}

export const { apply } = definePluginV2({
  manifest,
  async apply(handles) {
    const held = armed;
    armed = undefined;
    held?.reach();
    await held?.gate;
    handles.tools.register({ ...createEchoTool('消費者'), name: RELOAD_CONSUMER_TOOL });
  },
});
