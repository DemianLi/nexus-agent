/**
 * 跟出貨清單的差別：
 * - `time-context` 拿掉：它注入牆鐘時間，τ² 的「現在」固定是 2024-05-15 15:00 EST，24 小時內可取消那條靠它判。
 * - `ask-user` 拿掉：模擬使用者看不到那支工具的提問，τ² 裡問使用者只能靠回覆。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PluginEntry } from '@nexus/core';

import { shippedServePlugins } from '../../fixtures.js';
import { HARNESS_HOME_ENV } from '../../harness-home.js';
import { loadDefaultPlugins } from '../../plugin-config.js';
import { policySkillFile } from './domains.js';
import type { Tau2Domain } from './domains.js';

export const DROPPED_ROWS: readonly string[] = ['time-context', 'ask-user'];

export function policySkillText(domain: Tau2Domain, policy: string): string {
  return `---
name: ${domain.policySkill.name}
description: ${domain.policySkill.description}
---

${policy}
`;
}

export function policySkillFiles(
  domain: Tau2Domain,
  policy: string,
  withoutPolicySkill: boolean,
): Readonly<Record<string, string>> {
  return withoutPolicySkill ? {} : { [policySkillFile(domain)]: policySkillText(domain, policy) };
}

/**
 * @throws {Error} 出貨清單上找不到要改或要拿掉的列：出貨清單改了名，這裡要跟著改。
 */
export function tau2Patch(
  domain: Tau2Domain,
  shipped: readonly PluginEntry[],
  mcpUrl: string,
): string {
  for (const id of [...DROPPED_ROWS, 'system-prompt', 'skills']) {
    if (!shipped.some((entry) => entry.id === id)) {
      throw new Error(`出貨清單上沒有 ${id} 那一列，tau2 的組裝要跟著改`);
    }
  }
  const systemPrompt = shipped.find((entry) => entry.id === 'system-prompt');
  return JSON.stringify([
    {
      insert: [
        {
          id: domain.mcpRowId,
          name: '@nexus/plugin-mcp',
          config: {
            serverName: domain.mcpServerName,
            connection: { transport: 'http', url: mcpUrl },
            approval: { default: 'allow' },
          },
        },
      ],
    },
    {
      id: 'system-prompt',
      config: { ...(systemPrompt?.config as object | undefined), domainPack: domain.domainPack },
    },
    ...DROPPED_ROWS.map((id) => ({ id, disabled: true })),
  ]);
}

/**
 * @throws {Error} patch 有任何一列沒套上。
 */
export async function loadTau2Plugins(
  domain: Tau2Domain,
  mcpUrl: string,
): Promise<readonly PluginEntry[]> {
  const home = await mkdtemp(join(tmpdir(), 'nexus-tau2-'));
  try {
    const patch = join(home, 'tau2.patch.yml');
    await writeFile(patch, tau2Patch(domain, await shippedServePlugins(), mcpUrl), { mode: 0o600 });
    const problems: string[] = [];
    const { plugins, dropped } = await loadDefaultPlugins({
      serve: true,
      env: { [HARNESS_HOME_ENV]: home },
      patches: [patch],
      warn: (message) => problems.push(String(message)),
    });
    problems.push(...dropped.map((drop) => drop.message));
    if (problems.length > 0) throw new Error(`tau2 的 patch 沒有套乾淨：${problems.join('；')}`);
    return plugins;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
