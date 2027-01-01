import { buildLib } from '../../harness/scripts/build-lib';

/** e2e 的 serve 起的是編好的 `lib/`（見 `serve.ts`），整輪開始時編一次，測到的才是目前的原始碼。編失敗就拋，整輪失敗。 */
export default function setup(): void {
  buildLib();
}
