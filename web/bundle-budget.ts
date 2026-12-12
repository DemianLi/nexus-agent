/**
 * 首屏大小的護欄（[#3935](https://github.com/DemianLi/nexus-agent/issues/3935)）：`index.html` 一開就要抓的東西
 * （進入點與它靜態 import 到的 chunk、它們帶的 CSS）gzip 後不准超過上限，延後載入的模組不准跑回這一批裡。
 * 超過或跑回來就讓建置失敗。上限要調就在這裡改，PR 內文寫原因。
 */

import { gzipSync } from 'node:zlib';

import type { Plugin } from 'vite';

/** gzip 後的位元組上限。#3935 量到 JS 439,458、CSS 75,985，各留約 5%。 */
export const INITIAL_LIMIT = { js: 461_000, css: 80_000 };

/** 延後載入的模組：出現在首屏那一批就是有人又靜態 import 了它。 */
export const DEFERRED_MODULES: readonly RegExp[] = [
  /\/node_modules\/katex\//,
  /\/src\/features\/account-admin\/panel\.tsx$/,
  /\/src\/features\/deliverable\/preview\.tsx$/,
  /\/src\/features\/trace\/panel\.tsx$/,
];

export interface BuiltChunk {
  readonly fileName: string;
  readonly isEntry: boolean;
  readonly name: string;
  readonly imports: readonly string[];
  readonly moduleIds: readonly string[];
  readonly css: readonly string[];
  readonly gzipBytes: number;
}

export function initialSizeProblems(
  chunks: readonly BuiltChunk[],
  cssBytes: ReadonlyMap<string, number>,
  limit: { readonly js: number; readonly css: number } = INITIAL_LIMIT,
): { readonly js: number; readonly css: number; readonly problems: readonly string[] } {
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const entry = chunks.find((chunk) => chunk.isEntry && chunk.name === 'index');
  if (entry === undefined) return { js: 0, css: 0, problems: ['產物裡沒有 index 進入點'] };
  const initial = new Set([entry]);
  for (const chunk of initial) {
    for (const name of chunk.imports) {
      const next = byName.get(name);
      if (next !== undefined) initial.add(next);
    }
  }
  const problems: string[] = [];
  let js = 0;
  const css = new Set<string>();
  for (const chunk of initial) {
    js += chunk.gzipBytes;
    for (const name of chunk.css) css.add(name);
    for (const id of chunk.moduleIds) {
      if (DEFERRED_MODULES.some((pattern) => pattern.test(id))) {
        problems.push(`延後載入的模組跑回首屏：${id}（在 ${chunk.fileName}）`);
      }
    }
  }
  let cssTotal = 0;
  for (const name of css) cssTotal += cssBytes.get(name) ?? 0;
  if (js > limit.js) problems.push(`首屏 JS gzip ${js} B，超過上限 ${limit.js} B`);
  if (cssTotal > limit.css) problems.push(`首屏 CSS gzip ${cssTotal} B，超過上限 ${limit.css} B`);
  return { js, css: cssTotal, problems };
}

export function bundleBudget(): Plugin {
  return {
    name: 'nexus-bundle-budget',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const chunks: BuiltChunk[] = [];
      const cssBytes = new Map<string, number>();
      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk') {
          chunks.push({
            fileName: output.fileName,
            isEntry: output.isEntry,
            name: output.name,
            imports: output.imports,
            moduleIds: output.moduleIds,
            css: [...(output.viteMetadata?.importedCss ?? [])],
            gzipBytes: gzipSync(output.code).length,
          });
        } else if (output.fileName.endsWith('.css')) {
          cssBytes.set(output.fileName, gzipSync(output.source).length);
        }
      }
      const { js, css, problems } = initialSizeProblems(chunks, cssBytes);
      this.info(`首屏 gzip：JS ${js} B、CSS ${css} B`);
      if (problems.length > 0) this.error(problems.join('\n'));
    },
  };
}
