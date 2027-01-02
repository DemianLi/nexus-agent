// 兩件事，都只讀清單、不跑測試：
//   check <mutants>            丟掉剖不過的改壞（寫回同一檔，印丟了幾處）
//   probe <mutants> <hitsFile> 在目前目錄這棵樹（必須是副本）的每個函式開頭插一行「我被呼叫了」
//   reach <mutants> <hitsFile> 印出改壞所在的最內層函式有沒有被呼叫過（模組頂層一律算有）
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const [cmd, mutantsPath, hitsPath, origRoot = '.'] = process.argv.slice(2);
const require = createRequire(`${process.cwd()}/harness/apps/harness/package.json`);
const ts = require('typescript');
const all = readFileSync(mutantsPath, 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l));
const files = [...new Set(all.map((m) => m.path))];
const source = (root, f) => readFileSync(`${root}/${f}`, 'utf8');

function functions(path, text) {
  const out = [];
  const visit = (node) => {
    if (ts.isFunctionLike(node) && node.body && ts.isBlock(node.body)) {
      const first = node.body.statements[0];
      // super() 之前不能插。
      const isSuper =
        first &&
        ts.isExpressionStatement(first) &&
        ts.isCallExpression(first.expression) &&
        first.expression.expression.kind === ts.SyntaxKind.SuperKeyword;
      out.push({
        id: `${path}:${node.body.pos}`,
        from: node.body.getStart(),
        to: node.body.end,
        at: isSuper ? first.end : node.body.getStart() + 1,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  return out;
}

if (cmd === 'check') {
  const ok = all.filter((m) => {
    const text = source(origRoot, m.path);
    const next = text.slice(0, m.start) + m.text + text.slice(m.end);
    return (
      ts.transpileModule(next, {
        fileName: m.path,
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
      }).diagnostics.length === 0
    );
  });
  writeFileSync(mutantsPath, ok.map((m) => JSON.stringify(m) + '\n').join(''));
  console.log(`剖不過丟掉 ${all.length - ok.length}，留 ${ok.length}`);
} else if (cmd === 'probe') {
  // 配 reach.py 的 setup 檔：INV_TEST 是現在這條測試（子行程會繼承），同一行程裡每個（函式, 測試）只寫一次。

  for (const f of files) {
    let text = source('.', f);
    for (const fn of functions(f, text).sort((a, b) => b.at - a.at)) {
      const id = JSON.stringify(fn.id);
      // 同一行插入，行號不變。
      const once = `;{const s=((globalThis as any).__inv??=new Set());const k=${id}+'\\t'+(process.env['INV_TEST']??'');if(!s.has(k)){s.add(k);process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(hitsPath)},k+'\\n');}}`;
      text = text.slice(0, fn.at) + once + text.slice(fn.at);
    }
    writeFileSync(f, text);
  }
} else if (cmd === 'reach') {
  const hits = new Set(
    readFileSync(hitsPath, 'utf8')
      .split('\n')
      .map((l) => l.split('\t')[0]),
  );
  const byFile = new Map(files.map((f) => [f, functions(f, source(origRoot, f))]));
  for (const m of all) {
    const inner = byFile
      .get(m.path)
      .filter((fn) => m.start > fn.from && m.end < fn.to)
      .sort((a, b) => b.from - a.from)[0];
    console.log(
      JSON.stringify({ id: m.id, reached: !inner || hits.has(inner.id), fn: inner?.id ?? null }),
    );
  }
}
