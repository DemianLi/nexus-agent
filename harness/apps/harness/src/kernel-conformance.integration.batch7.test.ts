import { manifest as modelUsageManifest, plugin as modelUsage } from '@nexus/plugin-model-usage';
import {
  manifest as observationPolicyManifest,
  plugin as observationPolicy,
} from '@nexus/plugin-observation-policy';
import {
  manifest as repeatReminderManifest,
  plugin as repeatReminder,
} from '@nexus/plugin-repeat-reminder';
import {
  manifest as summarizationManifest,
  plugin as summarization,
} from '@nexus/plugin-summarization';
import {
  manifest as toolResultPrunerManifest,
  plugin as toolResultPruner,
} from '@nexus/plugin-tool-result-pruner';
import { leafShapeOf } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';

const GUARD = { timeout: 120_000 };

const TARGETS = [
  { row: 'repeat-reminder', manifest: repeatReminderManifest, plugin: repeatReminder },
  { row: 'tool-result-pruner', manifest: toolResultPrunerManifest, plugin: toolResultPruner },
  { row: 'summarization', manifest: summarizationManifest, plugin: summarization },
  { row: 'observation-policy', manifest: observationPolicyManifest, plugin: observationPolicy },
  { row: 'model-usage', manifest: modelUsageManifest, plugin: modelUsage },
] as const;

const noHandles = () => ({ handles: {}, residue: () => 0 });

describe.skipIf(BIN === undefined)(
  '批 7 的新一致性套件：真的內核加真的葉子（#3415）',
  GUARD,
  () => {
    for (const target of TARGETS) {
      it(`${target.row}（contract: v2）十格全綠，而且真的跑了`, async () => {
        const result = await checkKernelConformance({
          row: target.row,
          manifest: target.manifest,
          plugin: leafShapeOf(target.plugin as never),
          config: {},
          bindings: noHandles,
        });
        expect(result.failures).toEqual([]);
        expect(result.ran).toBe(true);
      });
    }

    describe('突變（卡的〈判斷表〉）', () => {
      it('repeat-reminder 的 manifest 宣告提供設定服務、apply 卻不回傳它 → 紅', async () => {
        const result = await checkKernelConformance({
          row: 'repeat-reminder',
          manifest: repeatReminderManifest,
          plugin: { ...leafShapeOf(repeatReminder as never), apply: () => ({}) } as never,
          config: {},
          bindings: noHandles,
        });
        expect(result.ran).toBe(true);
        expect(result.failures.length).toBeGreaterThan(0);
      });
    });
  },
);
