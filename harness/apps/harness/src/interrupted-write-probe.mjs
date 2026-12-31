/* global URL */
/**
 * 測試專用：讓一次工作區寫入停在 `rename` 前或後，用 `node --import <這個檔>?target=…&marker=…&cut=… lib/serve.js …` 起 serve。
 *
 * 只攔目的地檔名是 `target` 的 `rename`：`cut` 是 `before` 就不做，`after` 就做完；兩種都在 `marker` 追加一行，然後不返回。
 * `marker` 要放在對話行程寫得到的地方（harness home 的 `cache/`）。
 */

import { appendFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';

const params = new URL(import.meta.url).searchParams;
const target = params.get('target');
const marker = params.get('marker');
const cut = params.get('cut');
const { rename } = fs;

fs.rename = async (from, to) => {
  if (basename(String(to)) !== target) return rename(from, to);
  if (cut === 'after') await rename(from, to);
  appendFileSync(marker, `${cut}\n`);
  return new Promise(() => {});
};
syncBuiltinESMExports();
