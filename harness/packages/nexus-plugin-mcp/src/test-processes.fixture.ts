export const killAll = (pids: number[]) => {
  for (const pid of pids) {
    if (!(Number.isInteger(pid) && pid > 1))
      throw new RangeError(`不是可以送訊號的 pid：${String(pid)}`);
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
};

export async function waitFor(check: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error('等太久了');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
