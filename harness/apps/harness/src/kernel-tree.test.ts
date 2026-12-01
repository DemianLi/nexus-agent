import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { manifest as echoManifest } from '@nexus/plugin-echo';
import { describe, expect, it } from 'vitest';

import {
  KERNEL_ROW_IDS,
  kernelManifestOf,
  kernelTreeDocument,
  writeKernelTreeFile,
} from './kernel-tree.js';

describe('組合行程的期望樹', () => {
  it('列的依賴逐項取自插件 manifest 的 consumes，不另寫第二份', () => {
    const [row] = kernelTreeDocument().rows;
    expect(row?.manifest).toEqual({
      name: echoManifest.id,
      inject: echoManifest.consumes.map((consume) => ({
        service: consume.token,
        range: consume.range,
      })),
    });
    expect(row?.manifest.inject.length).toBeGreaterThan(0);
  });

  it('manifest 多了一項依賴，期望樹就跟著多一項（對不上會紅）', () => {
    const changed = {
      ...echoManifest,
      consumes: [...echoManifest.consumes, { token: 'clock', range: '^1.0.0' }],
    };
    expect(kernelManifestOf(changed).inject.map((inject) => inject.service)).toEqual([
      ...echoManifest.consumes.map((consume) => consume.token),
      'clock',
    ]);
  });

  it('內核這一側提供 tools，列 id 就是 manifest 的 id', () => {
    const document = kernelTreeDocument();
    expect(document.host).toEqual(['tools']);
    expect(KERNEL_ROW_IDS).toEqual(document.rows.map((row) => row.manifest.name));
    expect(KERNEL_ROW_IDS).toEqual([echoManifest.id]);
  });

  it('寫成檔：內容就是文件本身，權限只有擁有者', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nexus-kernel-tree-'));
    try {
      const file = join(dir, 'tree.json');
      writeKernelTreeFile(file);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(kernelTreeDocument());
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
