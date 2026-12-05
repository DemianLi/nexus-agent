import {
  systemPromptConfigSchema,
  SYSTEM_PROMPT_VARIABLE_NAMES,
  systemPromptSectionsOf,
} from '@nexus/plugin-system-prompt';
import { describe, expect, it } from 'vitest';

import { registerFolded } from './plugin-config.js';
import type { RowContributions } from './plugin-contributions.js';
import { systemPromptDefaultsEntry } from './system-prompt-middleware.js';

const SERVICE = 'probe-service';

function recordingRegistry(calls: string[]) {
  const services = new Map<string, unknown>();
  const registry = {
    tools: { register: () => calls.push('tools') },
    approvals: { gate: () => calls.push('gates') },
    events: { on: () => calls.push('events.on') },
    middleware: {
      use: (_middleware: unknown, options?: { readonly last?: boolean }) =>
        calls.push(options?.last === true ? 'systemPrompt' : 'preSteps'),
    },
    sessions: { join: () => calls.push('participants'), forCall: () => ({ kind: 'not-attached' }) },
    projections: { register: () => calls.push('projections') },
    skills: { addSource: () => calls.push('skillSources') },
    memory: { addSource: () => calls.push('memorySources') },
    commands: { register: () => calls.push('commands') },
    services: {
      provide: (name: string, value: unknown) => {
        calls.push('services');
        services.set(name, value);
      },
      get: (name: string) => services.get(name),
    },
    lifecycle: { onDispose: () => undefined },
    logger: { bind: () => ({}) },
  };
  systemPromptDefaultsEntry({ model: 'm', cwd: '/' }).plugin.apply(registry as never, undefined);
  return registry;
}

const contributions: RowContributions = {
  tools: [{ name: 'tool' } as never],
  toolOptions: new Map(),
  gates: [(() => undefined) as never],
  resultListeners: [(() => undefined) as never],
  subscriptions: [
    {
      attach: (events) => {
        events.on('tools/result', () => undefined);
        return () => undefined;
      },
    },
  ],
  preSteps: [{ name: 'pre', listener: (() => undefined) as never }],
  participants: [(() => undefined) as never],
  projections: [{ key: 'k' } as never],
  skillSources: ['/skills'],
  memorySources: ['/AGENTS.md'],
  commands: [{ name: 'cmd' } as never],
  services: [{ name: SERVICE, value: { ok: true } }],
  systemPrompt: {
    sections: systemPromptSectionsOf(systemPromptConfigSchema.parse({})),
    variables: SYSTEM_PROMPT_VARIABLE_NAMES,
  },
  threadSources: [],
};

describe('registerFolded：一列之內的折疊順序', () => {
  it('十二格同步折，順序固定；沒有 thread 來源時 `registerFolded` 同步回傳 undefined', () => {
    const calls: string[] = [];
    const registry = recordingRegistry(calls);
    const result = registerFolded(registry as never, contributions, { id: 'row', module: {} });
    expect(result).toBeUndefined();
    expect(calls).toEqual([
      'tools',
      'gates',
      'events.on',
      'events.on',
      'preSteps',
      'systemPrompt',
      'projections',
      'participants',
      'skillSources',
      'memorySources',
      'commands',
      'services',
    ]);
  });

  it('thread 來源最後才跑，讀得到同一列剛提供的服務', async () => {
    const calls: string[] = [];
    const registry = recordingRegistry(calls);
    const seen: unknown[] = [];
    const result = registerFolded(
      registry as never,
      {
        ...contributions,
        threadSources: [
          {
            services: [SERVICE],
            threadSource: (thread: { services: { get(name: string): unknown } }) => {
              calls.push('threadSources');
              seen.push(thread.services.get(SERVICE));
            },
          } as never,
        ],
      },
      { id: 'row', module: {} },
    );
    expect(result).toBeInstanceOf(Promise);
    await result;
    expect(calls.at(-1)).toBe('threadSources');
    expect(calls.indexOf('services')).toBeLessThan(calls.indexOf('threadSources'));
    expect(seen).toEqual([{ ok: true }]);
  });
});
