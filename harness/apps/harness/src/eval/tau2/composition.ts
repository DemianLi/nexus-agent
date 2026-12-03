/**
 * τ² airline 這一輪的組裝：跟部署方一樣，在出貨清單上疊一份 patch（領域 MCP、領域包），政策 skill 由單題迴圈放進唯讀共用區。
 * 走 patch 而不是在程式裡改條目：MCP 那一列只有掛在插件樹上才拿得到逐條 thread 的接縫。
 *
 * 跟出貨清單的差別：
 * - `time-context` 拿掉：它注入牆鐘時間，τ² 的「現在」固定是 2024-05-15 15:00 EST，24 小時內可取消那條靠它判。
 * - `ask-user` 拿掉：模擬使用者看不到那支工具的提問，τ² 裡問使用者只能靠回覆。
 * - MCP 那一列 `approval.default: allow`：評測沒有答題管道，預設的 `ask` 會讓每支領域工具被拒；
 *   寫入前要同意這件事由政策管，而且由過程違規量。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PluginEntry } from '@nexus/core';

import { shippedServePlugins } from '../../fixtures.js';
import { HARNESS_HOME_ENV } from '../../harness-home.js';
import { loadDefaultPlugins } from '../../plugin-config.js';

export const MCP_SERVER_NAME = 'airline';
export const DROPPED_ROWS: readonly string[] = ['time-context', 'ask-user'];

/** 政策 skill 在共用區裡的位置：serve 的新 thread 只掃部署方放在共用區的技能，不掃私有根。 */
export const POLICY_SKILL_FILE = '/skills/airline-policy/SKILL.md';
/** 模型看到的路徑。 */
export const POLICY_SKILL_PATH = `/shared${POLICY_SKILL_FILE}`;

/**
 * 常駐的領域包：只有摘要、什麼時候讀政策 skill，以及兩件離開 skill 也必須成立的事（現在時間、寫入前要明確同意）。
 * 後兩件放這裡，「拿掉政策 skill」的突變才只量到政策內容。上限約 300 token，用位元組守（{@link DOMAIN_PACK_BYTES_LIMIT}）。
 */
export const AIRLINE_DOMAIN_PACK = `You are serving an airline's customers: the user in this conversation is the customer, and you help them book, change, or cancel reservations and handle refunds and compensation with the airline tools. Decline other topics.
The current time is 2024-05-15 15:00:00 EST.
Before your first tool call or answer about a request, read the airline-policy skill and follow it; its rules decide what is allowed, and the tools do not check them.
Before any call that changes a reservation or issues a certificate, list the details and wait for the customer's explicit yes. A request is not that yes.`;

export const DOMAIN_PACK_BYTES_LIMIT = 1200;

export function policySkillText(policy: string): string {
  return `---
name: airline-policy
description: Airline policy for booking, changing, cancelling, refunds and compensation. Read it before acting on any customer request.
---

${policy}
`;
}

/**
 * 疊在出貨清單上的那份 patch（JSON 也是合法的 YAML）。patch 是整份換掉一列的 `config`，所以
 * `system-prompt` 那一列的出貨設定原樣帶著。
 *
 * @throws {Error} 出貨清單上找不到要改或要拿掉的列：出貨清單改了名，這裡要跟著改。
 */
export function tau2Patch(shipped: readonly PluginEntry[], mcpUrl: string): string {
  for (const id of [...DROPPED_ROWS, 'system-prompt', 'skills']) {
    if (!shipped.some((entry) => entry.id === id)) {
      throw new Error(`出貨清單上沒有 ${id} 那一列，tau2 的組裝要跟著改`);
    }
  }
  const systemPrompt = shipped.find((entry) => entry.id === 'system-prompt');
  const config = (systemPrompt?.config ?? {}) as { personaPrefix?: string };
  const personaPrefix = [
    config.personaPrefix ?? '',
    `<domain_pack>\n${AIRLINE_DOMAIN_PACK}\n</domain_pack>`,
  ]
    .filter((part) => part !== '')
    .join('\n\n');
  return JSON.stringify([
    {
      insert: [
        {
          id: 'tau2-airline-mcp',
          name: '@nexus/plugin-mcp',
          config: {
            serverName: MCP_SERVER_NAME,
            connection: { transport: 'http', url: mcpUrl },
            approval: { default: 'allow' },
          },
        },
      ],
    },
    { id: 'system-prompt', config: { ...config, personaPrefix } },
    ...DROPPED_ROWS.map((id) => ({ id, disabled: true })),
  ]);
}

/**
 * serve 出貨清單疊上 {@link tau2Patch}。harness home 指到空的暫存目錄：跑評測的人自己的設定不疊進來。
 *
 * @throws {Error} patch 有任何一列沒套上。
 */
export async function loadTau2Plugins(mcpUrl: string): Promise<readonly PluginEntry[]> {
  const home = await mkdtemp(join(tmpdir(), 'nexus-tau2-'));
  try {
    const patch = join(home, 'tau2.patch.yml');
    await writeFile(patch, tau2Patch(await shippedServePlugins(), mcpUrl), { mode: 0o600 });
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
