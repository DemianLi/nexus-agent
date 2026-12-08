import { useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { IssuedToken } from '@/features/account-admin/api';
import { ADMIN_COPY } from '@/features/account-admin/copy';
import { formatTime } from '@/features/account-admin/status';

type CopyState = 'idle' | 'copied' | 'manual';

/** 複製成了，按鈕上的字就換成「已複製」：焦點還在這顆鈕上，報讀器唸得到新的名字，不必另開 live region。 */
const COPY_LABEL: Readonly<Record<CopyState, string>> = {
  idle: ADMIN_COPY.copy,
  copied: ADMIN_COPY.copied,
  manual: ADMIN_COPY.copy,
};

/** 自動複製不成時，焦點移到欄位、字選好，這一句掛在欄位的 `aria-describedby`，移過去就唸。 */
const COPY_HINT: Readonly<Record<CopyState, string>> = {
  idle: '',
  copied: '',
  manual: ADMIN_COPY.copyManually,
};

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * 剛發的重設符記，只顯示這一次。值只在呼叫端的 React state 裡，關掉（按鈕、Esc、點外面）就交回 `onClose` 由呼叫端丟掉；
 * 不寫進 storage 或網址，重新整理也拿不回來。
 *
 * `navigator.clipboard` 只在安全來源有（`https`、`localhost`），內網用 http 開的拿不到：複製不成就選取欄位裡的字，請人自己按複製鍵。
 */
export function TokenDialog({
  account,
  issued,
  onClose,
}: {
  readonly account: string;
  readonly issued: IssuedToken;
  readonly onClose: () => void;
}) {
  const [copy, setCopy] = useState<CopyState>('idle');
  const fieldRef = useRef<HTMLInputElement>(null);
  const fieldId = useId();
  const hintId = useId();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent showCloseButton={false} className="max-w-md sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {ADMIN_COPY.tokenTitle}：{account}
          </DialogTitle>
          <DialogDescription>
            {ADMIN_COPY.tokenHint}（{formatTime(issued.expiresAt)} 失效）
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={fieldId} className="text-ui font-medium">
            {ADMIN_COPY.tokenLabel}
          </label>
          <Input
            id={fieldId}
            ref={fieldRef}
            readOnly
            value={issued.token}
            className="h-11 font-mono lg:h-9"
            aria-describedby={hintId}
            onFocus={(event) => event.target.select()}
          />
          <p id={hintId} className="text-tip text-muted-foreground">
            {COPY_HINT[copy]}
          </p>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="h-11 lg:h-9"
            onClick={() => {
              void writeClipboard(issued.token).then((copied) => {
                setCopy(copied ? 'copied' : 'manual');
                if (!copied) fieldRef.current?.focus();
              });
            }}
          >
            {COPY_LABEL[copy]}
          </Button>
          <Button type="button" className="h-11 lg:h-9" onClick={onClose}>
            {ADMIN_COPY.done}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
