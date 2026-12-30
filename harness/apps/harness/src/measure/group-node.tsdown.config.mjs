import { join } from 'node:path';

import { defineConfig } from 'tsdown';

import { ROOT, workspacePackages } from '../../../../scripts/workspace-packages.ts';

/**
 * 跟根目錄的 `tsdown.config.ts` 同一組設定，只替 harness 多加量具的兩個入口：量具與產品共用同一份 `lib/` 的 chunk，
 * 對照那一臂（真的 per-thread）跑的也是這一份。不改 manifest，所以產品的建置不受影響。
 */
export default defineConfig(
  workspacePackages().map((pkg) => ({
    cwd: join(ROOT, pkg.dir),
    entry: {
      ...pkg.entries,
      ...(pkg.name === '@nexus/harness' && {
        'measure/group-node-host': 'src/measure/group-node-host.ts',
        'measure/group-node-fault.fixture': 'src/measure/group-node-fault.fixture.ts',
      }),
    },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { neverBundle: true },
  })),
);
