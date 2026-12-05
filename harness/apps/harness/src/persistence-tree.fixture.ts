import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const PAYLOAD = 'harness/packages/fixture-payload/src/types.ts';
export const SESSION_LOG = 'harness/packages/nexus-core/src/session-log.ts';
export const SESSION_STORE = 'harness/packages/nexus-core/src/session-store.ts';

const headerSource = (extra: string) =>
  `export interface StoredSessionHeader { readonly version: 50; readonly id: string; readonly createdAt: number${extra} }\n`;
export const HEADER_50 = headerSource('');

export function put(root: string, file: string, source: string): void {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
}

/** 回傳夾具樹的根；刪除由呼叫端做。 */
export function typeGraphTree(
  prefix: string,
  payload: string,
  options: { cwd?: boolean; ignorable?: boolean; docs?: boolean; eventMap?: string } = {},
): string {
  // realpath：macOS 的暫存目錄經過 /var → /private/var 的連結，編譯器解出來的檔名是真路徑。
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  put(
    root,
    'tsconfig.base.json',
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        lib: ['ES2023'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        skipLibCheck: true,
        types: [],
        paths: {
          '@nexus/core': ['./harness/packages/nexus-core/src/index.ts'],
          '@fixture/payload': [`./${PAYLOAD}`],
        },
      },
    }),
  );
  mkdirSync(join(root, 'harness/apps/harness/src'), { recursive: true });
  put(
    root,
    'harness/apps/harness/src/jsonl-session-store.ts',
    "import type { StoredSessionHeader } from '@nexus/core';\nexport interface JsonlHeaderLine extends StoredSessionHeader { readonly type: 'session' }\n",
  );
  put(root, PAYLOAD, payload);
  put(
    root,
    'harness/packages/nexus-core/src/index.ts',
    [
      "export type { SessionEvent, SessionEventMap } from './session-log.js';",
      "export type { StoredSessionHeader } from './session-store.js';",
      '',
    ].join('\n'),
  );
  put(root, SESSION_STORE, headerSource(options.cwd ? '; readonly cwd?: string' : ''));
  put(
    root,
    SESSION_LOG,
    `
import type { Payload } from '@fixture/payload';
export interface SessionEventMap {
${options.eventMap ?? "  'test/record': Payload;\n"}}
export type SessionEventType = keyof SessionEventMap;
export type SessionEvent<T extends SessionEventType = SessionEventType> = T extends SessionEventType
  ? { readonly type: T; readonly seq: number; readonly time: number; readonly data: SessionEventMap[T]${options.ignorable ? '; readonly ignorable?: true' : ''} }
  : never;
`,
  );
  if (options.docs) mkdirSync(join(root, 'docs'), { recursive: true });
  return root;
}
