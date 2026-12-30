import { lazy, useState } from 'react';
import type { RefObject } from 'react';

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Deferred, PANEL_LOAD_FAILED_TEXT, PANEL_LOADING_TEXT } from '@/shared/lib/deferred';
import { closeTopLayer, EscapeLayers } from '@/shared/lib/escape-layers';

const UsagePage = lazy(() => import('@/app/usage/page').then((m) => ({ default: m.UsagePage })));

export const USAGE_LABEL = '使用統計';

/**
 * 「使用統計」：蓋滿整個視窗的一頁，用 `Dialog` 做，底下的對話不卸載（草稿、連線都留著），關掉時焦點還給打開它的鈕。
 * 裡面疊著別的（唯讀檢視、更正標籤）時，Escape 先收那一層。
 * **掛在 `App` 那一層、不在對話標頭裡**：唯讀檢視裡的卡片會找右側欄的 context，找到的話就會去動底下那條對話的右側欄。
 */
export function UsageDialog({
  open,
  onOpenChange,
  fetch,
  finalFocus,
  onSignedOut,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly fetch?: typeof globalThis.fetch;
  /** 關掉時焦點給誰。 */
  readonly finalFocus?: RefObject<HTMLElement | null>;
  readonly onSignedOut: () => void;
}) {
  const [layers] = useState<(() => void)[]>(() => []);
  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        if (details.reason === 'escape-key' && closeTopLayer(layers)) details.cancel();
        else onOpenChange(next);
      }}
    >
      <DialogContent
        finalFocus={finalFocus}
        className="inset-0 flex h-svh max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none bg-background p-0 sm:max-w-none"
      >
        <DialogHeader className="h-14 shrink-0 justify-center border-b px-4">
          <DialogTitle>{USAGE_LABEL}</DialogTitle>
        </DialogHeader>
        <Deferred
          fallback={<p className="p-4 text-tip text-muted-foreground">{PANEL_LOADING_TEXT}</p>}
          failed={<p className="p-4 text-tip text-destructive">{PANEL_LOAD_FAILED_TEXT}</p>}
        >
          <EscapeLayers value={layers}>
            <UsagePage {...(fetch === undefined ? {} : { fetch })} onSignedOut={onSignedOut} />
          </EscapeLayers>
        </Deferred>
      </DialogContent>
    </Dialog>
  );
}
