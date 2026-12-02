import { describe, expect, it } from 'vitest';

import { HostShutdown } from './shutdown-owner.js';

describe('HostShutdown', () => {
  it('逆序收，一個失敗不擋後面的，全部收完才拋', async () => {
    const order: string[] = [];
    const owner = new HostShutdown();
    owner.own('a', () => void order.push('a'));
    owner.own('b', () => {
      order.push('b');
      throw new Error('b 壞了');
    });
    owner.own('c', async () => {
      await Promise.resolve();
      order.push('c');
    });
    await expect(owner.dispose()).rejects.toThrow('收尾有失敗');
    expect(order).toEqual(['c', 'b', 'a']);
  });

  it('收第二次沒有東西可收；收完不能再登記', async () => {
    const owner = new HostShutdown();
    let n = 0;
    owner.own('x', () => void n++);
    await owner.dispose();
    await owner.dispose();
    expect(n).toBe(1);
    expect(() => owner.own('late', () => undefined)).toThrow('收尾已經開始');
  });
});
