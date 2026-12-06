import { describe, expect, it } from 'vitest';

import { fakeClock } from './account.fixture.js';
import { LoginRateLimit } from './login-rate-limit.js';

describe('LoginRateLimit', () => {
  it('窗內超過上限就拒；窗過了又收', () => {
    const clock = fakeClock();
    const limit = new LoginRateLimit(3, 60, clock.now);
    expect([1, 2, 3].map(() => limit.take().allowed)).toEqual([true, true, true]);
    expect(limit.take().allowed).toBe(false);
    clock.advance(59_000);
    expect(limit.take().allowed).toBe(false);
    clock.advance(1_001);
    expect(limit.take().allowed).toBe(true);
  });

  it('被拒的嘗試不佔窗，所以持續打的人擋不住窗打開', () => {
    const clock = fakeClock();
    const limit = new LoginRateLimit(1, 10, clock.now);
    expect(limit.take().allowed).toBe(true);
    for (let i = 0; i < 5; i += 1) {
      clock.advance(1_000);
      expect(limit.take().allowed).toBe(false);
    }
    clock.advance(5_000);
    expect(limit.take().allowed).toBe(true);
  });

  it('一段擋住的時間只有第一次被拒帶 firstRejection', () => {
    const clock = fakeClock();
    const limit = new LoginRateLimit(1, 10, clock.now);
    limit.take();
    expect(limit.take()).toEqual({ allowed: false, firstRejection: true });
    expect(limit.take()).toEqual({ allowed: false, firstRejection: false });
    clock.advance(11_000);
    expect(limit.take().allowed).toBe(true);
    expect(limit.take()).toEqual({ allowed: false, firstRejection: true });
  });
});
