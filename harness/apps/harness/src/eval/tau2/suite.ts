import type { Tau2Driver } from './protocol.js';
import { runTau2Trial } from './trial.js';
import type { Tau2Trial, Tau2TrialOptions } from './trial.js';

export interface Tau2SuiteOptions extends Omit<Tau2TrialOptions, 'driver' | 'taskId'> {
  readonly taskIds: readonly string[];
  readonly samples: number;
  readonly startDriver: () => Tau2Driver;
  readonly overflowed: () => boolean;
  readonly onTrial: (sample: number, trial: Tau2Trial) => void;
}

export async function runTau2Suite(
  options: Tau2SuiteOptions,
): Promise<{ readonly stoppedByCap: boolean }> {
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
      const cut = overflowed();
      onTrial(sample, cut ? { ...trial, status: 'excluded', pass: null } : trial);
      if (cut) return { stoppedByCap: true };
    }
  }
  return { stoppedByCap: false };
}
