/**
 * 只在測試用的 `v2` 插件：依賴 `kernelGreeter`、把它轉成 `kernelRelay`，夾在提供者與消費者中間。
 * 登記固定名字的工具、命令與閘門；掛上時對 {@link watchSession} 交的那一份日誌做一次落盤確認。
 *
 * @module
 */

import type { CommandRegistry } from '@nexus/commands';
import { createEchoTool } from '@nexus/plugin-echo';
import { defineHandle, defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import type { SessionDurabilityService, SessionLog } from '@nexus/session';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_RELAY_ID = 'reload-relay';
export const RELAY_SERVICE = 'kernelRelay';
export const RELAY_TOOL = 'reload_relay';
export const RELAY_COMMAND = 'reload-relay';

export const configSchema = z.strictObject({});

const greeter = defineHandle<Greeter>()('kernelGreeter', '^1.0.0');
const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');
const commands = defineHandle<CommandRegistry>()('commands', '^1.0.0');
const durability = defineHandle<SessionDurabilityService>()('sessionDurability', '^1.0.0', {
  optional: true,
});

export const manifest = defineManifestV2({
  id: RELOAD_RELAY_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [defineProvide<Greeter>()(RELAY_SERVICE, '1.0.0')],
  consumes: [greeter, tools, commands, durability],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

let watched: { log: SessionLog; mounted: Relay[]; live: Set<Relay>; mostAlive: number } | undefined;

interface Relay {
  greet(name: string): string;
  checkpoint(): Promise<void>;
}

/** 之後每次掛上都對 `log` 做落盤確認。回的紀錄：掛過的每一份，與同時活著最多幾份。 */
export function watchSession(log: SessionLog) {
  watched = { log, mounted: [], live: new Set(), mostAlive: 0 };
  return watched;
}

export function stopWatching(): void {
  watched = undefined;
}

export const { apply } = definePluginV2({
  manifest,
  async apply(handles, _config, signal) {
    handles.tools.register({ ...createEchoTool('relay'), name: RELAY_TOOL });
    handles.tools.gate!(async () => ({ kind: 'allow' }));
    handles.commands.register({
      name: RELAY_COMMAND,
      description: '轉手',
      recordInput: false,
      handler: () => Promise.resolve({ kind: 'success', text: 'relay' }),
    });
    const greet = (name: string): string => handles.kernelGreeter.greet(name);
    const seen = watched;
    if (seen !== undefined) {
      const relay: Relay = {
        greet,
        checkpoint: async () => handles.sessionDurability!.checkpoint(seen.log),
      };
      seen.mounted.push(relay);
      seen.live.add(relay);
      seen.mostAlive = Math.max(seen.mostAlive, seen.live.size);
      signal.addEventListener('abort', () => seen.live.delete(relay));
      await Promise.all([...seen.live].map((one) => one.checkpoint()));
    }
    return { [RELAY_SERVICE]: { greet } };
  },
});
