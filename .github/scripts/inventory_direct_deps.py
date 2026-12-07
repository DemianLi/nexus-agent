"""出貨閉包的直接相依清單（#3025）：`docs/ownership/direct-deps.json` 與 manifest 對得上嗎。

    python3.12 .github/scripts/inventory_direct_deps.py --check   # 清單與 manifest 對帳、README 的表與清單對帳，不連網、不需要安裝
    python3.12 .github/scripts/inventory_direct_deps.py --write   # 從 manifest、node_modules 與本機 cargo registry 重建清單，並重寫 README 的表

欄位與判定規則寫在 docs/ownership/README.md。只讀本機。
"""

from __future__ import annotations

import json
import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / 'docs/ownership/direct-deps.json'
README = ROOT / 'docs/ownership/README.md'
TABLE_HEAD = '| 套件 | 解析版本 | 授權 | 所屬（repository 擁有者） | 套件自己寫的 author |\n| --- | --- | --- | --- | --- |'
NPM_SECTIONS = ('dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies')
SHIPPING_SECTIONS = {'dependencies', 'peerDependencies', 'optionalDependencies'}
CARGO_SECTIONS = ('dependencies', 'dev-dependencies', 'build-dependencies')
CARGO_SHIPPING = {'dependencies', 'build-dependencies'}
NPM_GLOBS = ('harness/apps/*/package.json', 'harness/packages/*/package.json', 'harness/vendor/*/package.json')
CARGO_FILES = ('harness/native/sandbox-spawner/Cargo.toml', 'harness/native/sandbox-spawner/host/Cargo.toml')
VENDORED = {
    '@nexus/cordis': 'cordis',
    '@nexus/cordis-plugin-loader': '@cordisjs/plugin-loader',
    '@nexus/cordis-plugin-include': '@cordisjs/plugin-include',
    '@nexus/cordis-plugin-logger-console': '@cordisjs/plugin-logger-console',
}
OWNER_OVERRIDE = {
    ('npm', '@langchain/protocol'): (
        'LangChain, Inc.',
        '安裝版 package.json 沒有 repository 欄位；LICENSE 第 3 行寫 Copyright (c) 2026 LangChain, Inc.，README 指向 github.com/langchain-ai/agent-protocol',
    ),
}


def tracked(globs: tuple[str, ...]) -> list[Path]:
    return sorted(p for g in globs for p in ROOT.glob(g))


def npm_uses() -> tuple[dict[str, list[dict]], list[str]]:
    uses: dict[str, list[dict]] = {}
    workspace: list[str] = []
    for path in tracked(NPM_GLOBS):
        pkg = json.loads(path.read_text(encoding='utf-8'))
        workspace.append(pkg['name'])
        rel = str(path.relative_to(ROOT))
        for section in NPM_SECTIONS:
            for name in pkg.get(section) or {}:
                uses.setdefault(name, []).append({'manifest': rel, 'section': section})
    workspace.append(json.loads((ROOT / 'web/package.json').read_text(encoding='utf-8'))['name'])
    return uses, sorted(workspace)


def cargo_uses() -> dict[str, list[dict]]:
    uses: dict[str, list[dict]] = {}
    for path in tracked(CARGO_FILES):
        doc = tomllib.loads(path.read_text(encoding='utf-8'))
        rel = str(path.relative_to(ROOT))
        scopes = [doc, *(doc.get('target') or {}).values()]
        for section in CARGO_SECTIONS:
            for scope in scopes:
                for name, spec in (scope.get(section) or {}).items():
                    if isinstance(spec, dict):
                        if 'path' in spec and 'version' not in spec:
                            continue
                    uses.setdefault(name, []).append({'manifest': rel, 'section': section})
    return uses


def is_shipping(ecosystem: str, uses: list[dict]) -> bool:
    ok = SHIPPING_SECTIONS if ecosystem == 'npm' else CARGO_SHIPPING
    return any(u['section'] in ok for u in uses)


def clean_author(text: str | None) -> str | None:
    if not text:
        return None
    return re.sub(r'\s*[<(][^>)]*[>)]', '', text).strip() or None


def github_owner(url: str | None) -> str | None:
    if not url:
        return None
    m = re.search(r'github\.com[:/]([^/]+)/', url) or re.match(r'^(?:github:)?([\w.-]+)/[\w.-]+$', url)
    return m.group(1) if m else None


def installed_npm(name: str, uses: list[dict]) -> dict | None:
    resolved = []
    for use in uses:
        path = ROOT / Path(use['manifest']).parent / 'node_modules' / name / 'package.json'
        if path.exists():
            resolved.append(json.loads(path.read_text(encoding='utf-8')))
    if not resolved:
        return None
    meta = dict(resolved[0])
    meta['version'] = ', '.join(sorted({m['version'] for m in resolved}))
    return meta


def installed_crate(name: str, version: str) -> dict | None:
    for path in sorted(Path.home().glob(f'.cargo/registry/src/*/{name}-{version}/Cargo.toml')):
        return tomllib.loads(path.read_text(encoding='utf-8')).get('package')
    return None


def lock_versions() -> dict[str, str]:
    lock = tomllib.loads((ROOT / 'harness/native/sandbox-spawner/Cargo.lock').read_text(encoding='utf-8'))
    return {p['name']: p['version'] for p in lock['package']}


def entry_npm(name: str, uses: list[dict]) -> dict:
    meta = installed_npm(name, uses)
    row = {
        'ecosystem': 'npm', 'name': name, 'kind': 'external', 'ships': is_shipping('npm', uses), 'uses': uses,
        'version': None, 'license': None, 'repository': None, 'owner': None, 'owner_source': None, 'author': None,
    }
    if name in VENDORED:
        vendored = next(json.loads(p.read_text(encoding='utf-8')) for p in tracked(NPM_GLOBS) if json.loads(p.read_text(encoding='utf-8'))['name'] == name)
        row.update(kind='vendored-copy', owner='cordiverse', version=vendored['version'], license=vendored.get('license'),
                   owner_source=f'harness/vendor/README.md 清單：上游 {VENDORED[name]}，github.com/cordiverse/cordis @ 01b396240ce47cf2779c40af9bc445bb748fe112')
        return row
    if meta is None:
        return row
    repo = meta.get('repository')
    repo = repo.get('url') if isinstance(repo, dict) else repo
    author = meta.get('author')
    author = author.get('name') if isinstance(author, dict) else author
    row.update(version=meta.get('version'), license=meta.get('license'), repository=repo, author=clean_author(author))
    if (owner := github_owner(repo)):
        row.update(owner=owner, owner_source='安裝版 package.json 的 repository 欄位')
    elif ('npm', name) in OWNER_OVERRIDE:
        row['owner'], row['owner_source'] = OWNER_OVERRIDE[('npm', name)]
    return row


def entry_cargo(name: str, uses: list[dict], versions: dict[str, str]) -> dict:
    version = versions.get(name)
    meta = installed_crate(name, version) if version else None
    row = {
        'ecosystem': 'cargo', 'name': name, 'kind': 'external', 'ships': is_shipping('cargo', uses), 'uses': uses,
        'version': version, 'license': None, 'repository': None, 'owner': None, 'owner_source': None, 'author': None,
    }
    if meta:
        row.update(license=meta.get('license'), repository=meta.get('repository'), author=clean_author('、'.join(meta.get('authors', []))))
        if (owner := github_owner(meta.get('repository'))):
            row.update(owner=owner, owner_source='crate 的 Cargo.toml 的 repository 欄位（本機 cargo registry 的原始碼）')
    return row


def build() -> dict:
    uses, workspace = npm_uses()
    own = set(workspace)
    entries = [entry_npm(n, u) for n, u in sorted(uses.items()) if n not in own or n in VENDORED]
    versions = lock_versions()
    entries += [entry_cargo(n, u, versions) for n, u in sorted(cargo_uses().items())]
    for e in entries:
        e['status'] = '查到' if e['owner'] else '未知'
    old = json.loads(DATA.read_text(encoding='utf-8')) if DATA.exists() else {}
    return {
        'schema': 1,
        'base': old.get('base', ''),
        'workspace_packages': workspace,
        'entries': sorted(entries, key=lambda e: (e['ecosystem'], e['name'])),
    }


def check(data: dict) -> list[str]:
    errors: list[str] = []
    uses, workspace = npm_uses()
    own = set(workspace)
    if data.get('schema') != 1:
        errors.append(f'schema 不是 1：{data.get("schema")!r}')
    if sorted(data.get('workspace_packages', [])) != workspace:
        errors.append('workspace_packages 跟 harness/{apps,packages,vendor}/*/package.json 的 name 對不上（含 web/package.json）')
    want = {('npm', n): u for n, u in uses.items() if n not in own or n in VENDORED}
    want |= {('cargo', n): u for n, u in cargo_uses().items()}
    have: dict[tuple[str, str], dict] = {}
    for e in data.get('entries', []):
        key = (e.get('ecosystem'), e.get('name'))
        if key in have:
            errors.append(f'{key} 重複')
        have[key] = e
    for key in sorted(want.keys() - have.keys()):
        errors.append(f'漏了直接相依 {key}')
    for key in sorted(have.keys() - want.keys()):
        errors.append(f'清單有、manifest 沒有：{key}')
    for key in sorted(want.keys() & have.keys()):
        e = have[key]
        key_uses = sorted(want[key], key=lambda u: (u['manifest'], u['section']))
        if sorted(e.get('uses', []), key=lambda u: (u['manifest'], u['section'])) != key_uses:
            errors.append(f'{key} 的 uses 跟 manifest 不同')
        if e.get('ships') != is_shipping(key[0], want[key]):
            errors.append(f'{key} 的 ships 判錯')
        if e.get('status') == '查到':
            if not e.get('owner') or not e.get('owner_source'):
                errors.append(f'{key} 標「查到」但沒有 owner 或 owner_source')
        elif e.get('status') == '未知':
            if e.get('owner') is not None:
                errors.append(f'{key} 標「未知」卻有 owner')
        else:
            errors.append(f'{key} 的 status 要是「查到」或「未知」：{e.get("status")!r}')
    return errors


def render(data: dict) -> dict[str, str]:
    entries = data['entries']

    def table(rows: list[dict]) -> str:
        lines = [TABLE_HEAD]
        for e in rows:
            author = (e['author'] or '—').replace('|', '/')
            lines.append(f"| `{e['name']}` | {e['version'] or '—'} | {e['license'] or '—'} | {e['owner']} | {author} |")
        return '\n'.join(lines)

    ship = [e for e in entries if e['ecosystem'] == 'npm' and e['kind'] == 'external' and e['ships']]
    dev = [e for e in entries if e['ecosystem'] == 'npm' and not e['ships']]
    vendored = [e for e in entries if e['kind'] == 'vendored-copy']
    rust = [e for e in entries if e['ecosystem'] == 'cargo']
    counts = (
        f'數字：npm 出貨且非 `@nexus/*` 的外部套件 {len(ship)} 個；只在開發用的 {len(dev)} 個；'
        f'vendor 進來的 `@nexus/cordis*` {len(vendored)} 個；Rust {len(rust)} 個；`direct-deps.json` 共 {len(entries)} 列。'
    )
    return {'counts': counts, 'npm-ship': table(ship), 'vendored': table(vendored), 'rust': table(rust), 'dev': table(dev)}


def marker_block(name: str) -> re.Pattern[str]:
    return re.compile(rf'(<!-- direct-deps:{name}:begin -->\n)(.*?)(\n<!-- direct-deps:{name}:end -->)', re.S)


def readme_errors(data: dict, text: str) -> list[str]:
    errors = []
    for name, body in render(data).items():
        m = marker_block(name).search(text)
        if not m:
            errors.append(f'README 缺 direct-deps:{name} 這一塊')
        elif m.group(2) != body:
            errors.append(f'README 的 direct-deps:{name} 跟 direct-deps.json 不同，跑 --write')
    return errors


def sync_readme(data: dict, text: str) -> str:
    for name, body in render(data).items():
        text = marker_block(name).sub(lambda m: m.group(1) + body + m.group(3), text)
    return text


def main(argv: list[str]) -> int:
    if argv == ['--write']:
        data = build()
        DATA.parent.mkdir(parents=True, exist_ok=True)
        DATA.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        README.write_text(sync_readme(data, README.read_text(encoding='utf-8')), encoding='utf-8')
        print(f'寫了 {len(data["entries"])} 列到 {DATA.relative_to(ROOT)}')
        return 0
    if argv == ['--check']:
        data = json.loads(DATA.read_text(encoding='utf-8'))
        errors = check(data) + readme_errors(data, README.read_text(encoding='utf-8'))
        for line in errors:
            print(line)
        if not errors:
            print('直接相依清單與 manifest 對得上')
        return 1 if errors else 0
    print(__doc__)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
