// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { initialSizeProblems, type BuiltChunk } from '../bundle-budget';

const chunk = (fileName: string, patch: Partial<BuiltChunk> = {}): BuiltChunk => ({
  fileName,
  isEntry: false,
  name: fileName,
  imports: [],
  moduleIds: [],
  css: [],
  gzipBytes: 10,
  ...patch,
});
const entry = (patch: Partial<BuiltChunk> = {}) =>
  chunk('entry.js', { isEntry: true, name: 'index', imports: ['vendor.js'], ...patch });
const limit = { js: 100, css: 50 };

describe('首屏大小的護欄（#3935）', () => {
  it('只算進入點靜態帶到的 chunk 與 CSS，延後載入的不算', () => {
    const result = initialSizeProblems(
      [
        entry({ css: ['a.css'] }),
        chunk('vendor.js', { gzipBytes: 90, imports: ['entry.js'] }),
        chunk('katex.js', { gzipBytes: 999, moduleIds: ['/x/node_modules/katex/dist/katex.mjs'] }),
      ],
      new Map([
        ['a.css', 50],
        ['katex.css', 999],
      ]),
      limit,
    );
    expect(result).toEqual({ js: 100, css: 50, problems: [] });
  });

  it('JS 或 CSS 超過上限就報', () => {
    const { problems } = initialSizeProblems(
      [entry({ css: ['a.css'] }), chunk('vendor.js', { gzipBytes: 91 })],
      new Map([['a.css', 51]]),
      limit,
    );
    expect(problems).toEqual([
      '首屏 JS gzip 101 B，超過上限 100 B',
      '首屏 CSS gzip 51 B，超過上限 50 B',
    ]);
  });

  it.each([
    '/x/node_modules/katex/dist/katex.mjs',
    '/x/web/src/features/account-admin/panel.tsx',
    '/x/web/src/features/deliverable/preview.tsx',
    '/x/web/src/features/trace/panel.tsx',
  ])('延後載入的模組跑回首屏就報：%s', (id) => {
    const { problems } = initialSizeProblems(
      [entry(), chunk('vendor.js', { moduleIds: [id] })],
      new Map(),
      limit,
    );
    expect(problems).toEqual([`延後載入的模組跑回首屏：${id}（在 vendor.js）`]);
  });

  it('找不到 index 進入點就報', () => {
    const { problems } = initialSizeProblems(
      [chunk('login.js', { isEntry: true, name: 'login' })],
      new Map(),
      limit,
    );
    expect(problems).toEqual(['產物裡沒有 index 進入點']);
  });
});
