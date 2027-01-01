/** 找不到監督行程時的訊息。原始碼樹可能已經編好執行檔，所以整檔把「往上找」換成找不到。 */
import { describe, expect, it, vi } from 'vitest';

import { launchProcessModel } from './process-launcher.js';

vi.mock('./native-binary.js', () => ({ findNativeBinary: () => undefined }));

describe('launchProcessModel', () => {
  it('找不到監督行程：訊息講去哪裡找、怎麼辦', () => {
    expect(() =>
      launchProcessModel({
        argv: [],
        flag: undefined,
        env: { NEXUS_AGENT_HOME: '/nonexistent-home' },
        platform: 'linux',
      }),
    ).toThrow(/找不到監督行程.*supervisorBinary.*run serve/u);
  });
});
