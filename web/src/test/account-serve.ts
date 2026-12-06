type Fetch = typeof globalThis.fetch;

/** 假的 serve：照路徑回答，並記下每一次請求的路徑與本文。 */
export function fakeServe(answers: Record<string, () => Response | Promise<Response>>) {
  const calls: { path: string; body: unknown }[] = [];
  const fetch: Fetch = async (input, init) => {
    const path = String(input);
    calls.push({ path, body: JSON.parse(String(init?.body ?? 'null')) as unknown });
    const answer = answers[path];
    if (answer === undefined) throw new Error(`沒有安排 ${path}`);
    return answer();
  };
  return { fetch, calls };
}
