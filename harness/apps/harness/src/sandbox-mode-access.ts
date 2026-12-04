/**
 * 取不到就拋：fence、git 與背景委派都不退回任何一格，猜錯的方向是越權。
 *
 * @module
 */

import { SANDBOX_MODE_SERVICE } from '@nexus/fs';
import type { SandboxModeHandle, SandboxModeService, SandboxPolicyService } from '@nexus/fs';
import type { SandboxGrantLedger, SandboxMode, SandboxModeSource } from '@nexus/core';

export class SandboxModeUnavailableError extends Error {
  override readonly name = 'SandboxModeUnavailableError';

  constructor() {
    super(`取不到這條 thread 的沙箱模式（${SANDBOX_MODE_SERVICE} 服務沒有它），拒絕執行`);
  }
}

export interface SandboxModeLookup {
  get(name: typeof SANDBOX_MODE_SERVICE): SandboxModeService | undefined;
}

export interface SandboxModeAccess {
  /** 交給 `sandboxPolicy` 宿主服務的鍵。 */
  readonly thread: SandboxPolicyService['thread'];
  /** 組裝回來之後接上服務查詢；接上之前一律取不到。 */
  bind(services: SandboxModeLookup): void;
  find(): SandboxModeHandle | undefined;
  /** @throws {@link SandboxModeUnavailableError} 取不到。 */
  require(): SandboxModeHandle;
  readonly source: SandboxModeSource;
  readonly grants: SandboxGrantLedger;
  readonly delegation: Pick<SandboxModeHandle, 'delegate' | 'delegateFromLog'>;
}

/**
 * @param uncontained - 沒有圍堵的組裝沒有可切的格子：給了它，`source` 一律回這一格。有圍堵時省略。
 */
export function createSandboxModeAccess(uncontained?: SandboxMode): SandboxModeAccess {
  const thread = {};
  let lookup: SandboxModeLookup | undefined;
  const find = (): SandboxModeHandle | undefined =>
    lookup?.get(SANDBOX_MODE_SERVICE)?.forThread(thread);
  const require = (): SandboxModeHandle => {
    const handle = find();
    if (handle === undefined) throw new SandboxModeUnavailableError();
    return handle;
  };
  return {
    thread,
    bind: (services) => {
      lookup = services;
    },
    find,
    require,
    source: () => uncontained ?? require().current,
    grants: {
      get escalationHint() {
        return require().escalationHint;
      },
      peekGrant: () => require().peekGrant(),
      takeGrant: (grant) => require().takeGrant(grant),
      recordDenial: (denial) => {
        require().recordDenial(denial);
      },
    },
    delegation: {
      delegate: (run) => require().delegate(run),
      delegateFromLog: (log, run) => require().delegateFromLog(log, run),
    },
  };
}
