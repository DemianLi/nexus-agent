/**
 * `leaf-module-graph.test.ts` 的子行程：記下載過的模組，照組合模式葉子的走法組一次對話——載入對話行程的入口、建葉子的根與薄層、
 * 讀出貨清單、把每一列 `v2` 掛上、組一個 agent——最後把記錄寫到 stdout。內核以行程內的假出口代替：提交一到就逐列叫葉子 `apply`。
 *
 * argv[2] 是 `cordis` 時另外載入 Cordis 根：給測試證明記錄器抓得到。
 */

import { writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';

const loaded: string[] = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    loaded.push(`${specifier} -> ${resolved.url}`);
    return resolved;
  },
});

await import('./conversation-process.js');
const { createLeafRoot } = await import('./leaf-root.js');
const { createKernelLeaf, LEAF_HANDLE_NAMES } = await import('./kernel-leaf-host.js');
const { loadDefaultPlugins } = await import('./plugin-config.js');

const root = createLeafRoot({ bridgeLater: true });
const outcomes: Record<string, string> = {};
let rowNumber = 0;
const reports = new Map<number, (outcome: string) => void>();
const leaf = createKernelLeaf(
  root.tree,
  (body) => {
    reports.get(body.row)?.(body.outcome);
    return Promise.resolve();
  },
  async (rows) => {
    for (const { manifest, config } of rows) {
      if (outcomes[manifest.name] !== undefined) continue;
      const row = rowNumber++;
      const reported = new Promise<string>((resolve) => reports.set(row, resolve));
      leaf.apply({
        row,
        era: 0,
        seq: row,
        plugin: manifest.name,
        config,
        handles: LEAF_HANDLE_NAMES.filter(
          (name) =>
            name === 'log' ||
            name === 'events' ||
            manifest.inject.some((wanted) => wanted.service === name),
        ),
      } as unknown as Parameters<typeof leaf.apply>[0]);
      outcomes[manifest.name] = await reported;
    }
  },
  () => undefined,
);

// 出貨清單上沒有、但組合模式要接得上的兩顆（`thread.services` 的消費者與 `memory` handle）。
const extra = join(process.cwd(), 'extra.patch.yml');
writeFileSync(
  extra,
  `- insert:
    - id: memory
      name: '@nexus/plugin-memory'
      config: { sources: ['/MEMORY.md'] }
    - id: mcp
      name: '@nexus/plugin-mcp'
      config:
        serverName: srv
        connection: { transport: stdio, command: 'false' }
`,
  { mode: 0o600 },
);
const list = () =>
  loadDefaultPlugins(
    { serve: true, env: process.env, patches: [extra], warn: () => undefined },
    { tree: root.tree },
  );
await list();
const second = await list();
const assembly = await root.boot('serve', { plugins: second.plugins });
const agent = await assembly.create({ live: false });
await agent.dispose();
await root.dispose();

if (process.argv[2] === 'cordis') await import('./cordis-root.js');

process.stdout.write(`${JSON.stringify({ loaded, outcomes })}\n`, () => process.exit(0));
