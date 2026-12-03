/**
 * 只在測試用的 `v2` 插件（[#3466](https://github.com/DemianLi/nexus-agent/issues/3466)）：登記兩個逐條 thread 的工具來源，把
 * `ToolThread` 除 `gate` 外的每一項各用一次，看到什麼記進 {@link records}；`gate` 只記它拋了什麼。
 *
 * @module
 */

import { tool } from '@langchain/core/tools';
import { defineHandle, defineManifestV2 } from '@nexus/sdk/v2';
import type { ToolRegistry, ToolThread } from '@nexus/tools';
import { z } from 'zod';

export const THREAD_SOURCE_ID = 'thread-source-probe';
export const THREAD_PROBE_TOOL = 'thread_probe';
export const THREAD_PROBE_HIDDEN = 'thread_probe_hidden';
export const THREAD_PROBE_SECTION = '逐條 thread 來源接上的段';
export const THREAD_PROBE_WARNING = '逐條 thread 來源的警告';
export const THREAD_PROBE_SERVICES = ['sandboxPolicy', 'fsContainment'];

export const configSchema = z.strictObject({
  /** 多宣告一個授權表沒給這顆插件的服務。 */
  declare: z.array(z.string()).default([]),
});

export const manifest = defineManifestV2({
  id: THREAD_SOURCE_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [defineHandle<ToolRegistry>()('tools', '^2.11.0')],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

/** 一條 thread 上看到的東西。 */
export interface ThreadRecord {
  sandboxRoot: string | undefined;
  hasContainment: boolean;
  undeclared: string;
  gate: string;
  executed: string[];
  preSteps: number;
  joined: unknown[];
  disposed: boolean;
  /** 同一列的第二個來源在 `shared` 裡讀到的，第一個來源寫的那一格。 */
  sharedSeenBySecond: unknown;
  shared: object;
}

/** 每組一條 thread 推一筆，照先後。 */
export const records: ThreadRecord[] = [];

function messageOf(run: () => unknown): string {
  try {
    run();
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function probeTool(name: string) {
  return tool(() => `${name} 跑過了`, { name, description: '測試用。', schema: z.object({}) });
}

function first(thread: ToolThread): void {
  const policy = thread.services.get('sandboxPolicy') as { rootDir: string } | undefined;
  const record: ThreadRecord = {
    sandboxRoot: policy?.rootDir,
    hasContainment: thread.services.get('fsContainment') !== undefined,
    undeclared: messageOf(() => thread.services.get('channel')),
    gate: messageOf(() => thread.gate((_exec, next) => next())),
    executed: [],
    preSteps: 0,
    joined: [],
    disposed: false,
    sharedSeenBySecond: undefined,
    shared: thread.shared,
  };
  records.push(record);
  (thread.shared as { mark?: ThreadRecord }).mark = record;
  thread.register(probeTool(THREAD_PROBE_TOOL));
  thread.register(probeTool(THREAD_PROBE_HIDDEN));
  thread.admit({ admits: (name) => name !== THREAD_PROBE_HIDDEN });
  thread.section({ name: 'thread-source-probe', order: 2000, text: THREAD_PROBE_SECTION });
  thread.on?.('tools/execute', (exec, next) => {
    record.executed.push(exec.name);
    return next();
  });
  thread.on?.('agent/pre-step', () => {
    record.preSteps += 1;
  });
  thread.join?.((subject) => {
    record.joined.push(subject);
  });
  thread.provide?.('workspace');
  thread.onDispose(() => {
    record.disposed = true;
  });
  thread.logger.warn(THREAD_PROBE_WARNING);
}

export function apply(
  handles: { readonly tools: ToolRegistry },
  config: z.output<typeof configSchema>,
): void {
  handles.tools.threadSource?.(first, {
    services: [...THREAD_PROBE_SERVICES, ...config.declare],
  });
  handles.tools.threadSource?.((thread) => {
    const mark = (thread.shared as { mark?: ThreadRecord }).mark;
    if (mark !== undefined) mark.sharedSeenBySecond = thread.shared === mark.shared;
  });
}
