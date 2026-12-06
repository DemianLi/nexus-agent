import { LogOut } from 'lucide-react';
import { useRef } from 'react';

import { Button } from '@/components/ui/button';
import { logout, type Fetch } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { LOGIN_URL, replaceLocation, type Navigate } from '@/features/account/navigation';

/**
 * header 上的登出鈕（ThemeToggle 旁，圖示鈕）。按下去送 `auth/logout`，**成功或失敗都離開這一頁**：登出沒成也不能把對話留在螢幕上，
 * 登入頁那一側自己會分辨 cookie 還在不在。用 `replace` 換頁，按上一頁回不到對話（被 bfcache 還原的那一種由 `useBfcacheReload` 接）。
 */
export function LogoutButton({
  className,
  fetch,
  navigate = replaceLocation,
}: {
  readonly className?: string;
  readonly fetch?: Fetch;
  readonly navigate?: Navigate;
}) {
  const leaving = useRef(false);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className={className}
      aria-label={ACCOUNT_COPY.logout}
      onClick={() => {
        if (leaving.current) return;
        leaving.current = true;
        void logout(fetch).finally(() => navigate(LOGIN_URL));
      }}
    >
      <LogOut aria-hidden />
    </Button>
  );
}
