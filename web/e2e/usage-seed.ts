/** 使用統計那一頁的 e2e 共用：建帳號、登入、講一句話，與把日誌直接寫進 serve 的 home。 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { request as playwrightRequest, type Browser, type Page } from 'playwright-core';
import { expect } from 'vitest';

import { E2E_ACCOUNT, type E2eServe } from './serve';

export interface Account {
  readonly id: string;
  readonly password: string;
}

/** 用 {@link E2E_ACCOUNT} 建一個買方管理員，再由他建一般使用者。 */
export async function makeAccounts(
  serve: E2eServe,
  buyerAccount: Account,
  users: readonly Account[],
): Promise<void> {
  const origin = new URL(serve.url).origin;
  const as = async (account: Account) => {
    const api = await playwrightRequest.newContext({
      baseURL: origin,
      extraHTTPHeaders: { origin },
    });
    expect((await api.post('auth/login', { data: account })).status()).toBe(200);
    return api;
  };
  const create = async (by: Awaited<ReturnType<typeof as>>, account: Account, role: string) => {
    const first = `${account.password}-first`;
    const made = await by.post('auth/accounts', {
      data: { id: account.id, role, password: first },
    });
    expect(made.status()).toBe(200);
    const own = await as({ id: account.id, password: first });
    expect(
      (await own.post('auth/password', { data: { password: account.password } })).status(),
    ).toBe(200);
    return own;
  };
  const dev = await as(E2E_ACCOUNT);
  const buyer = await create(dev, buyerAccount, 'buyer-admin');
  for (const user of users) await (await create(buyer, user, 'user')).dispose();
  await dev.dispose();
  await buyer.dispose();
}

export interface Turn {
  readonly ask: string;
  readonly reply: string;
  readonly topics?: readonly string[];
  readonly status?: string;
  /** 貼的那一刻的清單版本；省略是 1。 */
  readonly topicsVersion?: number;
  /** 省略是跑完。 */
  readonly ending?: 'failed' | 'aborted';
}

/** 擁有者：帳號的 id、嵌入身分，或 `undefined`（未歸屬）。 */
export type Owner = string | { readonly embedder: string; readonly userId: string } | undefined;

/** 寫一份日誌，回每一題的 `turnSeq`。 */
export type WriteLog = (
  id: string,
  owner: Owner,
  at: number,
  turns: readonly Turn[],
  /** 少掉第二顆事件，serve 讀不了這一份。 */
  broken?: 'gap',
) => Promise<readonly number[]>;

/** 照真的那一份的標頭寫日誌：先用 `account` 講一句，拿它寫出來的那一份當樣本。 */
export async function logWriter(
  browser: Browser,
  serve: E2eServe,
  account: Account,
): Promise<WriteLog> {
  const page = await browser.newPage();
  await signIn(page, serve.url, account);
  await say(page, '我的第一句話');
  const sessions = join(serve.home, 'sessions');
  const project = join(sessions, (await readdir(sessions))[0]!);
  const real = join(project, (await readdir(project))[0]!);
  const log = (await readdir(real)).find((name) => name.endsWith('.jsonl'))!;
  const header = JSON.parse((await readFile(join(real, log), 'utf8')).split('\n', 1)[0]!) as Record<
    string,
    unknown
  >;

  return async (id, owner, at, turns, broken) => {
    const events: object[] = [];
    const add = (type: string, data: object): number => {
      events.push({ type, seq: events.length, time: at + events.length, data });
      return events.length - 1;
    };
    const asked = turns.map(({ ask, reply, topics, status, topicsVersion = 1, ending }) => {
      const seq = add('turn/start', { kind: 'message', text: ask });
      const modelCall = add('model/start', {});
      add('model/end', { modelCall });
      add('assistant/message', {
        modelCall,
        message: {
          type: 'ai',
          data: {
            content: reply,
            id: `${id}-${String(seq)}`,
            additional_kwargs: {},
            response_metadata: {},
            tool_calls: [],
          },
        },
      });
      if (ending === 'failed') add('turn/failed', { message: '壞了' });
      else if (ending === 'aborted')
        add('turn/end', { reason: { kind: 'aborted', cause: { kind: 'user' } } });
      else add('turn/end', {});
      if (topics !== undefined) {
        add('turn/label', {
          turnSeq: seq,
          topic: topics[0],
          ...(topics.length > 1 && { topics }),
          status: status ?? 'answered',
          topicsVersion,
        });
      }
      return seq;
    });
    if (broken === 'gap') events.splice(1, 1);
    const { owner: _real, ...rest } = header;
    const first = {
      ...rest,
      id,
      createdAt: at,
      ...(typeof owner === 'string' && { owner: { userId: owner } }),
      ...(typeof owner === 'object' && {
        owner: { userId: owner.userId },
        profile: 'embed',
        embedOrigin: { embedder: owner.embedder, loginSessionSha256: 'a'.repeat(64) },
      }),
    };
    await mkdir(join(project, id), { recursive: true, mode: 0o700 });
    await writeFile(
      join(project, id, `session.v${String(header.version)}.jsonl`),
      [first, ...events].map((line) => `${JSON.stringify(line)}\n`).join(''),
      { mode: 0o600 },
    );
    return asked;
  };
}

export async function signIn(page: Page, url: string, account: Account): Promise<void> {
  await page.goto(url);
  await page.waitForURL(/\/login$/u);
  await page.getByLabel('帳號').fill(account.id);
  await page.getByLabel('密碼', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登入', exact: true }).click();
  await page.getByLabel('要說的話').waitFor();
}

export async function say(page: Page, text: string): Promise<void> {
  await page.getByRole('textbox', { name: '要說的話' }).fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
  await page.getByTestId('ai-entry').filter({ hasText: '收到。' }).waitFor({ timeout: 10_000 });
}
