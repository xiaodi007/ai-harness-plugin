#!/usr/bin/env node
// 地基检查：仓库有没有接入方法论（.harness.json）、地基缺不缺、熵有没有超预算。只报警，不拦会话。
// SessionStart 调用 foundationWarnings()；--self-test 自测。
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync, statSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { cardStatus, exemption } from './card-check.mjs';
import { sectionTable, readInvariants, readBaseline, tableProblems, SYSTEM_FILE } from './invariants.mjs';
import { lockStats } from './test-lock.mjs';
import { DEFAULT_CARD_DIR, resolveProject } from './project-scope.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const DEFAULTS = { cardDir: DEFAULT_CARD_DIR, decisionsFile: 'DECISIONS.md', budgets: { agentsLines: 200, decisionsKB: 100, activeCards: 12, cardKB: 30 } };
const CARD_HEAD = 4096;

const gitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_OPTIONAL_LOCKS: '0' });
const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv(), maxBuffer: 64 * 1024 * 1024 });

// 有代码 = git 跟踪的文件里有非 Markdown、非点文件的；纯文档仓（资料目录）不算项目。
function hasCode(root) {
  const result = git(root, ['ls-files', '-z', '--', '.']);
  if (result.status !== 0) return false;
  return result.stdout.split('\0').some((path) => path && isCodePath(path));
}
const isCodePath = (path) => !/\.(md|markdown|txt)$/i.test(path) && !path.split('/').pop().startsWith('.');

function readHead(path, limit = CARD_HEAD) {
  const text = readFileSync(path, 'utf8');
  return text.length > limit ? text.slice(0, limit) : text;
}

// 返回要报给维护者的告警行（可能为空）。非 Git 且未接入、optOut 不报。
export function foundationWarnings(cwd, now = new Date(), project = resolveProject(cwd)) {
  const { root, gitRoot, config, cards } = project;
  if (project.status === 'unconfigured') {
    return gitRoot && hasCode(root) ? ['本仓未接入方法论：运行 /harness:init（不打算接入就建 .harness.json 写 {"optOut": true}）'] : [];
  }
  if (project.status === 'invalid') return [project.issue];
  if (project.status === 'opt-out') return [];
  if (config.checks?.foundation === 'off') return [];
  const budgets = { ...DEFAULTS.budgets, ...(config.budgets ?? {}) };
  const cardDir = cards.dir;
  const decisionsFile = config.decisionsFile || DEFAULTS.decisionsFile;
  const warnings = [];
  const missing = ['AGENTS.md', decisionsFile].filter((path) => !existsSync(resolve(root, path)));
  if (cards.status === 'missing') missing.push(cardDir);
  if (cards.status === 'invalid') warnings.push(cards.issue);
  if (missing.length) warnings.push(`地基缺：${missing.join('、')}（/harness:init 补齐）`);
  const over = [];
  try {
    const lines = readFileSync(resolve(root, 'AGENTS.md'), 'utf8').split('\n').length;
    if (lines > budgets.agentsLines) over.push(`AGENTS.md ${lines} 行 / ${budgets.agentsLines}`);
  } catch { /* 缺文件已在上面报。 */ }
  try {
    const kb = Math.round(statSync(resolve(root, decisionsFile)).size / 1024);
    if (kb > budgets.decisionsKB) over.push(`DECISIONS ${kb}KB / ${budgets.decisionsKB}KB`);
  } catch { /* 同上。 */ }
  let names = [];
  if (cards.status === 'ready') {
    try { names = readdirSync(resolve(root, cardDir)).filter((name) => name.endsWith('.md') && name !== 'README.md' && !name.startsWith('_')); } catch { /* 同上。 */ }
  }
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  let active = 0;
  let exempt = 0;
  const archivable = [];
  const big = [];
  for (const name of names) {
    const path = resolve(root, cardDir, name);
    let stat;
    try { stat = statSync(path); if (!stat.isFile()) continue; } catch { continue; }
    const status = cardStatus(readHead(path));
    if (status === 'active' || status === 'waiting') active++;
    const dated = name.match(/^(\d{4}-\d{2})-\d{2}-/);
    if ((status === 'done' || status === 'dropped') && dated && dated[1] < month) archivable.push(name);
    if (stat.size > budgets.cardKB * 1024) big.push(name);
    try { if (exemption(readFileSync(path, 'utf8'))) exempt++; } catch { /* 读不了不计。 */ }
  }
  if (active > budgets.activeCards) over.push(`进行中的卡 ${active} 张 / ${budgets.activeCards}`);
  if (over.length) warnings.push(`熵超预算：${over.join('；')}`);
  if (archivable.length) warnings.push(`有 ${archivable.length} 张上月及更早的 done/dropped 卡可归档到 ${cardDir}/archive/`);
  if (big.length) warnings.push(`${big.length} 张卡超过 ${budgets.cardKB}KB，拆卡或把结论回写事实源：${big.slice(0, 3).join('、')}${big.length > 3 ? ' 等' : ''}`);
  if (exempt) warnings.push(`交付校验豁免 ${exempt} 张卡`);
  const lock = lockStats(root, now.getTime());
  if (lock.waived) warnings.push(`测试锁近 7 天按「改测试」放行 ${lock.waived} 次`);
  if (lock.warned) warnings.push(`测试锁（warn）近 7 天有 ${lock.warned} 次改了锁定的测试，没拦`);
  warnings.push(...systemWarnings(root));
  return warnings;
}

const MAP_STALE_FILES = 30;
// 地图路径单元格：反引号或逗号、顿号、空格分隔的多个路径。
const mapPaths = (cell) => cell.replace(/`/g, '').split(/[,，、\s]+/).map((p) => p.trim().replace(/\/+$/, '')).filter((p) => p && p !== '—' && !p.startsWith('<'));

// 系统地图过期与不变量表健康；只对有代码的已接入仓报。
export function systemWarnings(root) {
  let text;
  try { text = readFileSync(resolve(root, SYSTEM_FILE), 'utf8'); } catch { return []; }
  if (!hasCode(root)) return [];
  const out = [];
  const rows = sectionTable(text, '系统地图');
  if (!rows.length) out.push('系统地图还没写（/harness:map 起草）');
  else {
    const paths = rows.flatMap((row) => mapPaths(row['路径'] ?? ''));
    const missing = paths.filter((path) => !existsSync(resolve(root, path)));
    if (missing.length) out.push(`地图里的路径不存在：${missing.slice(0, 4).join('、')}${missing.length > 4 ? ' 等' : ''}`);
    const listed = git(root, ['ls-files', '-z', '--', '.']);
    const tops = new Set(listed.status === 0 ? listed.stdout.split('\0').filter((file) => file.includes('/')).map((file) => file.split('/')[0]) : []);
    const uncovered = [...tops].filter((dir) => !dir.startsWith('.') && !/^(docs?|tests?|__tests__|node_modules|dist|build)$/i.test(dir))
      .filter((dir) => !paths.some((path) => path === dir || path.startsWith(`${dir}/`) || dir.startsWith(`${path}/`))).sort();
    if (uncovered.length) out.push(`地图没登记的顶层目录：${uncovered.slice(0, 5).join('、')}${uncovered.length > 5 ? ' 等' : ''}`);
    const sha = text.match(/^最后核对\s*[:：]\s*([0-9a-f]{7,40})\b/m)?.[1];
    if (sha) {
      const diff = git(root, ['diff', '-z', '--name-only', '--relative', sha, 'HEAD', '--', '.']);
      if (diff.status !== 0) out.push(`地图「最后核对」的提交 ${sha} 找不到`);
      else {
        // 地图管代码结构：任务卡、文档的改动不算。
        const changed = diff.stdout.split('\0').filter((path) => path && isCodePath(path)).length;
        if (changed >= MAP_STALE_FILES) out.push(`地图核对（${sha.slice(0, 7)}）以来改了 ${changed} 个代码文件，可能过期`);
      }
    } else out.push('地图没写「最后核对：提交号」');
  }
  const invariants = readInvariants(root);
  const broken = tableProblems(root, invariants);
  if (broken.length) out.push(`不变量表：${broken.slice(0, 2).join('；')}${broken.length > 2 ? ` 等 ${broken.length} 处` : ''}`);
  const baseline = readBaseline(root);
  const noBase = invariants.filter((row) => row['指纹'] && !(row.ID in baseline)).map((row) => row.ID);
  if (noBase.length) out.push(`${noBase.length} 条不变量还没记基线：${noBase.slice(0, 4).join('、')}（invariants.mjs baseline）`);
  return out;
}

function selfTest() {
  const tmp = mkdtempSync(resolve(ROOT, '.harness-地基测试-'));
  let count = 0;
  const check = (name, test) => { test(); count++; console.log(`  ✓ ${name}`); };
  const repo = (name) => {
    const dir = resolve(tmp, name);
    mkdirSync(dir, { recursive: true });
    assert.equal(git(dir, ['init', '-q']).status, 0);
    return dir;
  };
  const track = (dir, path, text) => {
    mkdirSync(dirname(resolve(dir, path)), { recursive: true });
    writeFileSync(resolve(dir, path), text);
    assert.equal(git(dir, ['add', '--', path]).status, 0);
  };
  const card = (status) => `# 卡\n\n- 状态：${status}\n`;
  try {
    check('非 git 目录不报', () => {
      // 临时目录在本工作树里，git 会认到外层仓；用文件系统根代表真正的非 git 目录。
      assert.deepEqual(foundationWarnings('/'), []);
    });
    check('有代码没接入：报未接入', () => {
      const dir = repo('code');
      track(dir, 'src/a.py', 'x = 1\n');
      assert.match(foundationWarnings(dir).join('\n'), /本仓未接入方法论/);
    });
    check('纯文档仓没接入：不报', () => {
      const dir = repo('docs-only');
      track(dir, 'notes.md', '# 笔记\n');
      track(dir, '.gitignore', 'x\n');
      assert.deepEqual(foundationWarnings(dir), []);
    });
    check('optOut 与 foundation:off 不报', () => {
      const dir = repo('opt');
      track(dir, 'src/a.py', 'x = 1\n');
      writeFileSync(resolve(dir, '.harness.json'), '{"optOut": true}');
      assert.deepEqual(foundationWarnings(dir), []);
      writeFileSync(resolve(dir, '.harness.json'), '{"checks": {"foundation": "off"}}');
      assert.deepEqual(foundationWarnings(dir), []);
    });
    check('坏 .harness.json 报读不了', () => {
      const dir = repo('broken');
      writeFileSync(resolve(dir, '.harness.json'), '{bad');
      assert.match(foundationWarnings(dir)[0], /读不了/);
    });
    check('接入但缺文件：报地基缺，列全', () => {
      const dir = repo('missing');
      writeFileSync(resolve(dir, '.harness.json'), '{}');
      assert.match(foundationWarnings(dir)[0], /地基缺：AGENTS\.md、DECISIONS\.md、docs\/tasks/);
    });
    check('decisionsFile 指到别处：按配置的路径查缺与体积，不再要根目录 DECISIONS.md', () => {
      const dir = repo('decisions-elsewhere');
      writeFileSync(resolve(dir, '.harness.json'), JSON.stringify({ decisionsFile: 'docs/DECISIONS.md', budgets: { decisionsKB: 1 } }));
      writeFileSync(resolve(dir, 'AGENTS.md'), 'a\n');
      mkdirSync(resolve(dir, 'docs/tasks'), { recursive: true });
      assert.match(foundationWarnings(dir).join('\n'), /地基缺：docs\/DECISIONS\.md（/);
      writeFileSync(resolve(dir, 'docs/DECISIONS.md'), 'y'.repeat(3000));
      const line = foundationWarnings(dir).join('\n');
      assert.doesNotMatch(line, /地基缺/); assert.match(line, /DECISIONS 3KB \/ 1KB/);
    });
    const full = repo('full');
    writeFileSync(resolve(full, '.harness.json'), JSON.stringify({ budgets: { agentsLines: 5, decisionsKB: 1, activeCards: 2, cardKB: 1 } }));
    writeFileSync(resolve(full, 'AGENTS.md'), 'a\nb\n');
    writeFileSync(resolve(full, 'DECISIONS.md'), 'd\n');
    mkdirSync(resolve(full, 'docs/tasks'), { recursive: true });
    check('地基齐、未超预算：不报', () => assert.deepEqual(foundationWarnings(full), []));
    check('AGENTS 行数、DECISIONS 体积、进行中卡数超预算', () => {
      writeFileSync(resolve(full, 'AGENTS.md'), 'x\n'.repeat(10));
      writeFileSync(resolve(full, 'DECISIONS.md'), 'y'.repeat(3000));
      for (const name of ['2026-11-01-a.md', '2026-11-02-b.md', '2026-11-03-c.md']) writeFileSync(resolve(full, 'docs/tasks', name), card('active'));
      const line = foundationWarnings(full, new Date(2026, 10, 8)).join('\n');
      assert.match(line, /熵超预算：AGENTS\.md 11 行 \/ 5；DECISIONS 3KB \/ 1KB；进行中的卡 3 张 \/ 2/);
    });
    check('模板、README、done 卡不算进行中', () => {
      writeFileSync(resolve(full, 'docs/tasks/2026-11-03-c.md'), card('done'));
      writeFileSync(resolve(full, 'docs/tasks/_模板.md'), card('active'));
      writeFileSync(resolve(full, 'docs/tasks/README.md'), card('active'));
      assert.doesNotMatch(foundationWarnings(full, new Date(2026, 10, 8)).join('\n'), /进行中的卡/);
    });
    check('上月 done/dropped 提示归档，本月与 active 不提示', () => {
      writeFileSync(resolve(full, 'docs/tasks/2026-10-30-old.md'), card('dropped'));
      writeFileSync(resolve(full, 'docs/tasks/2026-10-31-live.md'), card('waiting'));
      const line = foundationWarnings(full, new Date(2026, 10, 8)).join('\n');
      assert.match(line, /有 1 张上月及更早的 done\/dropped 卡可归档/);
    });
    check('大卡与豁免计数', () => {
      writeFileSync(resolve(full, 'docs/tasks/2026-11-05-big.md'), card('active') + 'z'.repeat(2000));
      writeFileSync(resolve(full, 'docs/tasks/2026-11-06-ex.md'), card('done') + '\n校验豁免：演示\n');
      const line = foundationWarnings(full, new Date(2026, 10, 8)).join('\n');
      assert.match(line, /1 张卡超过 1KB/); assert.match(line, /交付校验豁免 1 张卡/);
    });
    check('测试锁：近 7 天放行与 warn 命中各自计数，拦下的和更早的不报', () => {
      const at = (day, action) => JSON.stringify({ at: new Date(2026, 10, day, 12).toISOString(), action });
      mkdirSync(resolve(full, '.harness'), { recursive: true });
      writeFileSync(resolve(full, '.harness/test-lock.jsonl'), [at(7, 'waived'), at(6, 'waived'), at(7, 'warned'), at(7, 'blocked'), at(0, 'waived')].join('\n') + '\n');
      const line = foundationWarnings(full, new Date(2026, 10, 8)).join('\n');
      assert.match(line, /测试锁近 7 天按「改测试」放行 2 次/); assert.match(line, /测试锁（warn）近 7 天有 1 次/);
      rmSync(resolve(full, '.harness/test-lock.jsonl'));
      assert.doesNotMatch(foundationWarnings(full, new Date(2026, 10, 8)).join('\n'), /测试锁/);
    });
    const sys = repo('system');
    const commit = (msg) => { assert.equal(git(sys, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg]).status, 0); return git(sys, ['rev-parse', 'HEAD']).stdout.trim(); };
    track(sys, 'server/app.py', 'def stage(o):\n    return o.status == "voided"\n');
    track(sys, 'web/page.tsx', 'x\n');
    track(sys, 'docs/a.md', 'x\n');
    writeFileSync(resolve(sys, '.harness.json'), '{}');
    writeFileSync(resolve(sys, 'AGENTS.md'), 'a\n'); writeFileSync(resolve(sys, 'DECISIONS.md'), 'd\n');
    mkdirSync(resolve(sys, 'docs/tasks'), { recursive: true });
    const head = commit('init');
    const system = (mapRows, extra = '', invRows = []) => writeFileSync(resolve(sys, SYSTEM_FILE), ['## 不变量', '', '| ID | 业务含义 | 权威实现 | 指纹 | 消费者怎么查 | 联动测试 | 例外与到期 |', '|---|---|---|---|---|---|---|', ...invRows, '', '## 系统地图', '', extra, '', '| 模块 | 路径 | 职责 | 决定者 | 外部依赖 |', '|---|---|---|---|---|', ...mapRows, ''].join('\n'));
    check('没有 SYSTEM.md 不报地图', () => assert.doesNotMatch(foundationWarnings(sys).join('\n'), /地图/));
    check('纯文档仓接入了也不报地图', () => {
      const docs = repo('docs-linked');
      track(docs, 'notes.md', '# x\n');
      writeFileSync(resolve(docs, '.harness.json'), '{}');
      writeFileSync(resolve(docs, 'AGENTS.md'), 'a\n'); writeFileSync(resolve(docs, 'DECISIONS.md'), 'd\n');
      mkdirSync(resolve(docs, 'docs/tasks'), { recursive: true });
      writeFileSync(resolve(docs, SYSTEM_FILE), '## 系统地图\n');
      assert.deepEqual(foundationWarnings(docs), []);
    });
    check('地图空：提示起草', () => {
      system([], `最后核对：${head}`);
      assert.match(foundationWarnings(sys).join('\n'), /系统地图还没写/);
    });
    check('地图齐全且新：不报', () => {
      system(['| 服务 | `server/` | 业务 | — | — |', '| 前端 | web | 页面 | — | — |'], `最后核对：${head}`);
      assert.deepEqual(foundationWarnings(sys), []);
    });
    check('路径不存在、顶层目录没登记、没写最后核对', () => {
      system(['| 服务 | `server/`、`worker/` | 业务 | — | — |']);
      const line = foundationWarnings(sys).join('\n');
      assert.match(line, /地图里的路径不存在：worker/); assert.match(line, /地图没登记的顶层目录：web/); assert.match(line, /没写「最后核对/);
      assert.doesNotMatch(line, /没登记的顶层目录：.*docs/);
    });
    check('核对以来只改了文档：不算地图过期', () => {
      // 中文文件名：git 默认会把路径转义加引号，结尾不再是 .md。
      for (let i = 0; i < 40; i++) track(sys, `docs/任务/2026-11-01-卡${i}.md`, `# ${i}\n`);
      commit('docs only');
      system(['| 服务 | server | 业务 | — | — |', '| 前端 | web | 页面 | — | — |'], `最后核对：${head}`);
      assert.doesNotMatch(foundationWarnings(sys).join('\n'), /可能过期/);
    });
    check('核对以来改动过多、提交号找不到', () => {
      for (let i = 0; i < 30; i++) track(sys, `server/m${i}.py`, `x = ${i}\n`);
      commit('many');
      system(['| 服务 | server | 业务 | — | — |', '| 前端 | web | 页面 | — | — |'], `最后核对：${head}`);
      assert.match(foundationWarnings(sys).join('\n'), /以来改了 30 个代码文件，可能过期/);
      system(['| 服务 | server | 业务 | — | — |', '| 前端 | web | 页面 | — | — |'], '最后核对：deadbeef');
      assert.match(foundationWarnings(sys).join('\n'), /deadbeef 找不到/);
    });
    check('子项目地图只统计配置根，并计入跨边界移入和移出', () => {
      const mono = repo('map-monorepo');
      const alphaPath = 'apps/甲 项目';
      const betaPath = 'apps/beta';
      const alpha = resolve(mono, alphaPath);
      const save = (message) => assert.equal(git(mono, [
        '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', message,
      ]).status, 0);
      track(mono, alphaPath + '/.harness.json', '{}');
      track(mono, alphaPath + '/src/inner/main.js', '// alpha\n');
      track(mono, alphaPath + '/src/inner/to-beta.js', '// moved out\n');
      track(mono, betaPath + '/src/to-alpha.js', '// moved in\n');
      save('initial projects');
      const baseline = git(mono, ['rev-parse', 'HEAD']).stdout.trim();
      const map = (path) => [
        '## 系统地图', '', '最后核对：' + baseline, '',
        '| 模块 | 路径 | 职责 | 决定者 | 外部依赖 |', '| --- | --- | --- | --- | --- |',
        '| 源码 | ' + path + ' | 业务 | — | — |', '',
      ].join('\n');
      track(mono, alphaPath + '/' + SYSTEM_FILE, map('src/inner'));
      track(mono, SYSTEM_FILE, map('apps'));
      for (let i = 0; i < 35; i++) track(mono, betaPath + '/src/b' + i + '.js', '// beta\n');
      save('sibling files and maps');
      assert.deepEqual(systemWarnings(alpha), []);
      assert.match(systemWarnings(mono).join('\n'), /以来改了 35 个代码文件，可能过期/);

      track(mono, alphaPath + '/docs/仅文档.md', '# docs\n');
      for (let i = 0; i < 29; i++) track(mono, alphaPath + '/src/inner/业务 ' + i + '.js', '// alpha\n');
      save('29 local code files and docs');
      assert.deepEqual(systemWarnings(alpha), []);

      assert.equal(git(mono, ['mv', '--', alphaPath + '/src/inner/to-beta.js', betaPath + '/src/from-alpha.js']).status, 0);
      save('move out of alpha');
      assert.match(systemWarnings(alpha).join('\n'), /以来改了 30 个代码文件，可能过期/);
      assert.equal(git(mono, ['mv', '--', betaPath + '/src/to-alpha.js', alphaPath + '/src/inner/from-beta.js']).status, 0);
      save('move into alpha');
      assert.match(systemWarnings(alpha).join('\n'), /以来改了 31 个代码文件，可能过期/);
    });
    check('不变量表有问题、没记基线都报', () => {
      const now = git(sys, ['rev-parse', 'HEAD']).stdout.trim();
      system(['| 服务 | server | 业务 | — | — |', '| 前端 | web | 页面 | — | — |'], `最后核对：${now}`, ['| INV-01 | 作废 | server/app.py#stage | `voided` | — | — | — |', '| INV-02 | 坏 | server/none.py#f | — | — | — | — |']);
      const line = foundationWarnings(sys).join('\n');
      assert.match(line, /不变量表：INV-02：权威实现 server\/none\.py 不存在/); assert.match(line, /1 条不变量还没记基线：INV-01/);
    });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  console.log(`地基检查自测：${count} 项通过`);
}

const self = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (self && process.argv.includes('--self-test')) selfTest();
else if (self) console.log(foundationWarnings(process.cwd()).join('\n') || '地基正常');
