/**
 * `eval:tau2` 裡跟選領域有關、不需要 τ² 就能跑的部分。
 */
import { flagValue } from '../cli-args.js';
import { assertSplitsMatch, domainByName, selectTasks } from './domains.js';
import type { Tau2Domain } from './domains.js';
import { TOKEN_PROBE_REQUESTS } from './measure.js';
import { writeToolNames } from './metrics.js';
import type { DomainDescription } from './protocol.js';

export const domainOf = (argv: readonly string[]): Tau2Domain =>
  domainByName(flagValue(argv, '--domain') ?? 'airline');

/** @throws {Error} τ² 給的題號不對，或要量過程違規的領域沒有 write 工具。 */
export function checkDomain(spec: Tau2Domain, description: DomainDescription): void {
  assertSplitsMatch(spec, description.splits);
  if (spec.processViolations) writeToolNames(description.tools);
}

export function integer(
  argv: readonly string[],
  flag: string,
  fallback: number,
  min: number,
): number {
  const raw = flagValue(argv, flag);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || value < min) throw new Error(`${flag} 要一個 ≥ ${min} 的整數`);
  return value;
}

export function countLine(argv: readonly string[]): string {
  const spec = domainOf(argv);
  const { agent, user } = spec.assumedRequests;
  const tasks = selectTasks(spec, flagValue(argv, '--tasks') ?? 'holdout').length;
  const samples = integer(argv, '--samples', 1, 1);
  const requests = tasks * samples * (agent + user) + TOKEN_PROBE_REQUESTS;
  return `請求數估算 ${requests} = ${tasks} 題 × ${samples} 次 ×（agent ${agent} + 使用者模擬器 ${user}）+ 量 token ${TOKEN_PROBE_REQUESTS}（每題平均值是假設；429 重試也各算一個 POST，不在裡面）`;
}
