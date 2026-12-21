import type { McpServerActionName, McpServerList, McpServerState } from '@nexus/wire';
import { useCallback, useEffect, useRef, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  controlMcpServer,
  listMcpServers,
  type Fetch,
  type McpAdminFailure,
} from '@/features/mcp-admin/api';
import { ACTION_LABEL, FAILURE_TEXT, MCP_ADMIN_COPY, statusText } from '@/features/mcp-admin/copy';

type Loaded =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly list: McpServerList }
  | { readonly kind: 'failed'; readonly text: string };

/** 宿主的原因（`refused`、`unavailable` 帶的 `message`）比通用的那句具體，有就用它。 */
function failureText(failure: McpAdminFailure, message: string | undefined): string {
  return (failure === 'refused' || failure === 'unavailable') && message !== undefined
    ? message
    : FAILURE_TEXT[failure];
}

/** 這台能做的動作：池裡還沒有它就沒有；全部停用了只能啟用；其他是重連與停用。 */
function actionsOf(server: McpServerState): readonly McpServerActionName[] {
  if (server.connections.length === 0) return [];
  return server.connections.every((connection) => connection.status === 'disabled')
    ? ['enable']
    : ['reconnect', 'disable'];
}

export function McpAdminPanel({
  fetch,
  onSignedOut,
}: {
  readonly fetch?: Fetch;
  readonly onSignedOut: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' });
  const [error, setError] = useState('');
  const busy = useRef(false);

  const reload = useCallback(async () => {
    const result = await listMcpServers(fetch);
    if (result.kind === 'ok') return setLoaded({ kind: 'ready', list: result.value });
    if (result.failure === 'signed-out') return onSignedOut();
    setLoaded({ kind: 'failed', text: failureText(result.failure, result.message) });
  }, [fetch, onSignedOut]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const act = (server: string, action: McpServerActionName): void => {
    if (busy.current) return;
    busy.current = true;
    setError('');
    void controlMcpServer(server, action, fetch).then(async (result) => {
      busy.current = false;
      if (result.kind === 'failed') {
        if (result.failure === 'signed-out') return onSignedOut();
        setError(failureText(result.failure, result.message));
      }
      await reload();
    });
  };

  return (
    <div className="flex min-h-0 flex-col gap-4">
      <p role="alert" className="text-tip text-destructive empty:hidden">
        {error}
      </p>
      {loaded.kind === 'loading' && (
        <p className="text-tip text-muted-foreground">{MCP_ADMIN_COPY.loading}</p>
      )}
      {loaded.kind === 'failed' && (
        <div className="flex flex-col items-start gap-2">
          <p className="text-tip text-destructive">{loaded.text}</p>
          <Button
            type="button"
            variant="outline"
            className="h-11 lg:h-9"
            onClick={() => void reload()}
          >
            {MCP_ADMIN_COPY.retry}
          </Button>
        </div>
      )}
      {loaded.kind === 'ready' && (
        <ul
          role="list"
          aria-label={MCP_ADMIN_COPY.list}
          className="flex min-h-0 flex-col divide-y overflow-y-auto"
        >
          {loaded.list.servers.map((server) => (
            <ServerRow
              key={server.name}
              server={server}
              onAct={(action) => act(server.name, action)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function ServerRow({
  server,
  onAct,
}: {
  readonly server: McpServerState;
  readonly onAct: (action: McpServerActionName) => void;
}) {
  const actions = actionsOf(server);
  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="truncate text-ui font-medium" title={server.name}>
          {server.name}
        </p>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-tip text-muted-foreground">
          {server.connections.length === 0 ? (
            <Badge variant="outline">{MCP_ADMIN_COPY.notConnected}</Badge>
          ) : (
            server.connections.map((connection) => (
              <Badge
                key={connection.label}
                variant={connection.status === 'connected' ? 'outline' : 'secondary'}
                {...(server.connections.length > 1 && { title: connection.label })}
              >
                {statusText(connection)}
              </Badge>
            ))
          )}
        </p>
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
