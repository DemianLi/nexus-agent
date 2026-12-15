// @vitest-environment node
/**
 * `web/eslint.config.js` 擋以值 import zod 與下行框宣告的那一條（[#3336](https://github.com/DemianLi/nexus-agent/issues/3336)）：
 * 宣告 `@nexus/wire` 的 `channel-schema.ts` 是 zod 寫的，瀏覽器只拿它的型別，zod 不進包。
 *
 * 做法同 `uuid-lint.test.ts`：量 web 真的那份設定，違規碼放在記憶體裡、`filePath` 是虛擬路徑。
 */

import { fileURLToPath } from 'node:url';

import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const WEB = fileURLToPath(new URL('../../..', import.meta.url));

const eslint = new ESLint({ cwd: WEB, overrideConfigFile: `${WEB}eslint.config.js` });

async function restricted(code: string, file = 'src/probe.ts'): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: `${WEB}${file}` });
  const messages = result?.messages ?? [];
  expect(messages.filter((m) => m.fatal === true).map((m) => m.message)).toEqual([]);
  return messages
    .filter((m) => m.ruleId === '@typescript-eslint/no-restricted-imports')
    .map((m) => m.message);
}

describe('lint 擋 zod 進瀏覽器的包（#3336）', () => {
  it.each([
    ["import { z } from 'zod';\n\nexport const name = z.string();\n", 'zod'],
    ["import * as z from 'zod/v4';\n\nexport const name = z.string();\n", 'zod 的子路徑'],
    [
      "import { ChannelEventSchema } from '@nexus/wire/src/channel-schema.js';\n\nexport const schema = ChannelEventSchema;\n",
      '宣告檔',
    ],
  ])('原始碼以值 import：一則錯（%#，%s）', async (code) => {
    expect(await restricted(code)).toHaveLength(1);
  });

  it('import type 照放：編譯完就消失', async () => {
    const code = [
      "import type { z } from 'zod';",
      "import type { ChannelEvent } from '@nexus/wire/src/channel-schema.js';",
      '',
      'export type Probe = [z.ZodType, ChannelEvent];',
      '',
    ].join('\n');
    expect(await restricted(code)).toEqual([]);
  });

  it('測試檔不擋：測試不進包', async () => {
    expect(
      await restricted(
        "import { z } from 'zod';\n\nexport const name = z.string();\n",
        'src/probe.test.ts',
      ),
    ).toEqual([]);
  });
});
