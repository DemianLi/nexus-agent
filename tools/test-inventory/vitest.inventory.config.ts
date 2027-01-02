// 盤點用（#4827）：`run_ts` 複製到副本的 app 底下。產品自己的設定照舊，只多掛一個 setup。
import { mergeConfig } from 'vitest/config';

import base from './vitest.config.ts';

export default mergeConfig(base, { test: { setupFiles: ['./wait-site.setup.ts'] } });
