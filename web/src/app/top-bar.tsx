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
import { useState } from 'react';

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
import { ADMIN_COPY, AccountAdminDialog, AccountAdminEntry } from '@/features/account-admin';
import { MCP_ADMIN_COPY, McpAdminDialog, McpAdminEntry } from '@/features/mcp-admin';
import { THEME_LABEL } from '@/lib/theme';
import { SM_BREAKPOINT, useMinWidth } from '@/shared/lib/use-min-width';
import { useThemePreference } from '@/shared/lib/use-theme-preference';

const ICON_BUTTON = 'size-11 rounded-md lg:size-9';
const THEME_ICON = { system: Monitor, light: Sun, dark: Moon };

export const TOP_BAR_MENU_LABEL = '更多';

interface TopBarProps {
  /** 看得到使用統計與帳號管理的：兩種管理員。 */
  readonly admin: boolean;
  readonly mcp: boolean;
  readonly fetch?: typeof globalThis.fetch;
  readonly onOpenUsage: () => void;
  readonly onSignedOut: () => void;
}

/**
 * 頂列右邊那幾顆跟對話無關的鈕。管理員的鈕多，手機寬度放不下，所以 640 以下收進一顆「更多」；一般使用者只有兩顆，照放。
 */
export function TopBarActions(props: TopBarProps) {
  const wide = useMinWidth(SM_BREAKPOINT);
  const { admin, mcp, onOpenUsage, onSignedOut } = props;
  if (!wide && (admin || mcp)) return <TopBarMenu {...props} />;
  const fetch = props.fetch === undefined ? {} : { fetch: props.fetch };
  return (
    <>
      {admin && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className={ICON_BUTTON}
          aria-label={USAGE_LABEL}
          onClick={onOpenUsage}
        >
          <ChartColumn aria-hidden />
        </Button>
      )}
      {mcp && <McpAdminEntry className={ICON_BUTTON} {...fetch} onSignedOut={onSignedOut} />}
      {admin && <AccountAdminEntry className={ICON_BUTTON} {...fetch} onSignedOut={onSignedOut} />}
      <ThemeToggle className={ICON_BUTTON} />
      <LogoutButton className={ICON_BUTTON} />
    </>
  );
}

function TopBarMenu({ admin, mcp, fetch, onOpenUsage, onSignedOut }: TopBarProps) {
  const [dialog, setDialog] = useState<'mcp' | 'accounts'>();
  const [theme, cycleTheme] = useThemePreference();
  const leave = useLogout();
  const ThemeIcon = THEME_ICON[theme];
  const dialogProps = (kind: 'mcp' | 'accounts') => ({
    open: dialog === kind,
    onOpenChange: (open: boolean) => setDialog(open ? kind : undefined),
    ...(fetch === undefined ? {} : { fetch }),
    onSignedOut,
  });
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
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
            <DropdownMenuItem onClick={() => setDialog('mcp')}>
              <Server aria-hidden />
              {MCP_ADMIN_COPY.open}
            </DropdownMenuItem>
          )}
          {admin && (
            <DropdownMenuItem onClick={() => setDialog('accounts')}>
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
      {mcp && <McpAdminDialog {...dialogProps('mcp')} />}
      {admin && <AccountAdminDialog {...dialogProps('accounts')} />}
    </>
  );
}
