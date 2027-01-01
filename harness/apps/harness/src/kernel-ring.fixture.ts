/**
 * 只在測試用：依賴繞成一圈的插件。每一顆提供 `<id>.svc`，沒有別的事做；寫在 repo 外的暫存目錄，跟部署方自己寫的一樣。
 *
 * @module
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RingRow {
  readonly id: string;
  readonly needs: string;
  readonly optional: boolean;
}

/** `id` 依賴 `needs` 提供的服務，預設選配。 */
export const ring = (id: string, needs: string, optional = true): RingRow => ({
  id,
  needs,
  optional,
});

/** 把插件寫進 `dir`，回照這個先後插入它們的 patch。 */
export function ringPatch(dir: string, rows: readonly RingRow[]): string {
  const listed = rows.map(({ id, needs, optional }) => {
    const module = join(dir, `${id}.mjs`);
    const consumes = [{ token: `${needs}.svc`, range: '^1.0.0', ...(optional && { optional }) }];
    writeFileSync(
      module,
      `import { z } from ${JSON.stringify(import.meta.resolve('zod'))};
export const manifest = {
  id: '${id}', version: '1.0.0', owner: 't', contract: 'v2',
  provides: [{ token: '${id}.svc', version: '1.0.0' }], consumes: ${JSON.stringify(consumes)},
  config: z.strictObject({}), reload: { code: 'restart', config: 'next-thread' }, capabilities: [],
};
export const apply = () => ({ '${id}.svc': {} });
`,
      { mode: 0o600 },
    );
    return `    - id: ${id}\n      name: '${module}'\n`;
  });
  return `- insert:\n${listed.join('')}`;
}
