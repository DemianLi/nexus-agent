import { useRef } from 'react';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { Fetch } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { SignIn } from '@/features/account/sign-in';

const TITLE = { login: ACCOUNT_COPY.reloginTitle, password: ACCOUNT_COPY.passwordTitle } as const;
const HINT = { login: ACCOUNT_COPY.reloginHint, password: ACCOUNT_COPY.passwordHint } as const;

/**
 * 對話中途登入失效時蓋在畫面上的重新登入框（SG 的 `Dialog`，modal、焦點困在框裡）。底下的畫面不卸載，草稿、附件與側欄都留著。
 *
 * **關不掉**：沒有關閉鈕，Esc 與點外面都不做事（受控 `open`，`onOpenChange` 不理）。關了也沒有會話可用，停用或鎖住的帳號
 * 就一直停在失敗那一句。走完登入（要換密碼的連改密碼）才叫 `onSignedIn`，由呼叫端收起。
 *
 * 受控打開不經 Trigger，焦點自己還（§8）：打開那一刻聚焦的元素（多半是輸入框）記下來，收起時還給它。
 */
export function ReloginDialog({
  open,
  onSignedIn,
  fallbackFocus,
  fetch,
}: {
  readonly open: boolean;
  readonly onSignedIn: () => void;
  /** 打開那一刻聚焦的元素收起時已經不在、或停用了（按送出鈕觸發的話，鈕在送出中是停用的）：焦點改給這個元素，通常是輸入框。 */
  readonly fallbackFocus?: () => HTMLElement | null;
  readonly fetch?: Fetch;
}) {
  const returnFocus = useRef<Element | null>(null);
  const wasOpen = useRef(false);
  // 打開的那一次畫面時記下：Base UI 在子元件的 effect 裡就把焦點搬進框裡，等到這一層的 effect 已經晚了。
  if (open && !wasOpen.current) returnFocus.current = document.activeElement;
  wasOpen.current = open;

  return (
    <Dialog open={open} onOpenChange={() => undefined} disablePointerDismissal>
      <DialogContent
        showCloseButton={false}
        finalFocus={() => {
          const target = returnFocus.current;
          if (target instanceof HTMLElement && target.isConnected) {
            target.focus();
            if (document.activeElement === target) return false;
          }
          const fallback = fallbackFocus?.();
          if (fallback !== null && fallback !== undefined) {
            fallback.focus();
            return false;
          }
          return true;
        }}
      >
        <SignIn
          {...(fetch === undefined ? {} : { fetch })}
          onDone={onSignedIn}
          title={(step) => (
            <DialogHeader>
              <DialogTitle>{TITLE[step]}</DialogTitle>
              <DialogDescription>{HINT[step]}</DialogDescription>
            </DialogHeader>
          )}
        />
      </DialogContent>
    </Dialog>
  );
}
