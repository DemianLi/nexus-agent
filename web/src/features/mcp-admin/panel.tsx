import type { McpConnection, McpServerActionName, McpServerState } from '@nexus/wire';
import { useCallback, useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { Fetch } from '@/features/mcp-admin/api';
import {
  ACTION_LABEL,
  MCP_ADMIN_COPY,
  failureText,
  staleText,
  statusText,
} from '@/features/mcp-admin/copy';
import { useMcpServers } from '@/features/mcp-admin/use-mcp-servers';
import { cn } from '@/lib/utils';

function actionsOf(server: McpServerState): readonly McpServerActionName[] {
  if (server.connections.length === 0) return [];
  return server.connections.every((connection) => connection.status === 'disabled')
    ? ['enable']
    : ['reconnect', 'disable'];
}

/**
 * 換掉畫面時焦點所在的鈕不見了：移到同一列的第一顆鈕，那一列沒有鈕了就移到 `root`，不掉回 body。
 *
 * @returns 換上新的畫面之前叫，記下焦點在哪一顆。
 */
function useFocusKept(root: RefObject<HTMLElement | null>): () => void {
  const held = useRef<{ readonly button: Element; readonly row: Element | null }>(undefined);
  useLayoutEffect(() => {
    const before = held.current;
    if (before === undefined || before.button.isConnected) return;
    held.current = undefined;
    const target = before.row?.isConnected ? before.row.querySelector('button') : null;
    (target ?? root.current)?.focus();
  });
  return useCallback(() => {
    const button = document.activeElement;
    held.current =
      button instanceof HTMLButtonElement && root.current?.contains(button)
        ? { button, row: button.closest('li') }
        : undefined;
  }, [root]);
}

export function McpAdminPanel({
  fetch,
  onSignedOut,
}: {
  readonly fetch?: Fetch;
  readonly onSignedOut: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const onChange = useFocusKept(root);
  const { view, error, busy, act, reload } = useMcpServers({ fetch, onSignedOut, onChange });

  return (
    <div ref={root} tabIndex={-1} className="flex min-h-0 flex-col gap-4 outline-none">
      <p role="alert" className="text-tip text-destructive empty:hidden">
        {error}
      </p>
      {view.kind === 'loading' && (
        <p className="text-tip text-muted-foreground">{MCP_ADMIN_COPY.loading}</p>
      )}
      {view.kind === 'failed' && (
        <div className="flex flex-col items-start gap-2">
          <p className="text-tip text-destructive">{view.text}</p>
          <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={reload}>
            {MCP_ADMIN_COPY.retry}
          </Button>
        </div>
      )}
      {view.kind === 'ready' && (
        <>
          {view.stale && <p className="text-tip text-destructive">{staleText(view.readAt)}</p>}
          <ul
            role="list"
            aria-label={MCP_ADMIN_COPY.list}
            className="flex min-h-0 flex-col divide-y overflow-y-auto"
          >
            {view.list.servers.map((server) => (
              <ServerRow
                key={server.name}
                server={server}
                busy={busy}
                onAct={(action) => act(server.name, action)}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function ServerRow({
  server,
  busy,
  onAct,
}: {
  readonly server: McpServerState;
  readonly busy: boolean;
  readonly onAct: (action: McpServerActionName) => void;
}) {
  const actions = actionsOf(server);
  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="truncate text-ui font-medium" title={server.name}>
          {server.name}
        </p>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-tip text-muted-foreground">
          {server.connections.length === 0 ? (
            <Badge variant="outline">{MCP_ADMIN_COPY.notConnected}</Badge>
          ) : (
            server.connections.map((connection, index) => (
              // 同名的幾份標籤一樣；宿主照建立順序回，用位置當 key。
              <ConnectionStatus
                key={index}
                connection={connection}
                titled={server.connections.length > 1}
              />
            ))
          )}
        </div>
      </div>
      {actions.length > 0 && (
        <div className="flex shrink-0 gap-2">
          {actions.map((action) => (
            <Button
              key={action}
              type="button"
              variant="outline"
              className="h-11 lg:h-9"
              aria-label={`${ACTION_LABEL[action]} ${server.name}`}
              disabled={busy}
              focusableWhenDisabled
              onClick={() => onAct(action)}
            >
              {ACTION_LABEL[action]}
            </Button>
          ))}
        </div>
      )}
    </li>
  );
}

function ConnectionStatus({
  connection,
  titled,
}: {
  readonly connection: McpConnection;
  readonly titled: boolean;
}) {
  const failure = failureText(connection);
  return (
    <div
      className={cn('flex min-w-0 flex-col items-start gap-1', failure !== undefined && 'w-full')}
    >
      <Badge
        variant={connection.status === 'connected' ? 'outline' : 'secondary'}
        {...(titled && { title: connection.label })}
      >
        {statusText(connection)}
      </Badge>
      {failure !== undefined && <p>{failure}</p>}
    </div>
  );
}
