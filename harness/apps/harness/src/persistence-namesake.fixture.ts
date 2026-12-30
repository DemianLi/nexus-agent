/** 不是 `@nexus/core/session-persistence`、插件名卻是 `session-persistence` 的列，三種寫法各一。 */

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const zod = new URL('index.js', pathToFileURL(createRequire(import.meta.url).resolve('zod'))).href;

const v2Module = (id: string, name?: string): string => `import { z } from ${JSON.stringify(zod)};
${name === undefined ? '' : `export const name = ${JSON.stringify(name)};\n`}export const manifest = {
  id: ${JSON.stringify(id)}, version: '1.0.0', owner: 'test', contract: 'v2', provides: [], consumes: [],
  config: z.strictObject({}), reload: { code: 'restart', config: 'next-thread' }, capabilities: [],
};
export function apply() {}
`;

const MODULES = {
  相容層插件: "export default { name: 'session-persistence', apply() {} };\n",
  'v2 插件（manifest id）': v2Module('session-persistence'),
  'v2 插件（具名匯出 name）': v2Module('my-persistence', 'session-persistence'),
} as const;

export type Namesake = keyof typeof MODULES | '原始碼路徑';

export const NAMESAKES: readonly Namesake[] = [
  ...(Object.keys(MODULES) as (keyof typeof MODULES)[]),
  '原始碼路徑',
];

/**
 * 一列的 `name`：前幾種寫進 `directory`（要只有自己動得了），原始碼路徑指到 `source`（那個模組在樹上的檔）。
 */
export function namesakeModule(kind: Namesake, directory: string, source: string): string {
  if (kind === '原始碼路徑') return pathToFileURL(source).href;
  const path = join(directory, 'my-persistence.mjs');
  writeFileSync(path, MODULES[kind], { mode: 0o600 });
  return path;
}
