/**
 * TS 呼叫位置（設計 `docs/design/plugin-contract-and-kernel.md` 第 6 節 A7）：插件與 effect 在哪裡登記，
 * 寫成 `<套件名>/<套件內相對路徑>:<行>` 送給組合行程，放進葉子回報與整棵樹逾時的診斷。主機上的絕對路徑不出這個行程。
 *
 * 位置取自 V8 的 stack：跑的是 `lib/` 的 JS（沒開 source map）時，路徑與行號是 bundle 的。
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FRAME = /(?:\(|^at )((?:file:\/\/)?\/[^()]*?):(\d+):\d+\)?$/;

const packages = new Map<string, { readonly root: string; readonly name: string } | null>();

const internal = new Set<string>();

function packageOf(dir: string): { readonly root: string; readonly name: string } | null {
  const known = packages.get(dir);
  if (known !== undefined) return known;
  let found: { readonly root: string; readonly name: string } | null = null;
  const manifest = join(dir, 'package.json');
  if (existsSync(manifest)) {
    let name = basename(dir);
    try {
      const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
      const declared = (parsed as { name?: unknown } | null)?.name;
      if (typeof declared === 'string' && declared !== '') name = declared;
    } catch {
      // 讀不到或不是 JSON：用資料夾名。
    }
    found = { root: dir, name };
  } else if (dirname(dir) !== dir) {
    found = packageOf(dirname(dir));
  }
  packages.set(dir, found);
  return found;
}

function fileOf(frame: string): { readonly file: string; readonly line: string } | undefined {
  const match = FRAME.exec(frame.trim());
  if (match === null) return undefined;
  const [, location, line] = match as unknown as [string, string, string];
  const file = location.startsWith('file://') ? fileURLToPath(location) : location;
  return { file, line };
}

/** 一格 stack 轉成套件內相對路徑加行號；不是檔案裡的位置（`node:` 內建、`<anonymous>`）回 `undefined`。 */
export function relativeSite(frame: string | undefined): string | undefined {
  if (frame === undefined) return undefined;
  const at = fileOf(frame);
  if (at === undefined) return undefined;
  const owner = packageOf(dirname(at.file));
  if (owner === null) return `${basename(at.file)}:${at.line}`;
  return `${owner.name}/${relative(owner.root, at.file).split(sep).join('/')}:${at.line}`;
}

/** 葉子 SDK 自己的檔（傳 `import.meta.url`）：{@link callerSite} 跳過它們，找到的是插件的那一格。 */
export function markLeafInternal(url: string): void {
  internal.add(fileURLToPath(url));
}

markLeafInternal(import.meta.url);

/** 這次呼叫是從哪裡來的：`stack` 裡第一格不屬於葉子 SDK 的檔案位置，轉成套件內相對路徑；找不到回 `undefined`。 */
export function callerSite(stack: string | undefined): string | undefined {
  for (const frame of (stack ?? '').split('\n').slice(1)) {
    const at = fileOf(frame);
    if (at === undefined || internal.has(at.file)) continue;
    return relativeSite(frame);
  }
  return undefined;
}
