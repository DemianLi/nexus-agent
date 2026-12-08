/**
 * 樹上的模型列：宿主讀到的服務是樹上那一列的，不是就地另建一份（`plugin-config.ts` 的 `modelRowOf`）。
 *
 * - 出貨清單上 `live-model`、`cli-script` 兩列，`modelRowOf` 每次回的都是同一個服務物件：樹上綁給這一列的那一份。
 *   比對綁定的列 id 一旦錯了，`modelRowOf` 會改走沒有樹的那條路、每次就地 `apply` 一份新的，這裡就紅。
 * - 抄一列的條目、換了 id 與 config（`fixtures.ts` 的 `withScriptedModel`），條目上還帶著原列的服務：不能拿那一份，
 *   要照新的 config 建，不然換的腳本不會生效。
 */

import { LIVE_MODEL_ID, SCRIPT_MODEL_ID } from '@nexus/model';
import type { PluginEntry } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';

import { HEADLESS_APPROVALS } from './agent-factory.js';
import { createCordisRoot, entryApprovalChannel } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { withScriptedModel } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins, modelRowOf } from './plugin-config.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();
const roots: CordisRoot[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose().catch(() => {});
});

const warnNothing = (): void => {};

async function loadOnTree(): Promise<readonly PluginEntry[]> {
  const root = createCordisRoot({
    channel: entryApprovalChannel(HEADLESS_APPROVALS),
    contained: true,
  });
  roots.push(root);
  const env = { [HARNESS_HOME_ENV]: temps.tempDir('nexus-model-rows-tree-', { mode: 0o700 }) };
  const loaded = await loadDefaultPlugins({ env, warn: warnNothing }, { tree: root.tree });
  return loaded.plugins;
}

function rowFor(plugins: readonly PluginEntry[], manifestId: string): PluginEntry {
  const entry = plugins.find(
    (candidate) => candidate.disabled !== true && modelRowOf(candidate)?.manifestId === manifestId,
  );
  if (entry === undefined) throw new Error(`清單上沒有啟用著的 ${manifestId} 那一列`);
  return entry;
}

describe('樹上的模型列', () => {
  it.each([LIVE_MODEL_ID, SCRIPT_MODEL_ID])(
    '%s：modelRowOf 每次回樹上那一份，不就地另建',
    async (manifestId) => {
      const entry = rowFor(await loadOnTree(), manifestId);
      const first = modelRowOf(entry)?.services.provider;
      expect(first).toBeDefined();
      expect(modelRowOf(entry)?.services.provider).toBe(first);
    },
  );

  it('抄 cli-script 那一列、換了 id 與腳本：不拿原列綁好的服務', async () => {
    const plugins = await loadOnTree();
    const shipped = modelRowOf(rowFor(plugins, SCRIPT_MODEL_ID))?.services.provider;
    const copied = withScriptedModel([...plugins], [{ content: '換過的腳本。' }]).find(
      (entry) => entry.id === 'test-script',
    );
    if (copied === undefined) throw new Error('withScriptedModel 沒有插 test-script 那一列');
    const provider = modelRowOf(copied)?.services.provider;
    expect(provider).toBeDefined();
    expect(provider).not.toBe(shipped);
  });
});
