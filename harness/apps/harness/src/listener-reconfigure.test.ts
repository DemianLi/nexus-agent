import { afterEach, describe } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { listenerReconfigureScenarios } from './kernel-listener-reconfigure.testkit.js';

const roots: CordisRoot[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose();
});

describe('事件訂閱遇到換設定與停用（single 模式、真的 Cordis 樹、真的組裝）', () => {
  listenerReconfigureScenarios(async (options) => {
    const root = createCordisRoot(options);
    roots.push(root);
    return root;
  });
});
