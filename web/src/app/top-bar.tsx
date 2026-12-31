import {
  ChartColumn,
  Ellipsis,
  LogOut,
  Monitor,
  Moon,
  Server,
  Sun,
  UsersRound,
} from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import type { ReactNode, Ref, RefObject } from 'react';

import { ThemeToggle } from '@/app/theme-toggle';
import { USAGE_LABEL } from '@/app/usage/dialog';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ACCOUNT_COPY, LogoutButton, useLogout } from '@/features/account';
import { ADMIN_COPY, AccountAdminDialog } from '@/features/account-admin';
import { MCP_ADMIN_COPY, McpAdminDialog } from '@/features/mcp-admin';
import { THEME_LABEL } from '@/lib/theme';
import { SM_BREAKPOINT, useMinWidth } from '@/shared/lib/use-min-width';
import { useThemePreference } from '@/shared/lib/use-theme-preference';

const ICON_BUTTON = 'size-11 rounded-md lg:size-9';
const THEME_ICON = { system: Monitor, light: Sun, dark: Moon };

export const TOP_BAR_MENU_LABEL = '更多';

type AdminDialog = 'mcp' | 'accounts';

interface TopBarProps {
  /** 看得到使用統計與帳號管理的：兩種管理員。 */
  readonly admin: boolean;
  readonly mcp: boolean;
  readonly fetch?: typeof globalThis.fetch;
  readonly onOpenUsage: () => void;
  /** 使用統計關掉時焦點給它：打開它的那顆鈕，窄的時候是「更多」。 */
  readonly usageButton: RefObject<HTMLButtonElement | null>;
  readonly onSignedOut: () => void;
}

/**
 * 頂列右邊那幾顆跟對話無關的鈕。管理員的鈕多，手機寬度放不下，所以 640 以下收進一顆「更多」；一般使用者只有兩顆，照放。
 *
 * **對話框掛在這裡，不在那一排鈕或「更多」裡**：視窗跨過 640（手機轉方向）時那兩個會互換，掛在裡面就跟著卸載，
 * 只顯示一次的重設符記會不見。
 */
export function TopBarActions({
  admin,
  mcp,
  fetch,
  onOpenUsage,
  usageButton,
  onSignedOut,
}: TopBarProps) {
  const wide = useMinWidth(SM_BREAKPOINT);
  const [dialog, setDialog] = useState<AdminDialog>();
  const mcpButton = useRef<HTMLButtonElement>(null);
  const accountsButton = useRef<HTMLButtonElement>(null);
  const menuButton = useCallback(
    (node: HTMLButtonElement | null) => {
      for (const button of [usageButton, mcpButton, accountsButton]) button.current = node;
    },
    [usageButton],
  );
  const dialogProps = (kind: AdminDialog) => ({
    open: dialog === kind,
    onOpenChange: (open: boolean) => setDialog(open ? kind : undefined),
    ...(fetch === undefined ? {} : { fetch }),
    onSignedOut,
  });
  return (
    <>
      {!wide && (admin || mcp) ? (
        <TopBarMenu
          admin={admin}
          mcp={mcp}
          onOpenUsage={onOpenUsage}
          onOpen={setDialog}
          button={menuButton}
        />
      ) : (
        <>
          {admin && (
            <BarButton label={USAGE_LABEL} button={usageButton} onClick={onOpenUsage}>
              <ChartColumn aria-hidden />
            </BarButton>
          )}
          {mcp && (
            <BarButton
              label={MCP_ADMIN_COPY.open}
              button={mcpButton}
              onClick={() => setDialog('mcp')}
            >
              <Server aria-hidden />
            </BarButton>
          )}
          {admin && (
            <BarButton
              label={ADMIN_COPY.open}
              button={accountsButton}
              onClick={() => setDialog('accounts')}
            >
              <UsersRound aria-hidden />
            </BarButton>
          )}
          <ThemeToggle className={ICON_BUTTON} />
          <LogoutButton className={ICON_BUTTON} />
        </>
      )}
      {mcp && <McpAdminDialog {...dialogProps('mcp')} finalFocus={mcpButton} />}
      {admin && <AccountAdminDialog {...dialogProps('accounts')} finalFocus={accountsButton} />}
    </>
  );
}

/** 打開一個對話框的圖示鈕。 */
function BarButton({
  label,
  button,
  onClick,
  children,
}: {
  readonly label: string;
  readonly button: Ref<HTMLButtonElement>;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Button
      ref={button}
      type="button"
      variant="ghost"
      size="icon-sm"
      className={ICON_BUTTON}
      aria-label={label}
      aria-haspopup="dialog"
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function TopBarMenu({
  admin,
  mcp,
  onOpenUsage,
  onOpen,
  button,
}: Pick<TopBarProps, 'admin' | 'mcp' | 'onOpenUsage'> & {
  readonly onOpen: (dialog: AdminDialog) => void;
  readonly button: Ref<HTMLButtonElement>;
}) {
  const [theme, cycleTheme] = useThemePreference();
  const leave = useLogout();
  const ThemeIcon = THEME_ICON[theme];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            ref={button}
            type="button"
            variant="ghost"
            size="icon-sm"
            className={ICON_BUTTON}
            aria-label={TOP_BAR_MENU_LABEL}
          />
        }
      >
        <Ellipsis aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        {admin && (
          <DropdownMenuItem onClick={onOpenUsage}>
            <ChartColumn aria-hidden />
            {USAGE_LABEL}
          </DropdownMenuItem>
        )}
        {mcp && (
          <DropdownMenuItem onClick={() => onOpen('mcp')}>
            <Server aria-hidden />
            {MCP_ADMIN_COPY.open}
          </DropdownMenuItem>
        )}
        {admin && (
          <DropdownMenuItem onClick={() => onOpen('accounts')}>
            <UsersRound aria-hidden />
            {ADMIN_COPY.open}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem closeOnClick={false} onClick={cycleTheme}>
          <ThemeIcon aria-hidden />
          主題：{THEME_LABEL[theme]}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={leave}>
          <LogOut aria-hidden />
          {ACCOUNT_COPY.logout}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
