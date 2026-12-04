/**
 * 攔截事件的授權名單，加上 single 模式下 `events` handle 的兩道拒絕（#3554）。組合模式的那一半在 `kernel-leaf.integration.plugins`。
 */

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as workspaceChanges from '@nexus/plugin-workspace-changes';
import { afterEach, describe, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import {
  assertInterceptGranted,
  DEFAULT_EVENT_INTERCEPT_GRANTS,
  WATERFALL_EVENTS,
} from './event-intercept-grants.js';
import { loadPluginConfig } from './plugin-config.js';
import { mountDetached } from './plugin-tree.js';

const MODULE = '@nexus/plugin-workspace-changes';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function declaredWaterfalls(): Promise<string[]> {
  const found = new Set<string>();
  const root = fileURLToPath(new URL('../../../packages/', import.meta.url));
  for (const pkg of await readdir(root)) {
    const src = join(root, pkg, 'src');
    const files = await readdir(src, { recursive: true }).catch(() => []);
    for (const file of files) {
      if (!file.endsWith('.ts') || file.includes('.test.')) continue;
      const text = await readFile(join(src, file), 'utf8');
      for (const block of text.matchAll(/\/\*\*(?:(?!\*\/)[\s\S])*?\*\/\s*'([a-z]+\/[a-z-]+)'/gu)) {
        if (/@mode waterfall/u.test(block[0])) found.add(block[1]!);
      }
    }
  }
  return [...found].sort();
}

describe('攔截事件的授權名單', () => {
  it('WATERFALL_EVENTS 正好是事件表裡標 @mode waterfall 的那些', async () => {
    expect([...WATERFALL_EVENTS].sort()).toEqual(await declaredWaterfalls());
  });

  it('出廠名單只有 workspace-changes', () => {
    expect([...DEFAULT_EVENT_INTERCEPT_GRANTS]).toEqual([MODULE]);
  });

  it('waterfall 事件要在名單上；其他派發方式不查', () => {
    const none = new Set<string>();
    for (const event of WATERFALL_EVENTS) {
      expect(() => assertInterceptGranted(none, 'row', MODULE, event)).toThrow('Denied');
      expect(() =>
        assertInterceptGranted(DEFAULT_EVENT_INTERCEPT_GRANTS, 'row', undefined, event),
      ).toThrow('Denied');
    }
    expect(() => assertInterceptGranted(none, 'row', MODULE, 'agent/turn-stopping')).not.toThrow();
  });
});

describe('single 模式', () => {
  async function load(eventInterceptGrants?: ReadonlySet<string>) {
    const dir = await mkdtemp(join(tmpdir(), 'nexus-intercept-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const shipped = join(dir, 'cordis.yml');
    await writeFile(shipped, `- id: workspace-changes\n  name: '${MODULE}'\n`, { mode: 0o600 });
    const root = createCordisRoot(
      eventInterceptGrants === undefined ? {} : { eventInterceptGrants },
    );
    cleanup.push(() => root.dispose());
    return loadPluginConfig({ shipped, overlays: [], warn: () => undefined }, { tree: root.tree });
  }

  it('名單上的列掛得上', async () => {
    const loaded = await load();
    expect(loaded.dropped).toEqual([]);
  });

  it('不在名單上的列訂 waterfall 事件 → 那一列掛不起來', async () => {
    const loaded = await load(new Set<string>());
    expect(JSON.stringify(loaded.dropped)).toContain('沒有授權訂攔截事件 tools/pre-execute');
  });

  it('沒開組合模式的樹不替核心掛的列授權', async () => {
    const root = createCordisRoot();
    cleanup.push(() => root.dispose());
    expect(() => root.tree.authorizeKernelListener('workspace-changes', 'tools/execute')).toThrow(
      '沒開組合模式',
    );
  });

  it('訂閱撤兩次只撤掉自己那一筆', async () => {
    const module = {
      manifest: { ...workspaceChanges.manifest, consumes: [], provides: [] },
      apply: (handles: { events: { on(name: string, listener: unknown): () => void } }) => {
        const undo = handles.events.on('tools/pre-execute', () => undefined);
        handles.events.on('agent/turn-stopping', () => undefined);
        undo();
        undo();
      },
    };
    const contributions = await mountDetached({
      id: 'workspace-changes',
      specifier: MODULE,
      module: module as unknown as Parameters<typeof mountDetached>[0]['module'],
      config: {},
    });
    expect(contributions.subscriptions).toHaveLength(1);
  });

  it('mountDetached 照出廠名單授權：別的模組訂 waterfall 事件被拒', async () => {
    const module = {
      manifest: { ...workspaceChanges.manifest, consumes: [], provides: [] },
      apply: (handles: { events: { on(name: string, listener: unknown): () => void } }) => {
        handles.events.on('tools/execute', () => undefined);
      },
    };
    await expect(
      mountDetached({
        id: 'workspace-changes',
        specifier: '@nexus/plugin-other',
        module: module as unknown as Parameters<typeof mountDetached>[0]['module'],
        config: {},
      }),
    ).rejects.toThrow('沒有授權訂攔截事件');
  });

  it('manifest 的 subscribes 沒宣告的事件訂不到', async () => {
    const { manifest, apply } = workspaceChanges;
    const module = {
      manifest: {
        ...manifest,
        subscribes: (manifest.subscribes ?? []).filter((name) => name !== 'agent/turn-stopping'),
      },
      apply,
    };
    await expect(
      mountDetached({
        id: 'workspace-changes',
        specifier: MODULE,
        module: module as unknown as Parameters<typeof mountDetached>[0]['module'],
        config: {},
      }),
    ).rejects.toThrow(/agent\/turn-stopping/u);
  });
});
