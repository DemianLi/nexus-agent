import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { MCP_URL_HELD_BY_HOST, withMcpUrlsHeldByHost } from './composition-mcp-bridge.js';
import type { KernelRow } from './kernel-tree.js';
import { LeafTree } from './leaf-tree.js';
import { loadPluginConfig } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const QUERY_SECRET = 'QSECRET-in-query-0123';
const PATH_SECRET = 'PSECRET-in-path-4567';
const HOST = 'mcp-secret-host.example.test:8443';

function patchFor(url: string): string {
  const file = join(temps.tempDir('nexus-mcp-url-'), 'mcp.patch.yml');
  const config = {
    serverName: 'notes',
    approval: { default: 'allow' },
    connection: { transport: 'http', url },
  };
  writeFileSync(
    file,
    [
      '- insert:',
      '    - id: mcp',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify(config)}`,
      '',
    ].join('\n'),
  );
  return file;
}

function stringsIn(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null || seen.has(value)) return [];
  seen.add(value);
  const children =
    value instanceof Map ? [...value.keys(), ...value.values()] : Object.values(value);
  return children.flatMap((child) => stringsIn(child, seen));
}

async function loadInLeaf(url: string): Promise<{
  readonly loaded: LoadedPluginConfig;
  readonly committed: readonly KernelRow[];
}> {
  const tree = new LeafTree();
  const committed: KernelRow[] = [];
  tree.bindKernelSink({
    commit: async (rows) => {
      committed.push(...rows);
      return new Map(rows.map((row) => [row.manifest.name, { kind: 'active' }]));
    },
  });
  const loaded = await loadPluginConfig({ overlays: [patchFor(url)] }, { tree });
  return { loaded, committed };
}

const mcpEntry = (loaded: LoadedPluginConfig) =>
  loaded.entries.find((entry) => entry.name === '@nexus/plugin-mcp' && entry.id === 'mcp');

const urlOf = (entry: { readonly config?: unknown } | undefined): unknown =>
  (entry?.config as { connection?: { url?: unknown } } | undefined)?.connection?.url;

describe('組合模式的葉子讀清單：mcp 列的網址不留在葉子（#3865）', () => {
  const url = `https://${HOST}/mcp/${PATH_SECRET}?token=${QUERY_SECRET}#${QUERY_SECRET}`;

  it('網址換成占位值：讀完清單留下的條目、插件與送進內核的列，都找不到原網址的 host、path、query', async () => {
    const { loaded, committed } = await loadInLeaf(url);
    expect(urlOf(mcpEntry(loaded))).toBe(MCP_URL_HELD_BY_HOST);
    expect(committed.some((row) => urlOf(row) === MCP_URL_HELD_BY_HOST)).toBe(true);
    const held = [...stringsIn(loaded), ...stringsIn(committed)].join('\n');
    for (const piece of [QUERY_SECRET, PATH_SECRET, HOST]) expect(held).not.toContain(piece);
    expect(loaded.dropped.filter((drop) => drop.id === 'mcp')).toEqual([]);
  });

  it('不在組合模式（沒有葉子的樹）：網址照原樣留著，宿主那份表也從這裡來', async () => {
    const loaded = await loadPluginConfig({ overlays: [patchFor(url)] });
    expect(urlOf(mcpEntry(loaded))).toBe(url);
  });

  it('過不了 schema 的網址（帶帳密）：葉子跟沒換之前一樣判成設定錯誤，原文也不留', async () => {
    const bad = `https://user:${QUERY_SECRET}@${HOST}/mcp`;
    const plain = await loadPluginConfig({ overlays: [patchFor(bad)] });
    const { loaded } = await loadInLeaf(bad);
    const dropOf = (one: LoadedPluginConfig) =>
      one.dropped
        .filter((drop) => drop.id === 'mcp')
        .map(({ stage, message }) => ({ stage, message }));
    expect(dropOf(plain)).toHaveLength(1);
    expect(dropOf(loaded)).toEqual(dropOf(plain));
    const held = stringsIn(loaded).join('\n');
    for (const piece of [QUERY_SECRET, HOST]) expect(held).not.toContain(piece);
  });
});

describe('withMcpUrlsHeldByHost 只換 mcp 列的 connection.url', () => {
  it('別的插件、設定不是物件、沒有 connection、stdio：原樣回同一個物件', () => {
    const untouched = [
      {
        name: '@nexus/plugin-other',
        config: { connection: { transport: 'http', url: 'https://x.test/?t=1' } },
      },
      { name: '@nexus/plugin-mcp', config: null },
      { name: '@nexus/plugin-mcp' },
      { name: '@nexus/plugin-mcp', config: { serverName: 'bare' } },
      {
        name: '@nexus/plugin-mcp',
        config: { connection: { transport: 'stdio', command: 'node' } },
      },
    ];
    const out = withMcpUrlsHeldByHost(untouched);
    untouched.forEach((entry, index) => {
      expect(out[index], entry.name).toBe(entry);
    });
  });

  it('mcp 的 http 列：合法的換成占位值，過不了 schema 的換成照樣過不了的值；原物件不動', () => {
    const good = {
      name: '@nexus/plugin-mcp',
      config: { serverName: 'a', connection: { transport: 'http', url: 'https://h.test/mcp?t=s' } },
    };
    const bad = {
      name: '@nexus/plugin-mcp',
      config: { serverName: 'b', connection: { transport: 'http', url: 'https://u:p@h.test/' } },
    };
    const [outGood, outBad] = withMcpUrlsHeldByHost([good, bad]);
    expect(urlOf(outGood)).toBe(MCP_URL_HELD_BY_HOST);
    expect(urlOf(outBad)).not.toBe(MCP_URL_HELD_BY_HOST);
    expect(urlOf(outBad)).not.toContain('h.test');
    expect(urlOf(good)).toBe('https://h.test/mcp?t=s');
  });
});
