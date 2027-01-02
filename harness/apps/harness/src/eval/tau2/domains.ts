/**
 * 跟領域有關的東西都在這張表，由 `--domain` 選。
 */
import {
  BANKING_EXCLUDED_TASKS,
  BANKING_HOLDOUT_TASKS,
  BANKING_TUNE_TASKS,
  HOLDOUT_TASKS,
  TUNE_TASKS,
} from './splits.js';

export const DOMAIN_PACK_BYTES_LIMIT = 1200;

export interface Tau2Domain {
  /** τ² 的領域名。 */
  readonly name: 'airline' | 'banking_knowledge';
  readonly mcpServerName: string;
  readonly mcpRowId: string;
  readonly policySkill: { readonly name: string; readonly description: string };
  readonly domainPack: string;
  /** τ² 環境的參數：對話用的環境和重播評分用的環境都吃這一組。 */
  readonly envKwargs: Readonly<Record<string, string>>;
  readonly tune: readonly string[];
  readonly holdout: readonly string[];
  /** τ² 該給的題號集合，跟 `driver.py` 回的 `splits` 逐組比。 */
  readonly expectedSplits: Readonly<Record<string, readonly string[]>>;
  /** `--count` 用的每題平均請求數假設。 */
  readonly assumedRequests: { readonly agent: number; readonly user: number };
  /** 三種過程違規是照航空規定設的，其他領域不適用。 */
  readonly processViolations: boolean;
}

export const AIRLINE: Tau2Domain = {
  name: 'airline',
  mcpServerName: 'airline',
  mcpRowId: 'tau2-airline-mcp',
  policySkill: {
    name: 'airline-policy',
    description:
      'Airline policy for booking, changing, cancelling, refunds and compensation. Read it before acting on any customer request.',
  },
  domainPack: `You are serving an airline's customers: the user in this conversation is the customer, and you help them book, change, or cancel reservations and handle refunds and compensation with the airline tools. Decline other topics.
The current time is 2024-05-15 15:00:00 EST.
Before your first tool call or answer about a request, read the airline-policy skill and follow it; its rules decide what is allowed, and the tools do not check them.
Before any call that changes a reservation or issues a certificate, list the details and wait for the customer's explicit yes. A request is not that yes.`,
  envKwargs: {},
  tune: TUNE_TASKS,
  holdout: HOLDOUT_TASKS,
  expectedSplits: { train: TUNE_TASKS, test: HOLDOUT_TASKS },
  assumedRequests: { agent: 20, user: 8 },
  processViolations: true,
};

export const BANKING_KNOWLEDGE: Tau2Domain = {
  name: 'banking_knowledge',
  mcpServerName: 'bank',
  mcpRowId: 'tau2-bank-mcp',
  policySkill: {
    name: 'bank-policy',
    description:
      'Bank policy for serving customers and using the knowledge base. Read it before acting on any customer request.',
  },
  domainPack: `You are serving a bank's customers: the user in this conversation is the customer, and you help them with their accounts, cards and other banking requests using the bank tools. Decline other topics.
Before your first tool call or answer about a request, read the bank-policy skill and follow it.
Before acting on a request, search the knowledge base for the documents that govern it; the rules are in those documents, and the tools do not check them. The documents are in English, so search in English.
When you need the current date or time, call get_current_time.`,
  envKwargs: { retrieval_variant: 'bm25' },
  tune: BANKING_TUNE_TASKS,
  holdout: BANKING_HOLDOUT_TASKS,
  expectedSplits: {
    all: [...BANKING_TUNE_TASKS, ...BANKING_HOLDOUT_TASKS, ...BANKING_EXCLUDED_TASKS],
  },
  assumedRequests: { agent: 30, user: 12 },
  processViolations: false,
};

const DOMAINS: readonly Tau2Domain[] = [AIRLINE, BANKING_KNOWLEDGE];

/** @throws {Error} 認不得的領域。 */
export function domainByName(name: string): Tau2Domain {
  const found = DOMAINS.find((domain) => domain.name === name);
  if (found === undefined) {
    throw new Error(`認不得的領域：${name}（可用：${DOMAINS.map((d) => d.name).join('、')}）`);
  }
  return found;
}

export const policySkillFile = (domain: Tau2Domain): string =>
  `/skills/${domain.policySkill.name}/SKILL.md`;

export const policySkillPath = (domain: Tau2Domain): string => `/shared${policySkillFile(domain)}`;

export function selectTasks(domain: Tau2Domain, spec: string): readonly string[] {
  if (spec === 'tune') return domain.tune;
  if (spec === 'holdout') return domain.holdout;
  const wanted = spec.split(',').map((id) => id.trim());
  const known = new Set([...domain.tune, ...domain.holdout]);
  const unknown = wanted.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new Error(`認不得的題號：${unknown.join('、')}`);
  return wanted;
}

/** @throws {Error} τ² 給的題號集合多一題或少一題。 */
export function assertSplitsMatch(
  domain: Tau2Domain,
  splits: Readonly<Record<string, readonly string[]>>,
): void {
  const canonical = (sets: Readonly<Record<string, readonly string[]>>): string =>
    JSON.stringify(
      Object.keys(sets)
        .sort()
        .map((key) => [key, [...(sets[key] ?? [])].sort()]),
    );
  if (canonical(domain.expectedSplits) !== canonical(splits)) {
    throw new Error(`τ² 的 ${domain.name} 題號跟 splits.ts 寫死的不同：確認 τ² 的版本`);
  }
}
