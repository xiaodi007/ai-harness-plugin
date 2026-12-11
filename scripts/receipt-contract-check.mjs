import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const plugin = resolve(root, 'plugins/harness');
const scripts = resolve(plugin, 'scripts');
const stopHook = JSON.parse(readFileSync(resolve(plugin, 'hooks/hooks.json'), 'utf8')).hooks.Stop[0].hooks[0];
const tmp = realpathSync(mkdtempSync(resolve(process.env.TMPDIR ?? root, '.harness-回执契约-')));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', TMPDIR: tmp, CLAUDE_PLUGIN_ROOT: plugin,
};
const repo = resolve(tmp, 'repo');
const alphaPath = 'apps/alpha';
const alpha = resolve(repo, alphaPath);
const deep = resolve(alpha, 'src/tools');
const beta = resolve(repo, 'apps/beta');
const card = (project) => resolve(project, 'work/cards/evidence.md');
const receiptPath = (project, id) => resolve(project, '.harness/receipts', id + '.json');
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const put = (path, value) => writeFileSync(path, JSON.stringify(value) + '\n');
const config = (project, redGreen, receipts = 'cite', manualSignoffLegacyBase) => put(resolve(project, '.harness.json'), {
  cardDir: 'work/cards', checks: { cardOnDone: 'block', redGreen, receipts, manualSignoffLegacyBase },
});
const receiptArgs = (source) => [process.execPath, '--input-type=module', '-e', source];
const exec = (cwd, bin, args, input) => {
  const result = spawnSync(bin, args, { cwd, input, env, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  return result;
};
const git = (cwd, ...args) => {
  const result = exec(cwd, 'git', args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const cli = (cwd, script, args) => exec(cwd, process.execPath, [resolve(scripts, script), ...args]);
function run(cwd, owner, argv, flags = [], expectedExit = 0) {
  const result = cli(cwd, 'receipt.mjs', [...flags, '--', ...argv]);
  assert.equal(result.status, expectedExit, result.stderr || result.stdout);
  const id = result.stdout.match(/^回执 (R-\S+):/m)?.[1];
  assert.ok(id, result.stdout);
  const path = receiptPath(owner, id);
  assert.ok(existsSync(path), '应写入所选配置根 ' + path);
  return json(path);
}
function cite(project, ...ids) {
  writeFileSync(card(project), `# 回执验收

- 状态：done

## 契约

- 验收剧本：使用回执验证检查
- 改什么：执行回执的范围
- 保住什么：旧版根仓证据

## 影响面与同类扫描

- 同类出口：手动校验与收尾校验
- 依赖方回扫：最近配置和任务卡目录
- 判定：根因修复

## 证据

- [已验证] 红绿检查 —— ${ids.join(' → ')}

## 类别债

无

## 简报

- 行为变化：回执按项目隔离
- 决定者：最近有效配置
- 保住：根仓旧回执
- 证据：回执与命令输出
- 风险：跨范围引用报错

## 交接

- 别重做：无需复制同级项目回执
`);
}
function manual(project, expectedExit = 0, ...options) {
  const result = cli(repo, 'card-check.mjs', [...options, card(project)]);
  assert.equal(result.status, expectedExit, result.stderr || result.stdout);
  return result.stdout;
}
let session = 0;
function stop(cwd, session_id = 'receipt-' + ++session) {
  const result = exec(repo, 'sh', ['-c', stopHook.command], JSON.stringify({ cwd, session_id }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout ? JSON.parse(result.stdout) : null;
}
function copyReceipt(receipt, from, to) {
  const target = receiptPath(to, receipt.id);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(receiptPath(from, receipt.id), target);
}

try {
  for (const project of [repo, alpha, beta]) {
    mkdirSync(dirname(card(project)), { recursive: true });
    config(project, 'off');
  }
  mkdirSync(deep, { recursive: true });
  const marker = resolve(alpha, 'stage');
  writeFileSync(marker, 'initial');
  git(repo, 'init', '-q');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial');

  const plain = receiptArgs('console.log(process.cwd())');
  const nested = run(deep, alpha, plain);
  assert.deepEqual(nested.scope, { version: 1, configRoot: alpha, gitRoot: repo, projectPath: alphaPath, cwdPath: 'src/tools' });
  assert.ok(!existsSync(receiptPath(repo, nested.id)));
  cite(alpha, nested.id);
  manual(alpha);
  assert.equal(stop(deep), null);
  const explicit = run(repo, alpha, plain, ['--root', alphaPath]);
  assert.equal(explicit.scope.cwdPath, '.');
  assert.equal(explicit.cwd, alpha);
  assert.equal(explicit.tail.trim(), alpha);
  cite(alpha, explicit.id);
  manual(alpha);
  assert.equal(stop(deep), null);
  symlinkSync(beta, resolve(repo, 'apps/alias'));
  for (const invalid of ['apps', 'apps/alpha/src', 'apps/absent', 'apps/alias']) {
    const result = cli(repo, 'receipt.mjs', ['--root', invalid, '--', ...plain]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /项目范围读不了|实际项目配置根/);
  }
  console.log('  ✓ 子项目与 Git 根显式 --root、无效范围、手动校验和 Stop');

  cite(beta, explicit.id);
  assert.match(manual(beta, 1), /找不到回执.*当前工作树本地/);
  copyReceipt(explicit, alpha, beta);
  assert.match(manual(beta, 1), /回执项目归属不符/);
  assert.match(stop(beta).reason, /回执项目归属不符/);
  writeFileSync(receiptPath(beta, explicit.id), '{broken');
  assert.match(manual(beta, 1), /回执格式无效/);
  put(receiptPath(beta, explicit.id), { id: explicit.id, exit: 0 });
  assert.match(manual(beta, 1), /回执格式无效/);
  console.log('  ✓ 同级引用、手工复制、损坏和字段缺失诊断');

  const atRoot = run(repo, repo, plain);
  const { scope, outcome, exitCode, errorCode, binding, ...legacy } = atRoot;
  put(receiptPath(repo, legacy.id), legacy);
  cite(repo, legacy.id);
  assert.match(manual(repo), /历史回执未绑定/);
  assert.match(stop(repo).systemMessage, /历史回执未绑定/);
  put(receiptPath(repo, legacy.id), { ...legacy, cwd: alpha });
  assert.match(manual(repo, 1), /回执项目归属不符/);
  put(receiptPath(repo, legacy.id), legacy);
  const worktree = resolve(tmp, 'linked');
  git(repo, 'worktree', 'add', '-q', '--detach', worktree);
  const otherAlpha = resolve(worktree, alphaPath);
  mkdirSync(dirname(card(otherAlpha)), { recursive: true });
  cite(otherAlpha, explicit.id);
  assert.match(manual(otherAlpha, 1), /找不到回执.*当前工作树本地/);
  copyReceipt(explicit, alpha, otherAlpha);
  assert.match(manual(otherAlpha, 1), /回执项目归属不符/);
  console.log('  ✓ 根仓旧回执、旧子项目串用、linked worktree 本地缺文件与复制');

  const runAlpha = (argv, flags, code) => run(deep, alpha, argv, flags, code);
  const ordinaryExit = runAlpha(['sh', '-c', 'exit 3'], [], 3);
  assert.equal(ordinaryExit.exitCode, 3);
  assert.equal(ordinaryExit.outcome, 'unresolved');
  const ordinary127 = runAlpha(['sh', '-c', 'exit 127'], ['--expect-fail']);
  assert.equal(ordinary127.outcome, 'unresolved');
  const fault = runAlpha(['harness-fixture-missing-command'], ['--expect-fail', '--result-summary']);
  assert.equal(fault.exit, 127);
  assert.equal(fault.exitCode, null);
  assert.equal(fault.errorCode, 'ENOENT');
  assert.equal(fault.outcome, 'execution-fault');
  const signal = runAlpha(receiptArgs(`import { writeSync } from 'node:fs';
    writeSync(1, 'HARNESS_RESULT {"version":1,"exit":1,"passed":0,"failed":1,"skipped":0}\\n');
    process.kill(process.pid, 'SIGTERM');`), ['--expect-fail', '--result-summary']);
  assert.equal(signal.signal, 'SIGTERM');
  assert.equal(signal.exit, 128);
  assert.equal(signal.exitCode, null);
  assert.equal(signal.outcome, 'execution-fault');
  assert.deepEqual(signal.resultSummary, { status: 'ignored' });
  assert.equal(signal.counts, null);
  const unexpected = runAlpha(['sh', '-c', 'exit 0'], ['--expect-fail'], 1);
  assert.equal(unexpected.exit, 0);
  console.log('  ✓ 普通非零、启动失败、信号优先级及原始与 CLI 退出码');

  const summary = (exit, failed) => 'HARNESS_RESULT ' + JSON.stringify({ version: 1, exit, passed: Number(!failed), failed, skipped: 0 });
  const emit = (stdout, stderr, exit) => receiptArgs(`console.log(${JSON.stringify(stdout)}); console.error(${JSON.stringify(stderr)}); process.exitCode = ${exit}`);
  const results = ['--expect-fail', '--result-summary'];
  const redSummary = summary(1, 1);
  const disabled = runAlpha(emit(redSummary, '', 1), ['--expect-fail']);
  assert.equal(disabled.outcome, 'unresolved');
  const valid = runAlpha(emit('', redSummary, 1), results);
  assert.equal(valid.outcome, 'check-failed');
  assert.equal(valid.counts.parser, 'result-v1');
  assert.equal(valid.counts.failed, 1);
  for (const [lines, issue] of [
    [[redSummary, redSummary], /重复/],
    [['HARNESS_RESULT {broken', ''], /格式无效/],
    [[redSummary.replace('"version":1', '"version":2'), ''], /格式无效/],
    [[redSummary.replace('"failed":1', '"failed":-1'), ''], /格式无效/],
    [[redSummary.replace('"failed":1,', ''), ''], /格式无效/],
    [[summary(2, 1), ''], /退出码矛盾/],
    [[summary(1, 0), ''], /退出码矛盾/],
  ]) {
    const invalid = runAlpha(emit(...lines, 1), results);
    assert.equal(invalid.outcome, 'unresolved');
    assert.equal(invalid.counts, null);
    assert.match(invalid.resultSummary.issue, issue);
  }
  const missing = runAlpha(emit('', '', 1), results);
  assert.equal(missing.resultSummary.status, 'missing');
  assert.equal(missing.outcome, 'unresolved');
  console.log('  ✓ 通用结果摘要合法、未启用、缺失、重复、格式及退出码矛盾');

  const custom = receiptArgs(`import { readFileSync } from 'node:fs';
    const stage = readFileSync('../../stage', 'utf8');
    process.exitCode = stage === 'green' ? 0 : 1;
    if (stage !== 'unknown') console.log(process.exitCode ? ${JSON.stringify(redSummary)} : ${JSON.stringify(summary(0, 0))});`);
  writeFileSync(marker, 'unknown');
  const noEvidence = runAlpha(custom, results);
  writeFileSync(marker, 'red');
  const red = runAlpha(custom, results);
  writeFileSync(marker, 'green');
  config(alpha, 'require');
  const green = runAlpha(custom, ['--result-summary']);
  cite(alpha, red.id, green.id);
  assert.doesNotMatch(manual(alpha), /红绿/);
  assert.equal(stop(deep), null);

  cite(alpha, noEvidence.id, green.id);
  const warnSession = 'ordinary-warn';
  config(alpha, 'warn');
  assert.match(manual(alpha), /⚠.*缺少可核对的失败证据/);
  assert.match(stop(deep, warnSession).systemMessage, /缺少可核对的失败证据/);
  assert.equal(stop(deep, warnSession), null);
  config(alpha, 'require');
  assert.match(manual(alpha, 1), /缺 .*缺少可核对的失败证据/);
  assert.match(stop(deep).reason, /缺少可核对的失败证据/);
  config(alpha, 'off');
  assert.doesNotMatch(manual(alpha), /红绿/);
  assert.match(stop(deep).systemMessage, /回执已过期/);
  cite(alpha, red.id);
  assert.match(manual(alpha, 1), /校准回执/);
  assert.equal(stop(deep).decision, 'block');
  cite(alpha, red.id, ordinaryExit.id);
  assert.match(manual(alpha, 1), /退出码 3，不是通过/);
  config(alpha, 'off', 'off');
  manual(alpha);
  assert.equal(stop(deep), null);
  console.log('  ✓ 同行失败证据的 Stop 与 CLI 档位、孤立红和普通绿检查');

  config(alpha, 'warn');
  cite(alpha, 'R-0101-0000-fff', green.id);
  assert.match(manual(alpha), /⚠.*找不到回执/);
  assert.match(stop(deep).systemMessage, /找不到回执/);
  config(alpha, 'require');
  assert.match(stop(deep).reason, /找不到回执/);
  config(alpha, 'off');
  const offNotice = stop(deep);
  assert.match(offNotice.systemMessage, /回执已过期/);
  assert.doesNotMatch(offNotice.systemMessage, /找不到回执/);
  cite(alpha, 'R-0101-0000-fff');
  assert.match(manual(alpha, 1), /找不到回执/);

  config(alpha, 'require');
  cite(alpha, red.id, green.id);
  for (const [override, issue] of [
    [{ startedAt: '2030-01-01T00:00:00Z', endedAt: '2030-01-01T00:00:01Z' }, /倒序/],
    [{ endedAt: green.endedAt }, /重叠/],
    [{ endedAt: undefined }, /缺少时间字段/],
    [{ endedAt: 'invalid' }, /时间字段无效/],
  ]) {
    put(receiptPath(alpha, red.id), { ...red, ...override });
    assert.match(manual(alpha, 1), issue);
    assert.match(stop(deep).reason, issue);
  }
  console.log('  ✓ 缺红文件、红绿倒序、重叠、缺时间和坏时间');

  config(alpha, 'warn');
  const stable = runAlpha(plain);
  cite(alpha, stable.id);
  const notices = 'freshness-review';
  assert.match(stop(deep, notices).systemMessage, /缺改动前跑红/);
  writeFileSync(marker, 'new input for Stop');
  const staleAfterWarn = stop(deep, notices);
  assert.match(staleAfterWarn?.systemMessage ?? '', /回执已过期/);
  assert.equal(stop(deep, notices), null);

  config(alpha, 'off');
  const fresh = runAlpha(plain);
  cite(alpha, fresh.id);
  const failingCard = resolve(dirname(card(alpha)), 'hard-missing.md');
  writeFileSync(failingCard, '# Block fixture\n\n- 状态：done\n');
  const mixed = 'mixed-stop-notices';
  assert.equal(stop(deep, mixed).decision, 'block');
  writeFileSync(marker, 'another input for Stop');
  const combined = stop(deep, mixed);
  assert.equal(combined.decision, undefined);
  assert.match(combined.systemMessage, /hard-missing\.md/);
  assert.match(combined.systemMessage, /回执已过期/);
  assert.doesNotMatch(stop(deep, mixed).systemMessage, /回执已过期/);
  const blocking = stop(deep, 'block-and-notice');
  assert.equal(blocking.decision, 'block');
  assert.match(blocking.reason, /hard-missing\.md/);
  assert.match(blocking.systemMessage, /回执已过期/);
  rmSync(failingCard);
  console.log('  ✓ Stop 同会话显示变化后的提示，且硬缺项和时效提示可以并列');

  config(alpha, 'require');
  put(receiptPath(alpha, red.id), { ...red, binding: { ...red.binding, status: 'changed', paths: ['changed-while-red'] } });
  cite(alpha, red.id, green.id);
  writeFileSync(card(alpha), readFileSync(card(alpha), 'utf8').replace(
    `- [已验证] 红绿检查 —— ${red.id} → ${green.id}`,
    `- [已发现] 改前复现 ${red.id}\n- [已验证] 改后通过 ${green.id}`,
  ));
  assert.match(manual(alpha), /运行期间输入变化.*changed-while-red/);
  assert.match(stop(deep).systemMessage, /运行期间输入变化.*changed-while-red/);
  config(alpha, 'off');
  assert.doesNotMatch(manual(alpha), /changed-while-red/);
  console.log('  ✓ 参与配对的 [已发现] 红回执也提示运行期变化');

  const dirtyRepo = resolve(tmp, 'dirty-repo');
  mkdirSync(dirname(card(dirtyRepo)), { recursive: true });
  git(dirtyRepo, 'init', '-q');
  git(dirtyRepo, 'config', 'status.showUntrackedFiles', 'no');
  config(dirtyRepo, 'require');
  writeFileSync(resolve(dirtyRepo, '.gitignore'), '.harness/\nignored.txt\n');
  const testFile = resolve(dirtyRepo, 'input.test.mjs');
  const testSource = [
    "import assert from 'node:assert/strict';",
    "import { existsSync } from 'node:fs';",
    "import { test } from 'node:test';",
    "test('input exists', () => assert.equal(existsSync('input-fixture.mjs'), true));",
  ].join('\n');
  writeFileSync(testFile, testSource);
  git(dirtyRepo, 'add', '.');
  git(dirtyRepo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'input check');
  writeFileSync(resolve(dirtyRepo, 'ignored.txt'), 'ignored data');
  const inputCheck = [process.execPath, '--test', 'input.test.mjs'];
  const cleanRed = run(dirtyRepo, dirtyRepo, inputCheck, ['--expect-fail']);
  assert.equal(cleanRed.outcome, 'check-failed');
  assert.equal(cleanRed.dirty, false);
  writeFileSync(resolve(dirtyRepo, 'input-fixture.mjs'), '// working tree only\n');
  const dirtyGreen = run(dirtyRepo, dirtyRepo, inputCheck);
  assert.equal(dirtyGreen.head, cleanRed.head);
  assert.equal(dirtyGreen.binding.status, 'stable');
  assert.equal(dirtyGreen.dirty, true, '未忽略的未跟踪输入应标为 dirty');
  cite(dirtyRepo, cleanRed.id, dirtyGreen.id);
  assert.doesNotMatch(manual(dirtyRepo), /同一提交且都没有未提交改动/);
  assert.equal(stop(dirtyRepo), null);
  rmSync(card(dirtyRepo));
  rmSync(resolve(dirtyRepo, 'input-fixture.mjs'));
  writeFileSync(testFile, testSource + '\n// tracked edit\n');
  assert.equal(run(dirtyRepo, dirtyRepo, inputCheck, ['--expect-fail']).dirty, true);
  console.log('  ✓ Git 状态包括未忽略的未跟踪输入，并保留干净、忽略及 tracked 状态');

  const loadTest = resolve(deep, 'load.test.mjs');
  const loadCheck = [process.execPath, '--test', 'load.test.mjs'];
  const fixture = resolve(deep, 'local-fixture.mjs');
  writeFileSync(loadTest, [
    "import './local-fixture.mjs';",
    "import { test } from 'node:test';",
    "test('loaded', () => {});",
  ].join('\n'));
  const loadRed = runAlpha(loadCheck, ['--expect-fail']);
  assert.equal(loadRed.exit, 1);
  assert.equal(loadRed.counts.failed, 1);
  assert.equal(loadRed.outcome, 'collection-fault', '套件加载错误不能当成断言红');
  assert.match(loadRed.collectionFault, /ERR_MODULE_NOT_FOUND/);
  writeFileSync(fixture, '// local fixture\n');
  const loadGreen = runAlpha(loadCheck);
  cite(alpha, loadRed.id, loadGreen.id);
  config(alpha, 'warn');
  assert.match(manual(alpha), /⚠.*加载或收集故障.*ERR_MODULE_NOT_FOUND/);
  const loadWarn = stop(deep);
  assert.equal(loadWarn?.decision, undefined);
  assert.match(loadWarn?.systemMessage ?? '', /加载或收集故障/);
  config(alpha, 'require');
  assert.match(manual(alpha, 1), /加载或收集故障.*ERR_MODULE_NOT_FOUND/);
  assert.match(stop(deep)?.reason ?? '', /加载或收集故障/);
  config(alpha, 'off');
  assert.doesNotMatch(manual(alpha), /加载或收集故障/);
  assert.doesNotMatch(stop(deep)?.systemMessage ?? '', /加载或收集故障/);

  config(alpha, 'require');
  put(receiptPath(alpha, loadRed.id), { ...loadRed, outcome: 'check-failed', collectionFault: undefined });
  assert.match(manual(alpha, 1), /加载或收集故障.*ERR_MODULE_NOT_FOUND/);
  put(receiptPath(alpha, loadRed.id), { ...loadRed, outcome: 'check-failed', collectionFault: undefined, tail: '# fail 1' });
  assert.doesNotMatch(manual(alpha), /加载或收集故障/);

  writeFileSync(loadTest, 'export const =\n');
  const syntaxRed = runAlpha(loadCheck, ['--expect-fail']);
  assert.equal(syntaxRed.outcome, 'collection-fault');
  assert.match(syntaxRed.collectionFault, /SyntaxError/);
  writeFileSync(loadTest, [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "test('intentional failed assertion', () => {",
    "  console.log('Error [ERR_MODULE_NOT_FOUND]: Cannot find module fixture');",
    "  console.log('SyntaxError: deliberately printed');",
    "  assert.equal(1, 2);",
    "});",
  ].join('\n'));
  const assertionRed = runAlpha(loadCheck, ['--expect-fail']);
  assert.equal(assertionRed.outcome, 'check-failed');
  assert.equal(assertionRed.collectionFault, undefined);
  console.log('  ✓ Node 套件加载故障、带同名字样的断言、旧回执及三档配对行为');

  const manualClaim = '人工：维护者已逐项走查';
  const unsigned = /新增人工说明需由维护者签收/;
  const beforeLegacy = git(dirtyRepo, 'rev-parse', 'HEAD');
  config(dirtyRepo, 'off', 'require');
  cite(dirtyRepo, manualClaim);
  assert.match(manual(dirtyRepo, 1), unsigned);
  assert.match(stop(dirtyRepo)?.reason ?? '', unsigned);
  const refused = cli(dirtyRepo, 'receipt.mjs', ['--manual', card(dirtyRepo), manualClaim]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /独立交互终端/);
  git(dirtyRepo, 'add', '--', 'work/cards/evidence.md');
  git(dirtyRepo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'existing legacy evidence');
  const legacyBase = git(dirtyRepo, 'rev-parse', 'HEAD');
  assert.match(manual(dirtyRepo, 1, '--base', 'HEAD'), unsigned);
  config(dirtyRepo, 'off', 'require', 'HEAD');
  assert.match(manual(dirtyRepo, 1), unsigned);
  config(dirtyRepo, 'off', 'require', legacyBase);
  manual(dirtyRepo);
  manual(dirtyRepo, 0, '--base', legacyBase);
  manual(dirtyRepo, 0, '--base', 'HEAD');
  assert.match(manual(dirtyRepo, 1, '--base', beforeLegacy), unsigned);
  const legacyCard = readFileSync(card(dirtyRepo), 'utf8');
  const legacyLine = `- [已验证] 红绿检查 —— ${manualClaim}`;
  writeFileSync(card(dirtyRepo), legacyCard.replace(legacyLine, legacyLine + '\n' + legacyLine));
  assert.match(manual(dirtyRepo, 1), unsigned);
  cite(dirtyRepo, manualClaim + '并核对真机');
  assert.match(manual(dirtyRepo, 1), unsigned);
  git(dirtyRepo, 'add', '--', 'work/cards/evidence.md');
  git(dirtyRepo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'new unsigned manual evidence');
  assert.match(manual(dirtyRepo, 1), unsigned);
  assert.match(manual(dirtyRepo, 1, '--base', legacyBase), unsigned);
  assert.match(manual(dirtyRepo, 1, '--base', 'HEAD'), unsigned);
  writeFileSync(card(dirtyRepo), legacyCard);
  manual(dirtyRepo);
  const copiedLegacyCard = resolve(dirname(card(dirtyRepo)), 'copied-claim.md');
  writeFileSync(copiedLegacyCard, legacyCard);
  const copiedClaim = cli(repo, 'card-check.mjs', ['--base', legacyBase, copiedLegacyCard]);
  assert.equal(copiedClaim.status, 1, copiedClaim.stdout || copiedClaim.stderr);
  assert.match(copiedClaim.stdout, unsigned);
  rmSync(copiedLegacyCard);
  const signedId = 'R-0101-0000-ed1';
  put(receiptPath(dirtyRepo, signedId), {
    id: signedId, kind: 'manual', root: dirtyRepo, gitRoot: dirtyRepo, card: 'work/cards/evidence.md',
    claim: '红绿检查 —— ' + manualClaim, signedAt: '2026-12-11T00:00:00Z',
  });
  cite(dirtyRepo, manualClaim + ' · 签收 ' + signedId);
  const alias = resolve(tmp, 'receipt-alias');
  symlinkSync(dirtyRepo, alias);
  const aliasedCard = cli(repo, 'card-check.mjs', [card(alias)]);
  assert.equal(aliasedCard.status, 0, aliasedCard.stdout || aliasedCard.stderr);
  console.log('  ✓ 人工签收兼容固定基线内的原样旧说明，新声明提交后和显式 --base 复核仍失败');

  const signedText = readFileSync(card(dirtyRepo), 'utf8');
  const archive = resolve(dirtyRepo, 'work/cards/archive');
  const flat = resolve(archive, 'evidence.md');
  const month = resolve(archive, '2026-12/evidence.md');
  const archivedCheck = (path, expected = 0) => {
    const result = cli(repo, 'card-check.mjs', [path]);
    assert.equal(result.status, expected, result.stdout || result.stderr);
    if (expected) assert.match(result.stdout, /人工签收与本卡或说明不一致/);
  };
  mkdirSync(dirname(month), { recursive: true });
  copyFileSync(card(dirtyRepo), flat);
  archivedCheck(card(dirtyRepo));
  archivedCheck(flat, 1);
  rmSync(flat);
  renameSync(card(dirtyRepo), flat);
  archivedCheck(flat);
  writeFileSync(month, signedText);
  archivedCheck(flat, 1);
  archivedCheck(month, 1);
  rmSync(month);
  const renamed = resolve(archive, 'renamed.md');
  renameSync(flat, renamed);
  archivedCheck(renamed, 1);
  renameSync(renamed, card(dirtyRepo));
  const misplaced = resolve(dirtyRepo, 'work/elsewhere/evidence.md');
  mkdirSync(dirname(misplaced), { recursive: true });
  renameSync(card(dirtyRepo), misplaced);
  archivedCheck(misplaced, 1);
  renameSync(misplaced, card(dirtyRepo));
  git(dirtyRepo, 'add', '--', 'work/cards/evidence.md');
  git(dirtyRepo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'signed card');
  git(dirtyRepo, 'mv', '--', 'work/cards/evidence.md', 'work/cards/archive/2026-12/evidence.md');
  git(dirtyRepo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'archive signed card');
  archivedCheck(month);
  writeFileSync(month, signedText.replace(manualClaim, manualClaim + '并核对真机'));
  archivedCheck(month, 1);
  console.log('  ✓ 人工签收随原名归档继续有效，异名、同名副本及篡改声明拒绝');

  console.log('回执契约：13 组通过');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
