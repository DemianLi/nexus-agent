import { Context, Logger } from '@nexus/cordis';
import { ConsoleExporter } from '@nexus/cordis-plugin-logger-console';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCordisRoot } from './cordis-root.js';
import {
  createServerLog,
  defaultLoggerConsoleConfig,
  LOG_LEVEL_NUMBERS,
  resolveLevelNumbers,
} from './server-log.js';
import type { ServerLog, ServerLogger } from './server-log.js';
import { bridgeTreeLog } from './server-log-tree.js';
import { LOG_LEVEL_NAMES, loggerConsoleConfigSchema } from './settings/logger-console.js';
import type { LoggerConsoleConfig } from './settings/logger-console.js';

function config(patch: Record<string, unknown> = {}): LoggerConsoleConfig {
  return loggerConsoleConfigSchema.parse(patch);
}

/** 四個等級各說一句。 */
function sayAll(logger: ServerLogger): void {
  logger.error('e');
  logger.warn('w');
  logger.info('i');
  logger.debug('d');
}

function bodies(lines: readonly string[]): string[] {
  return lines.map((line) => line.replace(/^\[([EWID])\] \S+ /u, '$1:'));
}

function mounted(patch: Record<string, unknown> = {}): { log: ServerLog; lines: string[] } {
  const lines: string[] = [];
  const log = createServerLog((line) => lines.push(line));
  log.mount(config(patch));
  return { log, lines };
}

describe('等級名稱換算：名稱 → 數字', () => {
  it('表上的順序是 ERROR 0、WARN 1、INFO 2、DEBUG 3', () => {
    expect(LOG_LEVEL_NUMBERS).toEqual({ error: 0, warn: 1, info: 2, debug: 3 });
    expect(Object.keys(LOG_LEVEL_NUMBERS)).toEqual([...LOG_LEVEL_NAMES]);
  });

  it.each([
    ['error', ['E:e']],
    ['warn', ['E:e', 'W:w']],
    ['info', ['E:e', 'W:w', 'I:i']],
    ['debug', ['E:e', 'W:w', 'I:i', 'D:d']],
  ] as const)('levels.default 設成 %s：只印這幾則', (level, expected) => {
    const { log, lines } = mounted({ levels: { default: level }, showTime: '' });
    sayAll(log.logger('probe'));
    expect(bodies(lines)).toEqual(expected);
  });

  it('單獨寫的 logger 名蓋過 default', () => {
    const { log, lines } = mounted({
      levels: { default: 'warn', quiet: 'error', chatty: 'debug' },
      showTime: '',
    });
    sayAll(log.logger('quiet'));
    sayAll(log.logger('chatty'));
    sayAll(log.logger('other'));
    expect(bodies(lines)).toEqual(['E:e', 'E:e', 'W:w', 'I:i', 'D:d', 'E:e', 'W:w']);
  });

  it('不寫門檻就是 info（出廠）', () => {
    expect(defaultLoggerConsoleConfig().levels).toEqual({ default: 'info' });
    expect(resolveLevelNumbers({ default: 'info', x: 'debug' })).toEqual({ default: 2, x: 3 });
  });
});

function vendorLines(
  patch: Record<string, unknown>,
  calls: readonly (readonly [string, 'error' | 'warn' | 'info' | 'debug', ...unknown[]])[],
): { text: string[]; msgs: string[] } {
  const cfg = config(patch);
  const text: string[] = [];
  const msgs: string[] = [];
  const ctx = new Context();
  class Vendor extends ConsoleExporter {
    override export(message: Parameters<ConsoleExporter['export']>[0]): void {
      text.push(this.render(message));
      msgs.push(Logger.format(this, message));
    }
  }
  new Vendor(ctx, {
    colors: cfg.colors,
    showTime: cfg.showTime,
    levels: resolveLevelNumbers(cfg.levels),
    ...(cfg.maxLength !== undefined && { maxLength: cfg.maxLength }),
  });
  for (const [name, type, ...args] of calls) {
    (ctx.logger(name)[type] as (...a: unknown[]) => void)(...args);
  }
  return { text, msgs };
}

describe('輸出與 vendor logger-console 逐行相同（#3446）', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 1, 9, 8, 7, 6));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const cause = new Error('外層', { cause: new Error('內層') });
  const aggregate = new AggregateError([new Error('甲'), new Error('乙')], '多個');
  const calls = [
    ['serve', 'info', '狀態 %s', '好'],
    ['serve', 'warn', '第一行\n第二行\n第三行'],
    ['serve', 'error', new Error('boom')],
    ['serve', 'error', cause],
    ['serve', 'error', aggregate],
    ['serve', 'info', 'thread %s 好了 %o', 'a', { n: 1, nested: { list: [1, 'x'] } }],
    ['serve', 'info', '%d %i %f %% %c 尾', 3.9, '7.8', '1.5', 'css'],
    ['serve', 'info', '%O 與 %x', { a: 1 }, '多出來', { extra: true }],
    ['serve', 'info', { 只有: '物件' }],
    ['serve', 'info', 42, 'tail'],
    ['serve', 'info', '%C 好', '名字'],
    ['invariant', 'debug', '囉嗦'],
    ['mcp', 'warn', '123456789\nab'],
    ['history-shadow', 'info', 'x'.repeat(40)],
  ] as const;

  it.each([
    ['預設', {}],
    ['不印時間', { showTime: '' }],
    ['自訂時間樣板', { showTime: 'yy-MM-dd hh:mm:ss.SSS ' }],
    ['16 色', { colors: 1, showTime: '' }],
    ['256 色', { colors: 3 }],
    ['maxLength', { maxLength: 5, showTime: '' }],
    ['debug 全開', { levels: { default: 'debug' }, showTime: '' }],
    ['逐名門檻', { levels: { default: 'warn', mcp: 'debug', serve: 'error' } }],
  ] as const)('文字行（%s）', (_label, patch) => {
    const lines: string[] = [];
    const log = createServerLog((line) => lines.push(line));
    log.mount(config(patch));
    for (const [name, type, ...args] of calls) {
      (log.logger(name)[type] as (...a: unknown[]) => void)(...args);
    }
    expect(lines).toEqual(vendorLines(patch, calls).text);
    expect(lines.length).toBeGreaterThan(0);
  });

  it('JSON 的 msg 同 vendor 的 Logger.format', () => {
    const patch = { format: 'json', levels: { default: 'debug' }, maxLength: 30 } as const;
    const lines: string[] = [];
    const log = createServerLog((line) => lines.push(line));
    log.mount(config(patch));
    for (const [name, type, ...args] of calls) {
      (log.logger(name)[type] as (...a: unknown[]) => void)(...args);
    }
    expect(lines.map((line) => (JSON.parse(line) as { msg: string }).msg)).toEqual(
      vendorLines({ levels: { default: 'debug' }, maxLength: 30 }, calls).msgs,
    );
  });
});

describe('format: json：一則一行', () => {
  let log: ServerLog;
  let lines: string[];
  beforeEach(() => {
    ({ log, lines } = mounted({ format: 'json' }));
  });

  it('含換行的訊息只多一行，JSON.parse 得動，msg 保有換行，level／ts／logger 都在', () => {
    log.serve.warn('警告：1 列沒有掛上\n  todo（@nexus/plugin-todo）設定驗不過');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    const parsed = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      level: 'warn',
      logger: 'serve',
      msg: '警告：1 列沒有掛上\n  todo（@nexus/plugin-todo）設定驗不過',
    });
    expect(new Date(parsed['ts'] as string).toISOString()).toBe(parsed['ts']);
    expect(Object.keys(parsed).sort()).toEqual(['level', 'logger', 'msg', 'ts']);
  });

  it('錯誤物件放 stack 或 message，格式化 %s 與物件參數照 Logger.format', () => {
    log.serve.error(new Error('boom'));
    log.serve.info('thread %s 好了 %o', 'a', { n: 1 });
    const [first, second] = lines.map((line) => JSON.parse(line) as { msg: string; level: string });
    expect(first?.level).toBe('error');
    expect(first?.msg).toContain('boom');
    expect(second?.msg).toBe('thread a 好了 { n: 1 }');
  });

  it('serveWith 帶的欄位多出同名的鍵，型別不對的不帶，下一條 logger 不沾', () => {
    log
      .serveWith({ thread_id: 't-1', seq: 3, status: 'x' } as unknown as Parameters<
        ServerLog['serveWith']
      >[0])
      .info('hi');
    log.serve.info('plain');
    const [first, second] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(first).toMatchObject({ thread_id: 't-1', seq: 3 });
    expect(first).not.toHaveProperty('status');
    expect(Object.keys(second as object).sort()).toEqual(['level', 'logger', 'msg', 'ts']);
  });

  it('JSON 一律不上色，即使 colors 設了', () => {
    const { log: colored, lines: out } = mounted({ format: 'json', colors: 3 });
    colored.serve.info('%C 好', '名字');
    expect(out[0]).not.toContain('\u001b');
    expect(JSON.parse(out[0] as string)).toMatchObject({ msg: '名字 好' });
  });

  it('maxLength 對 msg 每一行截斷，行尾接 ...', () => {
    const { log: small, lines: out } = mounted({ format: 'json', maxLength: 5 });
    small.serve.info('123456789\nab');
    expect(JSON.parse(out[0] as string)).toMatchObject({ msg: '12345...\nab' });
  });
});

describe('format: text：一行一則的文字輸出', () => {
  it('預設有時間前綴，showTime 設成空字串就沒有；多行訊息的續行縮排對齊', () => {
    const { log, lines } = mounted({ showTime: '' });
    log.serve.warn('第一行\n第二行');
    expect(lines).toEqual(['[W] serve 第一行\n    第二行']);
    const { log: timed, lines: out } = mounted();
    timed.serve.info('好');
    expect(out[0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[I\] serve 好$/u);
  });
});

describe('回放：exporter 晚掛上，之前記的話照樣印出來', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('掛上之前記的 warn 在掛上之後印出來；低於門檻的不印；只印一次', () => {
    const lines: string[] = [];
    const log = createServerLog((line) => lines.push(line));
    log.serve.warn('先講的警告');
    log.serve.info('先講的披露');
    log.mount(config({ levels: { default: 'warn' }, showTime: '' }));
    log.serve.warn('後講的警告');
    expect(bodies(lines)).toEqual(['W:先講的警告', 'W:後講的警告']);
  });

  it('掛上之前的 debug 不進緩衝（同 vendor 緩衝只收 info 以上），掛上之後的才印', () => {
    const lines: string[] = [];
    const log = createServerLog((line) => lines.push(line));
    log.serve.debug('早先的 debug');
    log.mount(config({ levels: { default: 'debug' }, showTime: '' }));
    log.serve.debug('後來的 debug');
    expect(bodies(lines)).toEqual(['D:後來的 debug']);
  });

  it('緩衝上限 1000 則，擠掉最舊的', () => {
    const lines: string[] = [];
    const log = createServerLog((line) => lines.push(line));
    for (let i = 0; i < 1005; i += 1) log.serve.info(`n${i}`);
    log.mount(config({ showTime: '' }));
    expect(lines).toHaveLength(1000);
    expect(bodies(lines)[0]).toBe('I:n5');
  });

  it('回放的時間前綴是那則話當時的時間，不是回放的當下', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 2, 3, 4, 5));
    const lines: string[] = [];
    const log = createServerLog((line) => lines.push(line));
    log.serve.warn('早先的話');
    vi.setSystemTime(new Date(2026, 5, 6, 7, 8, 9));
    log.mount(config());
    expect(lines).toEqual(['2026-01-02 03:04:05 [W] serve 早先的話']);
  });

  it('mount 只有第一次有效，之後的 mount／mountDefault 不會讓同一則印兩次', () => {
    const lines: string[] = [];
    const serverLog = createServerLog((line) => lines.push(line));
    serverLog.serve.warn('一則');
    serverLog.mount(config({ showTime: '' }));
    serverLog.mount(config({ format: 'json' }));
    serverLog.mountDefault();
    serverLog.serve.warn('兩則');
    expect(bodies(lines)).toEqual(['W:一則', 'W:兩則']);
  });

  it('mountDefault：還沒讀到設定就起不來時，緩衝裡的話用出廠設定印出來', () => {
    const lines: string[] = [];
    const serverLog = createServerLog((line) => lines.push(line));
    serverLog.serve.info('代理：…');
    serverLog.mountDefault();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/\[I\] serve 代理：…$/u);
  });
});

describe('Cordis 樹上的話印得出來', () => {
  it('橋接之前樹已經記的話，掛上之後印出來；之後的即時進來', () => {
    const ctx = new Context();
    ctx.logger('loader').warn('橋接前的警告');
    const lines: string[] = [];
    const serverLog = createServerLog((line) => lines.push(line));
    bridgeTreeLog(ctx, serverLog);
    ctx.logger('loader').warn('橋接後的警告');
    serverLog.mount(config({ showTime: '' }));
    ctx.logger('loader').debug('樹上的 debug');
    expect(bodies(lines)).toEqual(['W:橋接前的警告', 'W:橋接後的警告']);
  });

  it('樹上插件的 disposer 拋 Error("dispose probe")，根卸載之後有一行 error 等級帶它', async () => {
    const root = createCordisRoot();
    const ctx = await root.tree.context();
    const lines: string[] = [];
    const serverLog = createServerLog((line) => lines.push(line));
    bridgeTreeLog(ctx, serverLog);
    serverLog.mount(config({ levels: { default: 'warn' }, showTime: '' }));
    ctx.plugin(function probe(inner: Context) {
      inner.effect(() => () => {
        throw new Error('dispose probe');
      });
    });
    await ctx.loader.await();
    await root.dispose();
    const errors = lines.filter((line) => line.startsWith('[E] '));
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors.join('\n')).toContain('dispose probe');
  });
});

describe('測試用的前綴剝除 serverLogBody（fixtures.ts）', () => {
  it('多行訊息：續行縮排算「時間＋[X]＋空格」，不含名字', async () => {
    const { serverLogBody } = await import('./fixtures.js');
    const { log, lines } = mounted();
    log.serve.warn('第一行\n第二行\n第三行');
    expect(serverLogBody(lines[0] as string)).toBe('第一行\n第二行\n第三行');
    expect(serverLogBody('不是日誌的行')).toBe('不是日誌的行');
  });
});
