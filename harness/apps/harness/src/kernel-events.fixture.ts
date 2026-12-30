import { tool } from '@langchain/core/tools';
import type { Events } from '@nexus/core';
import {
  defineHandle,
  defineHooks,
  defineManifestV2,
  definePluginV2,
  defineSubscribes,
} from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

export const EVENTS_ID = 'events-probe';
export const EVENTS_TOOL = 'events_probe';
export const EVENTS_VETO = '訂閱者否決了';
/** `agent/turn-stopping` 的監聽者睡這麼久才寫收尾：serial 沒等它的話，這一輪回來時還看不到。 */
export const STOPPING_DELAY_MS = 150;

export const configSchema = z.strictObject({
  undeclared: z.boolean().default(false),
  /** 有給就接在這一份寫下的每一筆足跡後面，分得出是哪一次的設定。 */
  label: z.string().default(''),
  /** `signal` 中止時自己退訂 `tools/result`。 */
  withdrawOnAbort: z.boolean().default(false),
});

const subscribes = defineSubscribes<Events>()(
  'tools/pre-execute',
  'tools/execute',
  'agent/turn-stopping',
  'tools/result',
);

const tools = defineHandle<ToolRegistry>()('tools', '^2.0.0');

export const manifest = defineManifestV2({
  id: EVENTS_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [tools],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
  hooks: defineHooks('tools/pre-execute', 'tools/execute', 'agent/turn-stopping', 'tools/result'),
  subscribes,
});

const shared = globalThis as { eventsProbeTrail?: string[] };
/** 監聽者與工具本體寫下的足跡。放在 `globalThis`：從暫存檔轉匯出這一份時，模組會另外載一次。 */
export const trail: string[] = (shared.eventsProbeTrail ??= []);
/** 訂沒宣告的事件時拋出的訊息。 */
export const denials: string[] = [];
/** 最近一次 `apply` 訂 `tools/result` 拿到的退訂函式。 */
export const withdrawal: { run?: () => void } = {};

const probe = (mark: (line: string) => void) =>
  tool(
    ({ veto }) => {
      mark(`body:${String(veto)}`);
      return '本體跑過了';
    },
    { name: EVENTS_TOOL, description: '測試用。', schema: z.object({ veto: z.boolean() }) },
  );

export const { apply } = definePluginV2({
  manifest,
  apply(handles, config, signal) {
    const mark = (line: string): void => {
      trail.push(config.label === '' ? line : `${line}@${config.label}`);
    };
    handles.tools.register(probe(mark));
    handles.events.on('tools/pre-execute', async (exec, next) => {
      mark(`pre:${exec.name}`);
      const decision = await next();
      mark(`pre-next:${decision.kind}`);
      return decision;
    });
    handles.events.on('tools/execute', async (exec, next) => {
      if ((exec.args as { veto?: boolean }).veto === true) {
        mark('veto');
        return { kind: 'message', content: EVENTS_VETO, isError: true };
      }
      mark(`execute:${exec.name}`);
      return next();
    });
    handles.events.on('agent/turn-stopping', async () => {
      await new Promise((done) => setTimeout(done, STOPPING_DELAY_MS));
      mark('stopping');
    });
    const withdraw = handles.events.on('tools/result', (exec) => {
      mark(`result:${exec.name}`);
    });
    withdrawal.run = withdraw;
    if (config.withdrawOnAbort) signal.addEventListener('abort', withdraw, { once: true });
    if (config.undeclared) {
      try {
        handles.events.on('tools/post-execute' as 'tools/execute', (_exec, next) => next());
      } catch (error) {
        denials.push(error instanceof Error ? error.message : String(error));
      }
    }
  },
});
