import type { PluginEntry } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { shippedPlugins } from './fixtures.js';
import { createLeafRoot } from './leaf-root.js';

describe('組合模式葉子的根（#3622）', () => {
  const counting = (log: string[]): PluginEntry => ({
    plugin: {
      name: 'leaf-root-counting',
      apply(registry) {
        registry.lifecycle.onDispose(async () => {
          log.push('disposed');
        });
      },
    },
  });

  it('自己收過的 agent 只收一次，沒收的卸載根時收掉；先收宿主的收尾清單', async () => {
    const log: string[] = [];
    const root = createLeafRoot();
    const plugins = [...(await shippedPlugins()), counting(log)];
    const assembly = await root.boot('cli', { plugins });
    const owner = await root.shutdownOwner();
    owner.own('t', async () => {
      log.push('shutdown');
    });
    const first = await assembly.create({ live: false });
    await assembly.create({ live: false });
    await first.dispose();
    await first.dispose();
    expect(log).toEqual(['disposed']);

    await root.dispose();
    expect(log).toEqual(['disposed', 'shutdown', 'disposed']);
  });

  it('只能 boot 一次', async () => {
    const root = createLeafRoot();
    await root.boot('cli', { plugins: [] });
    await expect(root.boot('cli', { plugins: [] })).rejects.toThrow(/已經建過了/);
    await root.dispose();
  });
});
