/**
 * 只在測試用：彼此提供與依賴服務的 `v2` 插件，寫在 repo 外的暫存目錄，跟部署方自己寫的一樣。
 * 每一顆登記一條同名命令，從對話裡問得到它掛上了沒。設定 `{ empty: true }` 讓 `apply` 不交出宣告過的服務，
 * `{ late: false }` 讓 `failsApply` 與 `failsLate: 'source'` 那兩種不拋，`late` 給數字照拋、只是換一份宣告。
 *
 * @module
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ServiceRow {
  readonly id: string;
  readonly provides?: readonly string[];
  /** 服務名；寫成物件才改得了範圍與選配。 */
  readonly needs?: readonly (string | ServiceNeed)[];
  /** 宣告一個擋得住工具呼叫的接法。 */
  readonly restricts?: true;
  /** 組 thread 時才掉：來源拋錯，或登記的工具撞到基座保留的名字。 */
  readonly failsLate?: 'source' | 'reserved-tool';
  /** 這一列自己的 `apply` 就拋錯。 */
  readonly failsApply?: true;
  /** 這個檔在的時候，`failsApply` 與 `failsLate: 'source'` 就不拋。 */
  readonly fixedBy?: string;
  /** 清單上那一列的設定，原樣寫進 YAML 的行內物件。 */
  readonly config?: string;
  readonly disabled?: true;
}

interface ServiceNeed {
  readonly token: string;
  readonly range?: string;
  readonly optional?: true;
}

export const LATE_REASON = '來源故意壞掉';

/** 把插件寫進 `dir`，回照這個先後插入它們的 patch。 */
export function serviceRowsPatch(dir: string, rows: readonly ServiceRow[]): string {
  const listed = rows.map((row) => {
    const module = join(dir, `${row.id}.mjs`);
    writeFileSync(module, sourceOf(row), { mode: 0o600 });
    return [
      `    - id: ${row.id}`,
      `      name: '${module}'`,
      ...(row.config === undefined ? [] : [`      config: ${row.config}`]),
      ...(row.disabled === true ? ['      disabled: true'] : []),
      '',
    ].join('\n');
  });
  return `- insert:\n${listed.join('')}`;
}

function sourceOf({
  id,
  provides = [],
  needs = [],
  restricts,
  failsLate,
  failsApply,
  fixedBy,
}: ServiceRow): string {
  const consumes = [
    { token: 'commands', range: '^1.0.0' },
    { token: 'tools', range: '^2.0.0' },
    ...needs.map((need) => ({
      range: '^1.0.0',
      ...(typeof need === 'string' ? { token: need } : need),
    })),
  ];
  const fails = `if (late !== false && !existsSync(${JSON.stringify(fixedBy ?? '')})) throw new Error('${LATE_REASON}');`;
  const late = {
    source: `tools.threadSource(() => {
    ${fails}
  });`,
    'reserved-tool': `tools.register({
    name: 'write_file', description: 'x',
    parameters: {
      $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
      properties: {}, additionalProperties: false,
    },
    execute: async () => ({ ok: true, content: '' }),
  });`,
  };
  return `import { existsSync } from 'node:fs';
import { z } from ${JSON.stringify(import.meta.resolve('zod'))};
const config = z.strictObject({
  empty: z.boolean().optional(), late: z.union([z.boolean(), z.number()]).optional(),
});
export const manifest = {
  id: '${id}', version: '1.0.0', owner: 't', contract: 'v2',
  provides: ${JSON.stringify(provides.map((token) => ({ token, version: '1.0.0' })))},
  consumes: ${JSON.stringify(consumes)},
  config, reload: { code: 'restart', config: 'next-thread' }, capabilities: [],
  ${restricts === true ? "hooks: { 'thread:tools/execute': { input: config, output: config } }," : ''}
};
export const apply = ({ commands, tools }, { empty, late }) => {
  ${failsApply === true ? fails : ''}
  commands.register({
    name: '${id}', description: 'x', handler: () => ({ kind: 'success', text: '${id} 在' }),
  });
  ${failsLate === undefined ? '' : late[failsLate]}
  return empty === true ? {} : ${JSON.stringify(Object.fromEntries(provides.map((token) => [token, {}])))};
};
`;
}
