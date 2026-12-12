import { lazy } from 'react';
import type { ReactNode } from 'react';

import { Deferred } from '@/shared/lib/deferred';

const Katex = lazy(() => import('./katex'));

export function renderTex(value: string, displayMode: boolean): ReactNode {
  const source = <span className="text-muted-foreground">{value}</span>;
  return (
    <Deferred fallback={source} failed={source}>
      <Katex value={value} displayMode={displayMode} />
    </Deferred>
  );
}
