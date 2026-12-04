/**
 * 受管的產品檔**不靠行內 `eslint-disable`** 也沒有 `no-restricted-*` 違規：用 `allowInlineConfig: false` 的同一份設定 lint 真檔
 * （[#2557](https://github.com/DemianLi/nexus-agent/issues/2557)）。
 *
 * 量的是這個套件**真的那份** `eslint.config.js`（`overrideConfigFile`），不是手搭一份相似的設定。
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));

/** 套件的設定，但**不認行內的 `eslint-disable`**：檔裡有被 disable 蓋住的違規，用它 lint 就會露出來。 */
const eslintIgnoringInline = new ESLint({
  cwd: PACKAGE,
  overrideConfigFile: `${PACKAGE}eslint.config.js`,
  allowInlineConfig: false,
});

/** `src/` 頂層的 `.ts` 產品檔：測試檔以外的全部（「受管的就是這三個檔」釘住）。 */
const MANAGED = readdirSync(`${PACKAGE}src`)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
  .map((name) => `src/${name}`)
  .sort();

/**
 * **暖身：ESLint 第一次載入設定的一次性成本不能算在第一條測試頭上**（[#2412](https://github.com/DemianLi/nexus-agent/issues/2412)）。
 *
 * 設定檔在第一次 `lintText`／`calculateConfigForFile` 才載入：根目錄那份 import `typescript-eslint`，連帶載入 `typescript`
 * 本體，本機約 400ms；載過之後每次 `lintText` 只要個位數到幾十 ms。CI 上好幾個套件的測試同時跑時，這段放大到 2–5 秒（量測見
 * #2412），全落在檔裡的第一條，貼著它預設的 5 秒逾時。所以在這裡先付掉，每條測試的逾時只蓋熱路徑。hook 的逾時明講成遠高於實測的
 * 60 秒：預設的 10 秒不到 #2412 在 CI 上量到最慢那次（5.4 秒）的兩倍。
 *
 * 暖身只 lint 一段空字串、不做斷言。
 */
beforeAll(async () => {
  await eslintIgnoringInline.lintText('', { filePath: `${PACKAGE}src/index.ts` });
}, 60_000);

describe('受管的產品檔沒有靠 eslint-disable 放行的 SDK 違規（#2557）', () => {
  it('受管的就是這三個檔', () => {
    expect(MANAGED).toEqual(['src/index.ts', 'src/sandbox-escalation.ts', 'src/sandbox-mode.ts']);
  });

  it.each(MANAGED)('%s：不認行內 disable 照樣沒有 no-restricted-* 的違規', async (file) => {
    const [result] = await eslintIgnoringInline.lintText(
      readFileSync(`${PACKAGE}${file}`, 'utf8'),
      {
        filePath: `${PACKAGE}${file}`,
      },
    );
    const messages = result?.messages ?? [];
    expect(messages.filter((m) => m.fatal === true).map((m) => m.message)).toEqual([]);
    expect(
      messages
        .filter((m) => m.ruleId === 'no-restricted-syntax' || m.ruleId === 'no-restricted-imports')
        .map((m) => `${m.line}: ${m.message}`),
    ).toEqual([]);
  });
});
