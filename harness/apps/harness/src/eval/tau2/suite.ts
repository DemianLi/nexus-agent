/**
 * 一輪：每一次（sample）依序跑完指定的題目，一題一個 τ² 子行程，逐題寫結果。
 * 請求上限用完就停：之後的題目每一個請求都會被擋，跑了也只是資料損失。
 */
import type { Tau2Driver } from './protocol.js';
import { runTau2Trial } from './trial.js';
import type { Tau2Trial, Tau2TrialOptions } from './trial.js';

export interface Tau2SuiteOptions extends Omit<Tau2TrialOptions, 'driver' | 'taskId'> {
  readonly taskIds: readonly string[];
  readonly samples: number;
  readonly startDriver: () => Tau2Driver;
  /** 請求上限用完了沒。 */
  readonly overflowed: () => boolean;
  readonly onTrial: (sample: number, trial: Tau2Trial) => void;
}

/** @returns 有沒有被請求上限停下。 */
export async function runTau2Suite(options: Tau2SuiteOptions): Promise<boolean> {
  const { taskIds, samples, startDriver, overflowed, onTrial, ...trialOptions } = options;
  for (let sample = 1; sample <= samples; sample += 1) {
    for (const taskId of taskIds) {
      const driver = startDriver();
      let trial: Tau2Trial;
      try {
        trial = await runTau2Trial({ ...trialOptions, driver, taskId });
      } finally {
        await driver.close();
      }
      // 被上限擋到的那一題不算它的成敗。
      const cut = overflowed();
      onTrial(sample, cut ? { ...trial, status: 'excluded', pass: null } : trial);
      if (cut) return true;
    }
  }
  return false;
}
