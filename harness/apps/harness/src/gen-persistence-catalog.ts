/**
 * 命令列入口：從原始碼抽型別圖，重新生成 `docs/reference/persistence-catalog.md`。不寫變更紀錄。
 *
 * `--check` 只比對、不寫檔，過期或缺檔就以非零碼結束；`--root DIR` 換一個 repo 根。抽取失敗時不寫檔。
 *
 * @module
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from './error-message.js';
import {
  PERSISTENCE_CATALOG_PATH,
  PERSISTENCE_CATALOG_REGENERATE,
  renderPersistenceCatalog,
} from './persistence-catalog.js';
import { extractPersistenceSchema } from './persistence-schema.js';
import { persistenceSchemaSnapshot } from './persistence-schema-model.js';
import { repositoryRoot } from './repository-root.js';

const { values } = parseArgs({
  options: { check: { type: 'boolean' }, root: { type: 'string' } },
});
const root = values.root ?? repositoryRoot();
const path = join(root, PERSISTENCE_CATALOG_PATH);

let rendered: string;
try {
  rendered = renderPersistenceCatalog(persistenceSchemaSnapshot(extractPersistenceSchema(root)));
} catch (error) {
  console.error('gen-persistence-catalog：產生失敗，沒有寫檔');
  console.error(`  ${errorMessage(error)}`);
  process.exit(1);
}

if (values.check === true) {
  let committed: string | undefined;
  try {
    committed = readFileSync(path, 'utf8');
  } catch {
    committed = undefined;
  }
  if (committed !== rendered) {
    console.error(
      `gen-persistence-catalog：${PERSISTENCE_CATALOG_PATH} 缺漏或跟原始碼不一致。重新生成：${PERSISTENCE_CATALOG_REGENERATE}`,
    );
    process.exit(1);
  }
  console.log(`gen-persistence-catalog：${PERSISTENCE_CATALOG_PATH} 是最新的。`);
} else {
  writeFileSync(path, rendered);
  console.log(`gen-persistence-catalog：寫入 ${PERSISTENCE_CATALOG_PATH}。`);
}
