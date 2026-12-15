// @vitest-environment node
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
    [
      "import { UPLINK_RESULT_SCHEMAS } from '@nexus/wire/src/uplink-result-schema.js';\n\nexport const schemas = UPLINK_RESULT_SCHEMAS;\n",
      '上行結果的宣告檔',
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
