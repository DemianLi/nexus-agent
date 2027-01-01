/**
 * 一顆下行框照 `@nexus/wire` 的嚴格宣告收不收得下。收不下的記在 {@link frameViolations}，`channel-frame-tap.setup.ts` 在那個測試案例
 * 結束時讓它紅。行程內的產生者由那支 setup 檢查，出貨模式的由 `shipped-serve.fixture.ts` 在收到的那一端檢查。
 */
import { ChannelEventSchema } from '@nexus/wire/src/channel-schema.js';
import { CustomEventSchema } from '@nexus/wire/src/custom-frame-schema.js';

const CHECKED: ReadonlySet<string> = new Set([
  'messages',
  'tools',
  'lifecycle',
  'input.requested',
  'custom',
]);

/** 還沒報的；每一筆寫出在哪裡收到、哪一顆、哪一格。 */
export const frameViolations: string[] = [];

/** 不是這幾個 channel 的事件就略過。 */
export function checkFrame(where: string, frame: unknown): void {
  if (typeof frame !== 'object' || frame === null) return;
  const { type, method, event } = frame as { type?: unknown; method?: unknown; event?: unknown };
  if (type === 'input-requested') return checkFrame(where, event);
  if (type !== 'event' || typeof method !== 'string' || !CHECKED.has(method)) return;
  const parsed = (method === 'custom' ? CustomEventSchema : ChannelEventSchema).safeParse(frame);
  if (parsed.success) return;
  frameViolations.push(
    `${where}：${JSON.stringify(frame)}\n${JSON.stringify(parsed.error.issues)}`,
  );
}
