import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { manifest as echoManifest } from '@nexus/plugin-echo';
import { describe, expect, it } from 'vitest';

import {
  KERNEL_HOST_SERVICES,
  kernelManifestOf,
  kernelRowOf,
  kernelTreeDocument,
  writeKernelTreeFile,
} from './kernel-tree.js';

describe('組合行程的期望樹', () => {
  it('列的依賴逐項取自插件 manifest 的 consumes，不另寫第二份', () => {
    const row = kernelRowOf(echoManifest, { prefix: '甲' }, echoManifest.id);
    expect(row.manifest).toEqual({
      name: echoManifest.id,
      inject: echoManifest.consumes.map((consume) => ({
        service: consume.token,
        range: consume.range,
        intervals: [
          [
            [2, 0, 0],
            [3, 0, 0],
          ],
        ],
      })),
    });
    expect(row.manifest.inject.length).toBeGreaterThan(0);
  });

  it('列的 config 照清單帶進去，不是寫死的 {}；清單沒寫設定才是 {}', () => {
    expect(kernelRowOf(echoManifest, { prefix: '甲' }, echoManifest.id).config).toEqual({
      prefix: '甲',
    });
    expect(kernelRowOf(echoManifest, undefined, echoManifest.id).config).toEqual({});
  });

  it('內核裡的名字是列 id：同一個插件的第二列不跟第一列同名（#3891）', () => {
    expect(kernelRowOf(echoManifest, {}, 'echo-2').manifest.name).toBe('echo-2');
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

  it('選配的依賴帶 optional: true 進 inject，必填的不帶那一欄', () => {
    const changed = {
      ...echoManifest,
      consumes: [...echoManifest.consumes, { token: 'clock', range: '^1.0.0', optional: true }],
    };
    const inject = kernelManifestOf(changed).inject;
    expect(inject).toContainEqual({
      service: 'clock',
      range: '^1.0.0',
      intervals: [
        [
          [1, 0, 0],
          [2, 0, 0],
        ],
      ],
      optional: true,
    });
    expect(inject.filter((item) => item.optional !== undefined)).toHaveLength(1);
  });

  it('什麼版本都不收的範圍送空的區間清單；讀不懂的範圍拋，不當成沒寫', () => {
    const withRange = (range: string) =>
      kernelManifestOf({ ...echoManifest, consumes: [{ token: 'clock', range }] }).inject;
    expect(withRange('<0.0.0')).toEqual([{ service: 'clock', range: '<0.0.0', intervals: [] }]);
    expect(() => withRange('latest')).toThrow('latest');
  });

  it('提供的服務逐項取自 manifest 的 provides；沒提供的列不帶那一欄', () => {
    const provides = [{ token: 'greeter', version: '1.2.0' }];
    expect(kernelManifestOf({ ...echoManifest, provides }).provides).toEqual([
      { name: 'greeter', version: '1.2.0' },
    ]);
    expect(kernelManifestOf(echoManifest)).not.toHaveProperty('provides');
  });

  it('檔裡只有宿主提供的服務（名字加版本），列在起來之後由葉子送', () => {
    const document = kernelTreeDocument();
    expect(document.host).toEqual(KERNEL_HOST_SERVICES);
    expect(document.host.map((service) => service.name)).toContain('tools');
    expect(document.rows).toEqual([]);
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
