import {
  changesDiffPath,
  changesSummaryPath,
  fileReferencesPath,
  sessionReferencesPath,
  threadEventsPath,
  threadLogPath,
  trajectoryTurnPath,
  uploadPath,
} from '@nexus/wire';

export type ThreadRoute = NonNullable<ReturnType<typeof parsePath>>;

export type ThreadRouteKind = ThreadRoute['kind'];

/**
 * `/threads/:id/stream`、`/threads/:id/uploads`、`/threads/:id/attachments/:attachmentId`、`/threads/:id/history`、`/threads/:id/subagents/:runId/history`、`/threads/:id/file-references`、`/threads/:id/session-references`、`/threads/:id/events`、`/threads/:id/log`、
 * `/threads/:id/changes/{summary,diff}` 或
 * `/threads/:id/commands/:method`，都不是就 undefined。
 */
export function parsePath(
  pathname: string,
):
  | { readonly kind: 'stream'; readonly threadId: string }
  | { readonly kind: 'history'; readonly threadId: string }
  | { readonly kind: 'subagent-history'; readonly threadId: string; readonly runId: string }
  | { readonly kind: 'trajectory-turn'; readonly threadId: string }
  | { readonly kind: 'events'; readonly threadId: string }
  | { readonly kind: 'log'; readonly threadId: string }
  | { readonly kind: 'file-references'; readonly threadId: string }
  | { readonly kind: 'session-references'; readonly threadId: string }
  | { readonly kind: 'upload'; readonly threadId: string }
  | { readonly kind: 'attachment'; readonly threadId: string; readonly attachmentId: string }
  | { readonly kind: 'changes-summary'; readonly threadId: string }
  | { readonly kind: 'changes-diff'; readonly threadId: string }
  | { readonly kind: 'command'; readonly threadId: string; readonly method: string }
  | undefined {
  const segments = pathname.split('/').filter((segment) => segment !== '');
  if (segments[0] !== 'threads' || segments[1] === undefined) {
    return undefined;
  }
  const threadId = decodeURIComponent(segments[1]);
  if (segments.length === 3 && segments[2] === 'stream') {
    return { kind: 'stream', threadId };
  }
  if (segments.length === 3 && segments[2] === 'history') {
    return { kind: 'history', threadId };
  }
  if (
    segments.length === 5 &&
    segments[2] === 'subagents' &&
    segments[3] !== undefined &&
    segments[4] === 'history'
  ) {
    return { kind: 'subagent-history', threadId, runId: decodeURIComponent(segments[3]) };
  }
  if (segments.length === 4 && pathname === trajectoryTurnPath(threadId)) {
    return { kind: 'trajectory-turn', threadId };
  }
  if (segments.length === 3 && pathname === threadEventsPath(threadId)) {
    return { kind: 'events', threadId };
  }
  if (segments.length === 3 && pathname === threadLogPath(threadId)) {
    return { kind: 'log', threadId };
  }
  if (segments.length === 3 && pathname === fileReferencesPath(threadId)) {
    return { kind: 'file-references', threadId };
  }
  if (segments.length === 3 && pathname === sessionReferencesPath(threadId)) {
    return { kind: 'session-references', threadId };
  }
  if (segments.length === 3 && pathname === uploadPath(threadId)) {
    return { kind: 'upload', threadId };
  }
  if (segments.length === 4 && segments[2] === 'attachments' && segments[3] !== undefined) {
    return { kind: 'attachment', threadId, attachmentId: decodeURIComponent(segments[3]) };
  }
  if (segments.length === 4 && segments[2] === 'changes') {
    if (pathname === changesSummaryPath(threadId)) return { kind: 'changes-summary', threadId };
    if (pathname === changesDiffPath(threadId)) return { kind: 'changes-diff', threadId };
  }
  if (segments.length === 4 && segments[2] === 'commands' && segments[3] !== undefined) {
    return { kind: 'command', threadId, method: segments[3] };
  }
  return undefined;
}
