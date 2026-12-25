/**
 * 等一次日誌落盤，但**聽這一輪的停止訊號，而且有期限**
 * （[#4408](https://github.com/DemianLi/nexus-agent/issues/4408)）。一輪之中擋在副作用前面的等待都走這裡：
 * 叫模型前、送出請求前、動工具前、核准接回前。
 *
 * **放棄等待不取消 flush**：寫入照樣在背景走，之後回來或失敗都有人接著，不會是沒接住的 rejection。
 * 呼叫端放棄之後就不再往下做那件事，所以晚回來的 flush 不會讓工具或模型請求補跑。
 *
 * @module
 */

/**
 * 一次落盤最多等多久。
 *
 * 健康的 flush 是一批 `write` 加 `fsync`，毫秒級。網路磁碟卡一下的量級是一次重送逾時（Linux NFS over TCP 的
 * `timeo` 預設 60 秒，`nfs(5)`），取它的兩倍。一次核准之後最多依序等三次（接回前、動工具前、下一次叫模型前），
 * 合計 6 分鐘，仍遠小於一輪的時鐘（出廠 30 分鐘），所以使用者看到的是落盤的原因，不是時鐘到點。
 */
export const SESSION_FLUSH_DEADLINE_MS = 120_000;

/**
 * 期限到了、flush 還沒回來。呼叫端把它當成一次 flush 失敗。
 *
 * **名字刻意不是 `TimeoutError`／`AbortError`**：圍堵與失敗分類器只看名字，會把它寫成工具超時、被中止或模型逾時。
 */
export class SessionFlushDeadlineError extends Error {
  override readonly name = 'SessionFlushDeadlineError';

  constructor() {
    super(`會話日誌寫不進磁碟：等了 ${String(SESSION_FLUSH_DEADLINE_MS / 1000)} 秒仍沒寫完。`);
  }
}

/**
 * @param flush - 正在進行的那一次落盤。
 * @param signal - 這一輪的中止訊號；沒有（CLI、eval）就只剩期限。
 * @returns `'flushed'`：落盤了；`'aborted'`：停止先到，不再等。
 * @throws flush 自己的失敗，或 {@link SessionFlushDeadlineError}。
 */
export function waitForFlush(
  flush: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<'flushed' | 'aborted'> {
  return new Promise((resolve, reject) => {
    const deadline: { timer?: ReturnType<typeof setTimeout> } = {};
    const release = (): void => {
      clearTimeout(deadline.timer);
      signal?.removeEventListener('abort', onAbort);
    };
    // 晚一個 macrotask 才認停止：已經寫完、只是還沒輪到它 resolve 的 flush 照算 `'flushed'`，沒有東西要等的時候行為跟直接
    // `await` 一樣。
    const onAbort = (): void => {
      release();
      setImmediate(() => resolve('aborted'));
    };
    // 先接住 flush：之後不管誰先到，它的 rejection 都有人接。
    flush.then(
      () => {
        release();
        resolve('flushed');
      },
      (error: unknown) => {
        release();
        reject(error instanceof Error ? error : new Error(String(error), { cause: error }));
      },
    );
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort);
    deadline.timer = setTimeout(() => {
      release();
      reject(new SessionFlushDeadlineError());
    }, SESSION_FLUSH_DEADLINE_MS);
  });
}
