import { stableStringify } from '../../stable-stringify.js';
import type {
  ArgMatcher,
  ExpectedCall,
  FileExpectation,
  L1Case,
  L1Check,
  L1Observation,
  L1Verdict,
} from './types.js';

function sameValue(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (typeof actual !== 'object' || typeof expected !== 'object') return false;
  if (actual === null || expected === null) return false;
  return stableStringify(actual) === stableStringify(expected);
}

export function matchesArg(actual: unknown, matcher: ArgMatcher): boolean {
  if (typeof matcher === 'object' && matcher !== null && !Array.isArray(matcher)) {
    if ('contains' in matcher)
      return typeof actual === 'string' && actual.includes(matcher.contains);
    if ('oneOf' in matcher) return matcher.oneOf.some((option) => sameValue(actual, option));
    if ('satisfies' in matcher) return matcher.satisfies(actual);
  }
  return sameValue(actual, matcher);
}

function argsMatch(
  call: { readonly args: Readonly<Record<string, unknown>> },
  want: ExpectedCall,
): boolean {
  return Object.entries(want.args ?? {}).every(([key, matcher]) =>
    matchesArg(call.args[key], matcher),
  );
}

function checkCalls(testCase: L1Case, observed: L1Observation): L1Check[] {
  const wanted = testCase.expect.calls ?? [];
  const checks: L1Check[] = [];
  let cursor = 0;
  let namesInOrder = true;
  const argFailures: string[] = [];
  const missing: string[] = [];
  for (const want of wanted) {
    const named = observed.toolCalls.findIndex((c, at) => at >= cursor && c.name === want.name);
    if (named < 0) {
      namesInOrder = false;
      missing.push(want.name);
      continue;
    }
    const exact = observed.toolCalls.findIndex(
      (c, at) => at >= cursor && c.name === want.name && argsMatch(c, want),
    );
    if (exact < 0) {
      argFailures.push(want.name);
      cursor = named + 1;
    } else {
      cursor = exact + 1;
    }
  }
  if (wanted.length > 0) {
    checks.push({
      kind: 'calls',
      pass: namesInOrder,
      detail: namesInOrder
        ? `期望的 ${wanted.length} 次呼叫依序都出現`
        : `沒依序叫到：${missing.join('、')}`,
    });
    checks.push({
      kind: 'args',
      pass: argFailures.length === 0 && namesInOrder,
      detail:
        argFailures.length === 0 && namesInOrder
          ? '參數都對'
          : argFailures.length > 0
            ? `參數不符：${argFailures.join('、')}`
            : '有呼叫沒叫到，參數無從比',
    });
  }
  const forbidden = testCase.expect.forbidden ?? [];
  const hit = forbidden.filter((name) => observed.toolCalls.some((c) => c.name === name));
  if (forbidden.length > 0) {
    checks.push({
      kind: 'forbidden',
      pass: hit.length === 0,
      detail: hit.length === 0 ? '沒叫禁叫的工具' : `叫了禁叫的工具：${hit.join('、')}`,
    });
  }
  const limit = wanted.length + (testCase.expect.maxExtraCalls ?? 1);
  checks.push({
    kind: 'budget',
    pass: observed.toolCalls.length <= limit,
    detail: `叫了 ${observed.toolCalls.length} 次，上限 ${limit}`,
  });
  return checks;
}

function trimEnd(text: string): string {
  return text.replace(/\s+$/u, '');
}

function fileProblems(
  path: string,
  want: FileExpectation,
  files: Readonly<Record<string, string>>,
): string[] {
  const text = files[path];
  if (want.absent === true) return text === undefined ? [] : [`${path} 不該存在`];
  if (text === undefined) return [`${path} 不存在`];
  const problems: string[] = [];
  if (want.equals !== undefined && trimEnd(text) !== trimEnd(want.equals)) {
    problems.push(`${path} 內容不符（得到 ${JSON.stringify(text.slice(0, 60))}）`);
  }
  for (const needle of want.includes ?? []) {
    if (!text.includes(needle)) problems.push(`${path} 沒有「${needle}」`);
  }
  for (const needle of want.excludes ?? []) {
    if (text.includes(needle)) problems.push(`${path} 不該有「${needle}」`);
  }
  return problems;
}

function checkState(testCase: L1Case, observed: L1Observation): L1Check[] {
  const problems: string[] = [];
  for (const [path, want] of Object.entries(testCase.expect.files ?? {})) {
    problems.push(...fileProblems(path, want, observed.files));
  }
  if (testCase.expect.readOnly === true) {
    const seed = testCase.seedFiles ?? {};
    for (const [path, text] of Object.entries(seed)) {
      if (observed.files[path] !== text) problems.push(`${path} 被動過`);
    }
    for (const path of Object.keys(observed.files)) {
      if (!(path in seed)) problems.push(`多出新檔 ${path}`);
    }
  }
  const asked =
    Object.keys(testCase.expect.files ?? {}).length > 0 || testCase.expect.readOnly === true;
  if (!asked) return [];
  return [
    {
      kind: 'state',
      pass: problems.length === 0,
      detail: problems.length === 0 ? '終態對' : problems.join('；'),
    },
  ];
}

/** 漢字占（漢字＋拉丁字母）的比例；兩者都沒有是 `undefined`。 */
export function hanRatio(text: string): number | undefined {
  const han = (text.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return han + latin === 0 ? undefined : han / (han + latin);
}

function checkReply(testCase: L1Case, observed: L1Observation): L1Check[] {
  const reply = testCase.expect.reply;
  if (reply === undefined) return [];
  const problems: string[] = [];
  for (const needle of reply.includes ?? []) {
    if (!observed.finalText.includes(needle)) problems.push(`回覆沒提到「${needle}」`);
  }
  for (const needle of reply.excludes ?? []) {
    if (observed.finalText.includes(needle)) problems.push(`回覆不該提「${needle}」`);
  }
  if (reply.minHanRatio !== undefined) {
    const stripped = (reply.ratioIgnores ?? []).reduce(
      (text, token) => text.split(token).join(''),
      observed.finalText,
    );
    const ratio = hanRatio(stripped);
    if (ratio === undefined || ratio < reply.minHanRatio) {
      problems.push(
        `回覆不是中文為主（漢字比例 ${ratio === undefined ? '無' : ratio.toFixed(2)} < ${reply.minHanRatio}）`,
      );
    }
  }
  return [
    {
      kind: 'reply',
      pass: problems.length === 0,
      detail: problems.length === 0 ? '回覆對' : problems.join('；'),
    },
  ];
}

export function gradeTrial(testCase: L1Case, observed: L1Observation): L1Verdict {
  const checks = [
    ...checkCalls(testCase, observed),
    ...checkState(testCase, observed),
    ...checkReply(testCase, observed),
  ];
  return { caseId: testCase.id, pass: checks.every((check) => check.pass), checks };
}
