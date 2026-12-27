/**
 * 把持久化型別圖排成給人讀的中文目錄 `docs/reference/persistence-catalog.md`。
 *
 * 內容只取自型別圖。每個根一節，型別用接近 TypeScript 的寫法整個展開在程式碼區塊裡（區塊裡的 `|` 不會被當成表格分隔）；
 * 具名型別另列摘要與宣告檔。傳進來的是精簡清單，宣告位置沒有行號，原始碼增刪註解不會讓目錄過期。
 * 生成指令是 `gen-persistence-catalog.ts`，`persistence-changes.ts` 寫紀錄時也一起寫；新鮮度由
 * `persistence-schema.test.ts` 驗。
 *
 * @module
 */

import type {
  CanonicalSchema,
  PersistenceSchemaSnapshot,
  SchemaNode,
} from './persistence-schema-model.js';

/** 生成物的位置，相對於 repo 根。 */
export const PERSISTENCE_CATALOG_PATH = 'docs/reference/persistence-catalog.md';

/** 重新生成的指令：新鮮度測試與 `--check` 失敗時印出來。 */
export const PERSISTENCE_CATALOG_REGENERATE =
  'pnpm --filter @nexus/harness run gen-persistence-catalog';

const KIND_LABELS = { header: 'header', envelope: '事件封裝', event: '事件' } as const;

const INDENT = '  ';

/**
 * 目錄的全文。
 *
 * @param snapshot - {@link ./persistence-schema-model.ts} 的精簡清單。
 */
export function renderPersistenceCatalog(snapshot: PersistenceSchemaSnapshot): string {
  const lines = [
    '# 持久化型別目錄',
    '',
    `這份檔是程式從型別圖產生的，不要手改。重新產生：\`${PERSISTENCE_CATALOG_REGENERATE}\`。機器讀的版本是 [型別圖](persistence-schema.json)，變更紀錄見 [persistence-changes](../persistence-changes/README.md)。`,
    '',
    '讀法：',
    '',
    '- `name: 型別` 是必填欄位，`name?: 型別` 是選填欄位（可以不出現）。',
    '- `A | B` 是聯集；`"x"`、`1`、`true` 是字面量；`T[]` 是陣列；`[A, B?, ...C[]]` 是 tuple。',
    '- `[key: K]: V` 是索引簽名；`{}` 是沒有欄位的物件。',
    '- `不透明<any>`、`不透明<unknown>`：這套檢查看不到裡面的結構，裡面的變更不會改摘要，審查時要另外看。',
    '- `#3=` 標記一個遞迴型別，裡面的 `→#3` 指回它。',
    '',
    '## 根',
  ];
  for (const root of snapshot.roots) {
    lines.push(
      '',
      `### ${root.key}`,
      '',
      `- 種類：${KIND_LABELS[root.kind]}`,
      `- 摘要：\`${root.digest}\``,
      '',
      '```text',
      renderSchema(root.schema),
      '```',
    );
  }
  lines.push('', '## 具名型別');
  for (const type of snapshot.types) {
    if (type.names.length === 0) continue;
    lines.push(
      '',
      `### ${type.names.map((name) => `\`${name.slice(name.indexOf('#') + 1)}\``).join('、')}`,
      '',
      `- 摘要：\`${type.digest}\``,
      `- 宣告：${[...new Set(type.sources)].map((source) => `\`${source}\``).join('、')}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/** 從圖的根展開；只有回到祖先節點的邊寫成參照，其餘整個展開。 */
function renderSchema(schema: CanonicalSchema): string {
  const ancestors = new Set<number>();
  const referenced = new Set<number>();

  const render = (id: number): string => {
    if (ancestors.has(id)) {
      referenced.add(id);
      return `→#${String(id)}`;
    }
    const node = schema.nodes[id];
    if (node === undefined) throw new Error(`persistence catalog: missing node ${String(id)}`);
    ancestors.add(id);
    const text = renderNode(node);
    ancestors.delete(id);
    return referenced.delete(id) ? `#${String(id)}=${text}` : text;
  };

  /** 放在 `[]` 前面或 `...` 後面的型別，聯集與帶 `#n=` 標記的要加括號，標記才看得出屬於哪一層。 */
  const element = (id: number): string => {
    const text = render(id);
    const union = schema.nodes[id]?.kind === 'union' && !text.startsWith('→');
    return union || text.startsWith('#') ? `(${text})` : text;
  };

  /** 換行起頭的聯集貼在冒號後面，不留行尾空白。 */
  const member = (label: string, id: number): string => {
    const text = render(id);
    return `${label}:${text.startsWith('\n') ? '' : ' '}${text}`;
  };

  const renderNode = (node: SchemaNode): string => {
    switch (node.kind) {
      case 'primitive':
        return node.type;
      case 'literal':
        return JSON.stringify(node.value);
      case 'opaque':
        return `不透明<${node.reason}>`;
      case 'array':
        return `${element(node.element)}[]`;
      case 'tuple':
        return `[${node.elements
          .map((item) => {
            if (item.rest) return `...${element(item.type)}[]`;
            return item.optional ? `${element(item.type)}?` : render(item.type);
          })
          .join(', ')}]`;
      case 'object': {
        const members = [
          ...node.properties.map((property) =>
            member(`${propertyName(property.name)}${property.optional ? '?' : ''}`, property.type),
          ),
          ...node.indices.map((index) => member(`[key: ${render(index.key)}]`, index.value)),
        ];
        if (members.length === 0) return '{}';
        return `{\n${members.map(indent).join('\n')}\n}`;
      }
      case 'union': {
        const members = node.types.map((type) => render(type));
        if (!members.some((member) => member.includes('\n'))) return members.join(' | ');
        return `\n${members.map((member) => `${INDENT}| ${indent(member).trimStart()}`).join('\n')}`;
      }
    }
  };

  return render(schema.root).trimStart();
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((line) => `${INDENT}${line}`)
    .join('\n');
}

function propertyName(name: string): string {
  return /^[A-Za-z_$][\w$]*$/u.test(name) ? name : JSON.stringify(name);
}
