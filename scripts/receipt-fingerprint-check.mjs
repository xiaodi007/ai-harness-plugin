import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sampleWorktree } from '../plugins/harness/scripts/receipt-fingerprint.mjs';
import { resolveProject } from '../plugins/harness/scripts/project-scope.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scripts = resolve(root, 'plugins/harness/scripts');
const tmp = realpathSync(mkdtempSync(resolve(process.env.TMPDIR ?? root, '.harness-工作树契约-')));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', TMPDIR: tmp,
};
const execute = (cwd, bin, args, input) => {
  const outcome = spawnSync(bin, args, { cwd, env, input, encoding: 'utf8', timeout: 15_000 });
  assert.ifError(outcome.error);
  return outcome;
};
const git = (cwd, args, input) => {
  const out = execute(cwd, 'git', args, input);
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
};
const cli = (cwd, script, args, input) => execute(cwd, process.execPath, [resolve(scripts, script), ...args], input);
function write(project, path, value) {
  const file = resolve(project, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
}
function initialize(name, objectFormat = 'sha1') {
  const project = resolve(tmp, name);
  mkdirSync(project);
  git(project, ['init', '-q', '--object-format=' + objectFormat]);
  git(project, ['config', 'user.name', 'Fixture']);
  git(project, ['config', 'user.email', 'fixture@example.test']);
  git(project, ['config', 'commit.gpgsign', 'false']);
  git(project, ['config', 'core.autocrlf', 'false']);
  write(project, '.harness.json', JSON.stringify({ checks: { redGreen: 'off' } }));
  return project;
}
function sample(project) {
  const result = sampleWorktree(resolveProject(project));
  assert.equal(result.reason, undefined);
  assert.match(result.digest, /^[0-9a-f]{64}$/);
  return result;
}
function sampleAt(project, time, previous) {
  const scope = resolveProject(project);
  const now = Date.now;
  Date.now = () => time;
  try {
    const result = sampleWorktree(scope, previous);
    assert.equal(result.reason, undefined);
    return result;
  }
  finally { Date.now = now; }
}
function run(project, script = 'exit 0', expectedExit = 0) {
  const result = cli(project, 'receipt.mjs', ['--', 'sh', '-c', script]);
  assert.equal(result.status, expectedExit, result.stderr || result.stdout);
  const id = result.stdout.match(/^回执 (R-\S+):/m)?.[1];
  assert.ok(id, result.stdout);
  return JSON.parse(readFileSync(resolve(project, '.harness/receipts', id + '.json'), 'utf8'));
}
const citation = (id) => `# Fixture

- 状态：done

## 契约
- 验收剧本：核对当时有效的源码
- 改什么：采样范围
- 保住什么：既有退出契约

## 影响面与同类扫描
- 同类出口：手动校验与 Stop 钩子
- 依赖方回扫：任务卡引用的旧版回执
- 判定：根因修复

## 证据
- [已验证] 回执 ${id}

## 类别债
无

## 简报
- 行为变化：回执有绑定
- 决定者：实际工作树
- 保住：历史命令结果
- 证据：前后采样
- 风险：未纳入路径

## 交接
- 别重做：不以 HEAD 代替内容
`;
const card = 'docs/tasks/check.md';
const cite = (project, receipt) => write(project, card, citation(receipt.id));
function manual(project, expectedExit = 0) {
  const result = cli(project, 'card-check.mjs', [card]);
  assert.equal(result.status, expectedExit, result.stderr || result.stdout);
  return result.stdout;
}
let stopSession = 0;
function stop(project) {
  const result = cli(tmp, 'card-check.mjs', ['--stop'], JSON.stringify({ cwd: project, session_id: 'fingerprint-' + ++stopSession }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout ? JSON.parse(result.stdout) : null;
}

try {
  const repo = initialize('repo');
  const original = 'first old\n\n\nlast old\n';
  const fixed = 'first fixed\n\n\nlast fixed\n';
  write(repo, 'source.txt', original);
  write(repo, '.gitignore', 'ignored/\n');
  write(repo, 'docs/tasks/fixture.md', '# 内容供测试读取\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'initial']);

  write(repo, 'source.txt', fixed);
  write(repo, '中文\t带换行\n.js', 'fixture\n');
  const tested = run(repo, 'grep -q "last fixed" source.txt');
  assert.equal(tested.binding.status, 'stable');
  assert.ok(Number.isInteger(tested.binding.fingerprintMs) && tested.binding.fingerprintMs >= 0);
  const partial = git(repo, ['hash-object', '-w', '--stdin'], 'first fixed\n\n\nlast old\n');
  git(repo, ['update-index', '--cacheinfo', `100644,${partial},source.txt`]);
  assert.equal(sample(repo).digest, tested.binding.after);
  git(repo, ['add', '.']);
  assert.equal(sample(repo).digest, tested.binding.after);
  git(repo, ['commit', '-qm', 'fixed']);
  assert.equal(sample(repo).digest, tested.binding.after);
  cite(repo, tested);
  write(repo, 'docs/tasks/archive/completed.md', citation(tested.id));
  write(repo, 'ignored/output.txt', 'excluded via Git');
  assert.doesNotMatch(manual(repo), /⚠/);
  assert.equal(stop(repo), null);

  write(repo, 'source.txt', original);
  assert.match(manual(repo), /⚠.*回执已过期/);
  const stale = stop(repo);
  assert.equal(stale.decision, undefined);
  assert.match(stale.systemMessage, /回执已过期/);
  const linked = resolve(tmp, 'linked');
  git(repo, ['worktree', 'add', '-q', '--detach', linked]);
  cite(linked, tested);
  assert.match(manual(linked, 1), /找不到回执.*当前工作树本地/);
  assert.match(stop(linked).reason, /找不到回执.*当前工作树本地/);
  console.log('  ✓ 暂存、部分暂存、提交和补录任务卡的等价性，源码恢复与另一工作树分开诊断');

  write(repo, 'source.txt', fixed);
  const report = run(repo, 'mkdir -p out && echo report > out/report.json');
  assert.equal(report.binding.status, 'changed');
  assert.deepEqual(report.binding.paths, ['out/report.json']);
  cite(repo, report);
  assert.match(manual(repo), /运行期间输入变化.*out\/report.json/);
  assert.match(stop(repo).systemMessage, /运行期间输入变化/);
  write(repo, '.harness.json', JSON.stringify({ checks: { redGreen: 'off' }, receiptScope: { exclude: ['out/report.json'] } }));
  const onlyReport = run(repo, 'echo another > out/report.json');
  assert.equal(onlyReport.binding.status, 'stable');
  const actualInput = run(repo, 'echo input >> docs/tasks/fixture.md; for i in 1 2 3 4 5 6; do echo new > "out/input-$i"; done');
  assert.equal(actualInput.binding.status, 'changed');
  assert.equal(actualInput.binding.paths.length, 5);
  assert.equal(actualInput.binding.more, 2);
  assert.equal(actualInput.binding.paths[0], 'docs/tasks/fixture.md');
  assert.ok(!actualInput.binding.paths.includes('out/report.json'));
  const current = sample(repo).digest;
  rmSync(resolve(repo, 'source.txt'));
  const removed = sample(repo).digest;
  assert.notEqual(current, removed);
  git(repo, ['add', '-u', 'source.txt']);
  assert.equal(sample(repo).digest, removed);
  console.log('  ✓ 运行期间输入变化、五条上限、精确排除和删除稳定性');

  cite(repo, onlyReport);
  write(repo, '.harness.json', JSON.stringify({ checks: { redGreen: 'off' }, receiptScope: { exclude: ['out/input-1'] } }));
  assert.match(manual(repo), /不可比.*范围或排除配置不同/);
  const path = `.harness/receipts/${onlyReport.id}.json`;
  write(repo, path, JSON.stringify({ ...onlyReport, binding: { ...onlyReport.binding, version: 999 } }));
  assert.match(manual(repo), /不可比.*版本不同/);
  const { binding, ...legacy } = onlyReport;
  write(repo, path, JSON.stringify(legacy));
  assert.match(manual(repo), /历史回执未绑定/);
  write(repo, '.harness.json', '{"checks":{"redGreen":"off","receipts":"off"}}');
  assert.doesNotMatch(manual(repo), /⚠/);
  assert.equal(stop(repo), null);
  assert.match(sampleWorktree({ gitRoot: null }).reason, /无 Git 工作树/);
  write(repo, '.harness.json', '{"receiptScope":{"exclude":["../outside"]}}');
  const unavailable = run(repo, 'exit 7', 7);
  assert.equal(unavailable.exit, 7);
  assert.equal(unavailable.binding.status, 'unavailable');
  assert.match(unavailable.binding.reason, /exclude/);
  console.log('  ✓ 旧回执、范围版本与排除变更、无 Git、保留退出码与 off');

  const converted = initialize('converted', 'sha256');
  const marker = resolve(tmp, 'filter-invoked');
  git(converted, ['config', 'filter.swap.clean', `touch "${marker}"; tr A a`]);
  write(converted, '.gitattributes', 'line.txt text eol=crlf\nfiltered.txt filter=swap\n');
  write(converted, 'line.txt', 'one\r\ntwo\r\n');
  write(converted, 'filtered.txt', 'AAA\n');
  const raw = sample(converted).digest;
  git(converted, ['add', '.']);
  assert.ok(existsSync(marker));
  git(converted, ['commit', '-qm', 'normalize']);
  rmSync(marker, { force: true });
  assert.equal(sample(converted).digest, raw);
  write(converted, 'line.txt', 'one\ntwo\n');
  assert.notEqual(sample(converted).digest, raw);
  write(converted, 'line.txt', 'one\r\ntwo\r\n');
  write(converted, 'filtered.txt', 'aaa\n');
  assert.notEqual(sample(converted).digest, raw);
  assert.ok(!existsSync(marker), '采样不得运行配置的 clean 过滤器');
  write(converted, '.gitattributes', '');
  const attrRemoved = sample(converted).digest;
  write(converted, 'line.txt', 'one\ntwo\n');
  assert.notEqual(sample(converted).digest, attrRemoved, '转换规则移除后仍须区分大小已变化的 CRLF');
  console.log('  ✓ SHA-256 对象、CRLF 与过滤器保存磁盘身份，采样不执行过滤器');

  const special = initialize('special');
  write(special, 'script', '#!/bin/sh\nexit 0\n');
  write(special, 'target', 'content\n');
  symlinkSync('target', resolve(special, 'link'));
  git(special, ['add', '.']);
  git(special, ['commit', '-qm', 'special files']);
  const regular = sample(special).digest;
  chmodSync(resolve(special, 'script'), 0o755);
  assert.notEqual(sample(special).digest, regular);
  chmodSync(resolve(special, 'script'), 0o644);
  rmSync(resolve(special, 'link'));
  symlinkSync('missing', resolve(special, 'link'));
  assert.notEqual(sample(special).digest, regular);
  rmSync(resolve(special, 'link'));
  symlinkSync('target', resolve(special, 'link'));
  git(special, ['update-index', '--assume-unchanged', 'target']);
  write(special, 'target', 'changed\n');
  assert.notEqual(sample(special).digest, regular);
  git(special, ['update-index', '--no-assume-unchanged', 'target']);
  git(special, ['update-index', '--skip-worktree', 'target']);
  write(special, 'target', 'content\n');
  assert.equal(sample(special).digest, regular);
  rmSync(resolve(special, 'target'));
  assert.notEqual(sample(special).digest, regular);
  const head = git(special, ['rev-parse', 'HEAD']);
  git(special, ['update-index', '--add', '--cacheinfo', `160000,${head},vendor/module`]);
  const submodule = run(special);
  assert.equal(submodule.binding.status, 'unavailable');
  assert.match(submodule.binding.reason, /子模块/);
  git(special, ['update-index', '--force-remove', 'vendor/module']);
  const blob = git(special, ['rev-parse', 'HEAD:script']);
  git(special, ['update-index', '--index-info'], `0 ${'0'.repeat(40)}\tscript\n100644 ${blob} 1\tscript\n100644 ${blob} 2\tscript\n`);
  assert.match(run(special).binding.reason, /未合并/);
  console.log('  ✓ 执行位、符号链接、特殊索引标记、子模块和冲突索引');

  const review = initialize('review');
  const fenced = 'docs/tasks/fenced-fixture.md';
  const commented = 'docs/tasks/comment-fixture.md';
  const clipped = 'docs/tasks/truncated-comment.md';
  const backticks = String.fromCharCode(96).repeat(3);
  const blockedHeaders = [
    [fenced, `# Fixture\n\n${backticks}markdown\n- 状态：done\n## 围栏内标题\n${backticks}\n\n`],
    [commented, '# Fixture\n<!--\n- 状态：done\n-->\n'],
    [clipped, '# Fixture\n<!--\n- 状态：done\n' + ' '.repeat(4100) + '-->\n'],
  ];
  for (const [path, header] of blockedHeaders) write(review, path, header + 'alpha\n');
  const actualCard = 'docs/tasks/actual.md';
  const actualHeader = `# 真卡\n${backticks}\n## 围栏内标题\n${backticks}\n- 状态：active\n\n## 证据\n`;
  write(review, actualCard, actualHeader);
  const fixturesBefore = sample(review);
  for (const [path, header] of blockedHeaders) {
    assert.ok(fixturesBefore.files.has(path), `状态示例属于夹具：${path}`);
    write(review, path, header + 'beta\n');
    assert.notEqual(sample(review).files.get(path), fixturesBefore.files.get(path));
  }
  const beforeCardEdit = sample(review);
  assert.ok(!beforeCardEdit.files.has(actualCard));
  write(review, actualCard, actualHeader.replace('active', 'done') + '- [已验证] 补录回执\n');
  assert.equal(sample(review).digest, beforeCardEdit.digest);
  console.log('  ✓ 围栏、注释和截断注释中的状态示例保留，真实任务卡补录保持稳定');

  const untouchedByFilter = initialize('filter-scope');
  const excludedMarker = resolve(tmp, 'excluded-filter-invoked');
  git(untouchedByFilter, ['config', 'filter.swap.clean', `touch "${excludedMarker}"; cat`]);
  write(untouchedByFilter, '.harness.json', '{"receiptScope":{"exclude":["out/report.json"]}}');
  write(untouchedByFilter, '.gitattributes', 'out/report.json filter=swap\ntracked-skip filter=swap\n');
  const old = new Date(Math.floor(Date.now() / 1000) * 1000 - 10_000);
  for (const path of ['out/report.json', 'tracked-skip', 'tracked-plain']) {
    write(untouchedByFilter, path, 'old\n');
    utimesSync(resolve(untouchedByFilter, path), old, old);
  }
  git(untouchedByFilter, ['add', '.']);
  git(untouchedByFilter, ['commit', '-qm', 'track files']);
  git(untouchedByFilter, ['update-index', '--skip-worktree', 'tracked-skip']);
  // 索引时间与排除文件相同，触发 Git 对 stat 匹配路径的 racy 复检。
  utimesSync(resolve(untouchedByFilter, '.git/index'), old, old);
  rmSync(excludedMarker, { force: true });
  write(untouchedByFilter, 'tracked-skip', 'dirty\n');
  const skipSample = sample(untouchedByFilter);
  assert.ok(skipSample.files.has('tracked-skip'));
  assert.ok(!skipSample.files.has('out/report.json'));
  assert.ok(!existsSync(excludedMarker), '全仓 diff-files 不执行范围外过滤器');
  const later = Date.now() + 2_000;
  assert.ok(!sampleAt(untouchedByFilter, later).cache.has('tracked-plain'), '关闭 autocrlf 时复用干净索引');
  appendFileSync(resolve(untouchedByFilter, '.git/config'), '\n[core]\n\tautocrlf\n');
  assert.ok(sampleAt(untouchedByFilter, later).cache.has('tracked-plain'), '裸 autocrlf 开启时读取磁盘');
  console.log('  ✓ 范围外过滤器不执行，skip-worktree 读盘，裸布尔值与显式配置一致');

  const recent = 'fast-input';
  write(review, recent, 'AAA\n');
  const stat = lstatSync(resolve(review, recent), { bigint: true });
  const newest = stat.ctimeNs > stat.mtimeNs ? stat.ctimeNs : stat.mtimeNs;
  const boundary = Number(newest / 1_000_000n) + 1_000;
  const recentSample = sampleAt(review, boundary);
  assert.ok(!recentSample.cache.has(recent), '一秒安全区间内的文件不得写入二采缓存');
  const oldEnough = sampleAt(review, boundary + 2);
  assert.ok(oldEnough.cache.has(recent), '时间戳早于安全区间时可缓存');
  // 用同一份 stat 但不同 raw 值模拟粗时钟下的等长覆写，要求二采自行读盘。
  oldEnough.cache.get(recent).raw = '0'.repeat(40);
  assert.equal(sampleAt(review, boundary, oldEnough).digest, recentSample.digest);

  const indexed = initialize('racy-index');
  git(indexed, ['config', 'filter.casefold.clean', 'tr A a']);
  write(indexed, '.gitattributes', 'input filter=casefold\n');
  write(indexed, 'input', 'AAA\n');
  utimesSync(resolve(indexed, 'input'), old, old);
  git(indexed, ['add', '.']);
  git(indexed, ['commit', '-qm', 'filtered index']);
  write(indexed, '.gitattributes', '');
  git(indexed, ['add', '.gitattributes']);
  git(indexed, ['commit', '-qm', 'remove filter']);
  const file = lstatSync(resolve(indexed, 'input'), { bigint: true });
  const rawId = git(indexed, ['hash-object', '--no-filters', 'input']);
  assert.notEqual(git(indexed, ['rev-parse', ':input']), rawId);
  assert.equal(JSON.parse(sampleAt(indexed, Number(file.ctimeNs / 1_000_000n) + 500).files.get('input'))[1], rawId);
  console.log('  ✓ 二采缓存与索引复用均绕开一秒 racy 时间区间');

  console.log('工作树回执契约：8 组通过');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
