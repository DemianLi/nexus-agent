import dns from 'node:dns';
import { describe, expect, it } from 'vitest';

import { answerFakeHostNames } from './fake-host-names.fixture.js';

function codeOf(hostname: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    dns.lookup(hostname, (error) => {
      resolve(error?.code);
    });
  });
}

describe('answerFakeHostNames', () => {
  it('只攔 .invalid 與 .test，其他照原樣解析；restore 換回原本的', async () => {
    const real = dns.lookup;
    const names = answerFakeHostNames();
    try {
      await expect(codeOf('a.invalid')).resolves.toBe('ENOTFOUND');
      await expect(codeOf('b.test')).resolves.toBe('ENOTFOUND');
      await expect(codeOf('localhost')).resolves.toBeUndefined();
      expect(names.asked).toEqual(['a.invalid', 'b.test']);
    } finally {
      names.restore();
    }
    expect(dns.lookup).toBe(real);
  });
});
