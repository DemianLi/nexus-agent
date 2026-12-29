/**
 * 使用者在主對話說到第幾句，給「每一句話最多等一次重連」用。
 *
 * 只數人送出的（一輪開頭的 `message`）與人插的話。核准或回答反問之後的 `resume`、目標續跑、背景子代理回報都不算；子代理的呼叫讀的也是
 * 這一份，所以用主對話目前那一句。數字只在這個行程裡有意義，接回對話重新算，不寫進日誌。
 *
 * @module
 */

import type { ToolThread } from '@nexus/tools';

/** `thread.join()` 的參與者收到的 `SessionSubject`，只寫這裡讀的部分：插件不相依 `@nexus/session`。 */
interface Subject {
  readonly address: { readonly kind: string };
  observe(
    listener: (event: {
      readonly type: string;
      readonly data: {
        readonly kind?: string;
        readonly source?: { readonly kind?: string };
      };
    }) => void,
  ): void;
}

/**
 * 接上這條 thread 的主對話，數使用者的話。要在來源結束之前叫。
 *
 * @returns 讀現在是第幾句；這條 thread 沒有接上會話回 `undefined`。
 */
export function countSentences(thread: ToolThread): () => number | undefined {
  let sentence: number | undefined;
  thread.join?.((subject) => {
    const root = subject as Subject;
    if (root.address.kind !== 'root') return;
    sentence = 0;
    root.observe(({ type, data }) => {
      const human =
        (type === 'turn/start' && data.kind === 'message') ||
        (type === 'user/message' && data.source?.kind === 'user');
      if (human) sentence = (sentence ?? 0) + 1;
    });
  });
  return () => sentence;
}
