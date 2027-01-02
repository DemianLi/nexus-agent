// vitest 的 reporter：每條測試的狀態、所在行、每個錯誤對回原始碼的呼叫堆疊，寫進 $INVENTORY_REPORT。
import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import process from 'node:process';

export default class {
  onInit(vitest) {
    this.root = vitest.config.root;
    this.done = [];
  }

  // 每跑完一檔就寫一次：被時限停掉時，跑完的檔還在。
  onTestModuleEnd(module) {
    this.done.push(module);
    this.write(this.done, [], false);
  }

  onTestRunEnd(modules, unhandled) {
    this.write(modules, unhandled, true);
  }

  write(modules, unhandled, finished) {
    const where = (file) => relative(this.root, file);
    const pack = (e) => ({
      message: String(e.message ?? e),
      stacks: (e.stacks ?? [])
        .filter(
          (s) =>
            !s.file.includes('/node_modules/') &&
            !s.file.startsWith('node:') &&
            !s.file.endsWith('/wait-site.setup.ts'),
        )
        .map((s) => `${where(s.file)}:${s.line}`),
    });
    const tests = [];
    const files = {};
    const problems = unhandled.map((e) => `沒接住的錯誤：${e.stack ?? e.message}`);
    for (const m of modules) {
      const file = where(m.moduleId);
      const d = m.diagnostic();
      files[file] =
        Math.round(d.duration + d.collectDuration + d.setupDuration + d.prepareDuration) / 1000;
      for (const e of m.errors()) problems.push(`${file} 載不起來：${e.message}`);
      for (const s of m.children.allSuites())
        for (const e of s.errors()) problems.push(`${file} ${s.fullName} 的 hook：${e.message}`);
      for (const t of m.children.allTests()) {
        const r = t.result();
        tests.push({
          file,
          name: t.fullName,
          line: t.location?.line,
          state: r.state,
          ms: Math.round(t.diagnostic()?.duration ?? 0),
          errors: (r.errors ?? []).map(pack),
          ...(r.note ? { note: r.note } : {}),
        });
      }
    }
    writeFileSync(
      process.env.INVENTORY_REPORT,
      JSON.stringify({ finished, tests, files, problems }),
    );
  }
}
