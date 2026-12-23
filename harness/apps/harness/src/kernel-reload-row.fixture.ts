import type { CommandRegistry } from '@nexus/commands';
import { createEchoTool } from '@nexus/plugin-echo';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

import type { ReloadStall } from './kernel-reload-stall.fixture.js';

export const RELOAD_ROW_ID = 'reload-row';

export const reloadTool = (label: string): string => `reload_tool_${label}`;
export const reloadEarlyTool = (label: string): string => `reload_early_${label}`;
export const reloadCommand = (label: string): string => `reload-${label}`;

export const configSchema = z.strictObject({
  label: z.string().default('a'),
  onDispose: z.enum(['none', 'hold', 'never', 'throw']).default('none'),
  fail: z.boolean().default(false),
  onDisposeLate: z.enum(['none', 'hold']).default('none'),
  registers: z.enum(['none', 'tools', 'all', 'clash']).default('all'),
  early: z.boolean().default(false),
});

const stall = defineHandle<ReloadStall>()('kernelReloadStall', '^1.0.0');
const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');
const commands = defineHandle<CommandRegistry>()('commands', '^1.0.0');
// 只用來讓清單切換落盤時這一列就地重掛（同一個實例）。
const durability = defineHandle<object>()('sessionDurability', '^1.0.0', { optional: true });

export const manifest = defineManifestV2({
  id: RELOAD_ROW_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [stall, tools, commands, durability],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

let armed: { reach: () => void; gate: Promise<void> } | undefined;

export function holdNextRowApply(): { readonly reached: Promise<void>; release(): void } {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  armed = { reach, gate };
  return { reached, release };
}

export const { apply } = definePluginV2({
  manifest,
  apply(handles, config) {
    if (config.fail) throw new Error('掛上時拋錯');
    const register = () => {
      if (config.registers === 'none') return;
      handles.kernelReloadStall.disposer(config.onDispose);
      handles.tools.register({ ...createEchoTool(config.label), name: reloadTool(config.label) });
      if (config.registers === 'tools') return;
      // 同名再登記一次：登記延到接手時才進樹，第二筆在那時拋錯。
      if (config.registers === 'clash') {
        handles.tools.register({ ...createEchoTool(config.label), name: reloadTool(config.label) });
        handles.kernelReloadStall.disposer(config.onDisposeLate);
        return;
      }
      handles.tools.gate!(async () => ({ kind: 'allow' }));
      handles.commands.register({
        name: reloadCommand(config.label),
        description: '重讀探針',
        recordInput: false,
        handler: () => Promise.resolve({ kind: 'success', text: config.label }),
      });
      // 最後登記的最先收：停在這裡時，這一列的工具與指令還在樹上。
      handles.kernelReloadStall.disposer(config.onDisposeLate);
    };
    const held = armed;
    if (held === undefined) return register();
    armed = undefined;
    if (config.early) {
      handles.tools.register({
        ...createEchoTool(config.label),
        name: reloadEarlyTool(config.label),
      });
    }
    held.reach();
    return held.gate.then(register);
  },
});
