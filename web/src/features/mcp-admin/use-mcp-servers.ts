import type { McpServerActionName, McpServerList } from '@nexus/wire';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  controlMcpServer,
  listMcpServers,
  type Fetch,
  type McpAdminFailure,
  type Result,
} from '@/features/mcp-admin/api';
import { FAILURE_TEXT, MCP_ADMIN_COPY, statusText } from '@/features/mcp-admin/copy';

/** 上一次回來之後隔多久再讀。出廠的定時重試是 30 秒一次，這樣看得到每一次的結果。 */
export const REFRESH_MS = 5_000;

/** 一次讀取或動作最多等多久。前台叫宿主沒有期限，不能靠它回來。 */
export const REQUEST_LIMIT_MS = 10_000;

/** 鈕換掉或移動之後多久才收下一次按：比系統的連按間隔（多半 500 毫秒）短的，按的是換掉之前看到的那一顆。 */
export const SETTLE_MS = 500;

export type McpServersView =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly text: string }
  | {
      readonly kind: 'ready';
      readonly list: McpServerList;
      /** 這份清單什麼時候讀到的。 */
      readonly readAt: number;
      /** 之後的更新失敗了，清單是舊的。 */
      readonly stale: boolean;
    };

export interface McpServers {
  readonly view: McpServersView;
  /** 上一個動作沒做成的原因，留到下一個動作；自動更新不會洗掉。 */
  readonly error: string;
  /** 正在做動作，或畫面剛動過（{@link SETTLE_MS}）：會送出去的鈕都要按不動。 */
  readonly busy: boolean;
  readonly act: (server: string, action: McpServerActionName) => void;
  /** 馬上再讀一次。 */
  readonly reload: () => void;
}

interface Engine {
  readonly act: McpServers['act'];
  readonly reload: () => void;
}

function messageOf(failure: McpAdminFailure, message: string | undefined): string {
  return (failure === 'refused' || failure === 'unavailable') && message !== undefined
    ? message
    : FAILURE_TEXT[failure];
}

/** 會讓鈕換掉或移動的東西；失敗的時間換了不算，字一樣寬。 */
function layoutOf(view: McpServersView): string {
  if (view.kind !== 'ready') return JSON.stringify(view);
  return JSON.stringify([
    view.stale,
    view.list.servers.map(({ name, connections }) => [
      name,
      connections.map((connection) => [
        statusText(connection),
        connection.failure?.code,
        connection.failure?.httpStatus,
      ]),
    ]),
  ]);
}

/** 等 `run`，最多 {@link REQUEST_LIMIT_MS}；到期或 `controller` 被取消就不等了，不靠 `run` 自己理會取消。 */
function limited<T>(
  controller: AbortController,
  run: (signal: AbortSignal) => Promise<Result<T>>,
): Promise<Result<T>> {
  return new Promise((resolve) => {
    const giveUp = (): void => resolve({ kind: 'failed', failure: 'timeout' });
    controller.signal.addEventListener('abort', giveUp);
    const timer = setTimeout(() => controller.abort(), REQUEST_LIMIT_MS);
    void run(controller.signal).then((result) => {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', giveUp);
      resolve(result);
    });
  });
}

/**
 * 每台的連線狀態：掛著的時候每 {@link REFRESH_MS} 讀一次，分頁在背景時停，切回來馬上讀。
 *
 * 讀取同時最多一個。動作送出時丟掉還沒回來的讀取；到動作之後的重讀完為止，不自動更新，也不收第二個動作。
 *
 * @param onChange - 換上新的畫面之前叫，這時舊的鈕還在。
 */
export function useMcpServers({
  fetch,
  onSignedOut,
  onChange,
}: {
  readonly fetch?: Fetch | undefined;
  readonly onSignedOut: () => void;
  readonly onChange: () => void;
}): McpServers {
  const [view, setView] = useState<McpServersView>({ kind: 'loading' });
  const [error, setError] = useState('');
  const [acting, setActing] = useState(false);
  const [settling, setSettling] = useState(false);
  const latest = useRef({ onSignedOut, onChange });
  useEffect(() => {
    latest.current = { onSignedOut, onChange };
  });
  const engine = useRef<Engine>(undefined);

  useEffect(() => {
    let shown: McpServersView = { kind: 'loading' };
    let reading: AbortController | undefined;
    let nextRead: ReturnType<typeof setTimeout> | undefined;
    let settled: ReturnType<typeof setTimeout> | undefined;
    let inAction = false;
    let ended = false;

    const settle = (): void => {
      clearTimeout(settled);
      setSettling(true);
      settled = setTimeout(() => setSettling(false), SETTLE_MS);
    };
    const show = (next: McpServersView): void => {
      if (shown.kind !== 'loading' && layoutOf(shown) !== layoutOf(next)) settle();
      shown = next;
      latest.current.onChange();
      setView(next);
    };
    const stop = (): void => {
      clearTimeout(nextRead);
      const stopped = reading;
      reading = undefined;
      stopped?.abort();
    };
    const end = (): void => {
      ended = true;
      stop();
    };

    /** 回 `undefined`：讀到了、不必讀，或被後來的事取代。 */
    const read = async (): Promise<McpAdminFailure | undefined> => {
      stop();
      if (ended || document.hidden) return undefined;
      const mine = new AbortController();
      reading = mine;
      const result = await limited(mine, (signal) => listMcpServers(fetch, signal));
      if (reading !== mine) return undefined;
      reading = undefined;
      if (result.kind === 'failed' && result.failure === 'signed-out') {
        end();
        latest.current.onSignedOut();
        return result.failure;
      }
      nextRead = setTimeout(() => void read(), REFRESH_MS);
      if (result.kind === 'ok') {
        show({ kind: 'ready', list: result.value, readAt: Date.now(), stale: false });
        return undefined;
      }
      show(
        shown.kind === 'ready'
          ? { ...shown, stale: true }
          : { kind: 'failed', text: messageOf(result.failure, result.message) },
      );
      return result.failure;
    };

    const release = (): void => {
      inAction = false;
      setActing(false);
      settle();
    };
    const act = async (server: string, action: McpServerActionName): Promise<void> => {
      if (inAction || ended) return;
      inAction = true;
      setActing(true);
      setError('');
      stop();
      const result = await limited(new AbortController(), (signal) =>
        controlMcpServer(server, action, fetch, signal),
      );
      if (ended) return;
      if (result.kind === 'failed') {
        if (result.failure === 'signed-out') {
          end();
          return latest.current.onSignedOut();
        }
        if (result.failure === 'timeout') {
          setError(MCP_ADMIN_COPY.uncertain);
          release();
          return void read();
        }
        setError(messageOf(result.failure, result.message));
      }
      const failure = await read();
      if (ended) return;
      if (failure === 'timeout' && result.kind === 'ok') setError(MCP_ADMIN_COPY.uncertain);
      release();
    };

    const onVisibility = (): void => {
      if (document.hidden) stop();
      else if (!inAction) void read();
    };
    document.addEventListener('visibilitychange', onVisibility);
    engine.current = {
      act: (server, action) => void act(server, action),
      reload: () => {
        if (!inAction) void read();
      },
    };
    void read();
    return () => {
      end();
      clearTimeout(settled);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fetch]);

  const act = useCallback<McpServers['act']>(
    (server, action) => engine.current?.act(server, action),
    [],
  );
  const reload = useCallback(() => engine.current?.reload(), []);
  return { view, error, busy: acting || settling, act, reload };
}
