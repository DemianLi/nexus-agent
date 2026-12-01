/**
 * 取宿主服務的 v2 測試插件（[#3027](https://github.com/DemianLi/nexus-agent/issues/3027)）：manifest 要 `agentLoop`、`fs`、`approvalChannel`、`sessionLookup` 四個 handle，
 * 這四個的提供者是宿主（組合行程的 `host` 表、serve 這一側樹的骨架列），不是 v2 的列。`apply` 把拿到的 handle 記進 {@link seen}。
 *
 * @module
 */

import { defineHandle, defineManifestV2 } from '@nexus/sdk/v2';
import { z } from 'zod';

import type { AnyLeafPlugin } from './kernel-leaf.js';

export const V2_HOST_FIXTURE_ID = 'v2-host-fixture';

export const configSchema = z.strictObject({});

const agentLoop = defineHandle<unknown>()('agentLoop', '^1.0.0');
const fs = defineHandle<unknown>()('fs', '^2.0.0');
const approvalChannel = defineHandle<unknown>()('approvalChannel', '^1.0.0');
const sessionLookup = defineHandle<unknown>()('sessionLookup', '^1.0.0');

export const manifest = defineManifestV2({
  id: V2_HOST_FIXTURE_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [agentLoop, fs, approvalChannel, sessionLookup],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

/** 最近一次 `apply` 拿到的 handle，依名字。 */
export const seen: Record<string, unknown> = {};

export function apply(handles: Readonly<Record<string, unknown>>): void {
  for (const name of ['agentLoop', 'fs', 'approvalChannel', 'sessionLookup']) {
    seen[name] = handles[name];
  }
}

export const leafPlugin: AnyLeafPlugin = { config: configSchema, apply: apply as never };
