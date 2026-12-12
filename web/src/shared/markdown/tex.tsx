/**
 * TeX 的入口：KaTeX 連同它的樣式與字型表延後到第一則有公式的回覆才抓（[#3935](https://github.com/DemianLi/nexus-agent/issues/3935)）。
 * 抓到之前與抓不到時畫 TeX 原文。
 */

import { lazy } from 'react';
import type { ReactNode } from 'react';

import { Deferred } from '@/shared/blocks/deferred';

const Katex = lazy(() => import('./katex'));

export function renderTex(value: string, displayMode: boolean): ReactNode {
  const source = <span className="text-muted-foreground">{value}</span>;
  return (
    <Deferred fallback={source} failed={source}>
      <Katex value={value} displayMode={displayMode} />
    </Deferred>
  );
}
