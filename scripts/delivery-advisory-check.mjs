import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scripts = resolve(root, 'plugins/harness/scripts');
const tmp = realpathSync(mkdtempSync(resolve(process.env.TMPDIR ?? root, '.harness-收尾提示-')));
const repo = resolve(tmp, 'repo');
const project = resolve(repo, 'apps/alpha');
const card = resolve(project, 'docs/tasks/check.md');
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', TMPDIR: tmp,
};
const run = (cwd, command, args, input) => {
  const result = spawnSync(command, args, { cwd, env, input, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  return result;
};
const gitIn = (cwd, ...args) => {
  const result = run(cwd, 'git', args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const git = (...args) => gitIn(repo, ...args);
const commit = (message, cwd = repo) => gitIn(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
  '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
const write = (path, body) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
};
const cli = (name, args, cwd = project, input) => run(cwd, process.execPath, [resolve(scripts, name + '.mjs'), ...args], input);
let sessions = 0;
const stop = () => {
  const result = cli('card-check', ['--stop'], repo, JSON.stringify({ cwd: project, session_id: 'advisory-' + ++sessions }));
  assert.equal(result.status, 0, result.stderr);
  const payload = result.stdout ? JSON.parse(result.stdout) : {};
  assert.equal(payload.decision, undefined, result.stdout);
  return payload.systemMessage ?? '';
};
const manual = (args = []) => {
  const result = cli('card-check', [...args, card]);
  assert.equal(result.status, 0, result.stdout || result.stderr);
  return result.stdout;
};
const config = (extra = {}) => write(resolve(project, '.harness.json'), JSON.stringify({
  checks: { receipts: 'off', redGreen: 'off', consumerDiff: 'warn' }, ...extra,
}));

const sample = [
  '# 收尾验收', '- 状态：done', '- 新形态：是', '',
  '## 契约', '- 验收剧本：检查注册消费者', '- 改什么：增加提示', '- 保住什么：交付门槛', '',
  '## 影响面与同类扫描', '- 同类扫描：核对调用入口和依赖代码', '- 判定：样例补丁',
  '- 触碰的规则：INV-01、INV-02', '- 依赖方回扫：核对 `src/named.js`', '',
  '## 被打破的老假设 × 消费点', '| 假设 | 消费点（grep 定位） | 处置 |', '| --- | --- | --- |',
  '| a | `src/changed.js:2:1` | 已修改 |', '| b | `src/staged.js`、`src/新增 文件.js` | 已修改 |',
  '| c | `src/read-only.js` | 只读确认 |', '| d | `src/unchanged.js` | 已修改 |',
  '| e | `src/gone.js` | 删除旧入口 |', '| f | `src/fake.js`、`src/outside.js` | 不改 |', '',
  '## 证据', '- [未验证] 等维护者现场走查', '', '## 交接', '- 类别债：无', '- 别重做：依赖核查', '',
].join('\n');

try {
  config();
  write(resolve(repo, 'apps/beta/outside.js'), '// other project\n');
  const candidates = ['changed', 'staged', 'read-only', 'unchanged', 'gone', 'named', 'omitted', 'ignored'];
  for (const name of candidates) write(resolve(project, 'src', name + '.js'), 'loadRecord();\n');
  write(resolve(project, 'src/authority.js'), 'export function loadRecord() {}\nexport function secondRule() {}\n');
  write(resolve(project, 'docs/SYSTEM.md'), [
    '## 不变量', '| ID | 权威实现 | 消费者怎么查 |', '| --- | --- | --- |',
    '| INV-01 | src/authority.js#loadRecord | `rg -n "loadRecord\\|readEntry" src --glob "!ignored.js"` |',
    '| INV-02 | src/authority.js#secondRule | `rg -n "loadRecord" src; touch should-not-exist` |', '',
  ].join('\n'));
  git('init', '-q');
  git('add', '.');
  commit('base');
  const base = git('rev-parse', 'HEAD');
  write(card, sample);
  write(resolve(project, 'src/changed.js'), 'loadRecord();\n// worktree\n');
  write(resolve(project, 'src/staged.js'), 'loadRecord();\n// index\n');
  git('add', '--', 'apps/alpha/src/staged.js');
  write(resolve(project, 'src/新增 文件.js'), 'readEntry();\n');
  rmSync(resolve(project, 'src/gone.js'));
  symlinkSync(resolve(repo, 'apps/beta/outside.js'), resolve(project, 'src/outside.js'));

  const notice = stop();
  assert.match(notice, /消费点路径不存在.*src\/fake\.js.*src\/outside\.js/);
  const claims = notice.match(/消费点声称有处置[^。]*/)?.[0] ?? '';
  assert.match(claims, /src\/unchanged\.js/);
  assert.doesNotMatch(claims, /read-only|src\/changed\.js"|staged|新增 文件|gone/);
  assert.match(notice, /INV-02 消费点差集：查询需手动运行/);
  assert.equal(existsSync(resolve(project, 'should-not-exist')), false);
  if (spawnSync('rg', ['--version'], { env }).status === 0) {
    assert.match(notice, /INV-01 消费者待回扫[^：]*："src\/omitted\.js"/);
    assert.doesNotMatch(notice, /src\/ignored\.js|src\/named\.js|src\/authority\.js/);
  } else assert.match(notice, /INV-01.*未找到 rg/);
  assert.match(manual(), /只提示，不算红/);
  assert.match(manual(['--base', 'not-a-commit']), /无法读取 Git 比较基线/);
  git('add', '--', 'apps/alpha/src');
  commit('finish source changes');
  assert.match(manual(), /消费点声称有处置.*src\/staged\.js/);
  const explicit = manual(['--base', base]);
  assert.doesNotMatch(explicit.match(/消费点声称有处置[^。]*/)?.[0] ?? '', /src\/staged\.js/);
  assert.doesNotMatch(explicit.match(/消费点路径不存在[^。]*/)?.[0] ?? '', /src\/gone\.js/);

  for (const consumerDiff of ['off', 'block']) {
    config({ checks: { receipts: 'off', redGreen: 'off', consumerDiff } });
    assert.doesNotMatch(manual(), /消费点差集|消费者待回扫|Git 差异未见改动/);
  }
  console.log('交付提示契约：消费点路径、INV 查询、已提交差集与 warn 档通过');

  const checkDir = resolve(project, 'checks');
  const workbench = resolve(project, 'src/high-risk/workbench.js');
  const rule = {
    paths: ['src/high-risk/**'], exclude: ['**/*.test.js'],
    commandPrefix: [process.execPath, 'probe.mjs'], cwd: 'checks',
  };
  const pathConfig = {
    checks: { receipts: 'off', redGreen: 'off' },
    pathReceipts: { mode: 'warn', rules: [rule] },
  };
  config(pathConfig);
  write(resolve(project, '.gitignore'), '.harness/\n');
  const probe = [
    'const kind = process.argv[2];',
    "const failed = kind === 'fail' ? 1 : 0;",
    "const passed = kind === 'zero' || failed ? 0 : 2;",
    'process.exitCode = Number(Boolean(failed));',
    "console.log('HARNESS_RESULT ' + JSON.stringify({ version: 1, exit: process.exitCode, passed, failed, skipped: 0 }));",
  ].join('\n');
  write(resolve(checkDir, 'probe.mjs'), probe);
  write(resolve(project, 'probe.mjs'), probe);
  write(workbench, '// base\n');
  const excluded = resolve(project, 'src/high-risk/fixture.test.js');
  write(excluded, '// base fixture\n');
  git('add', '--', 'apps/alpha/.gitignore', 'apps/alpha/.harness.json', 'apps/alpha/probe.mjs', 'apps/alpha/checks', 'apps/alpha/src/high-risk');
  commit('path receipt baseline');
  const pathBase = git('rev-parse', 'HEAD');
  const finish = (evidence = '- [未验证] 待查') => write(card, [
    '# 路径回执', '- 状态：done', '', '## 契约', '- 验收剧本：回执覆盖高风险路径',
    '- 改什么：工作台行为', '- 保住什么：既有权限', '', '## 同类扫描',
    '- 同类扫描：检查工作台入口和依赖', '- 判定：样例补丁', '', '## 证据', evidence,
    '', '## 交接', '- 别重做：保留原权限', '',
  ].join('\n'));
  finish();
  write(excluded, '// only excluded change\n');
  assert.doesNotMatch(stop(), /路径回执/);
  write(workbench, '// actual production change\n');
  assert.match(stop(), /路径回执.*workbench\.js.*checks.*缺少匹配命令/);
  assert.match(manual(), /路径回执.*只提示，不算红/);
  const receipt = ({ cwd = checkDir, mode = 'pass', structured = true, argv = [...rule.commandPrefix, mode] } = {}) => {
    const result = cli('receipt', [...(structured ? ['--result-summary'] : []), '--', ...argv], cwd);
    assert.equal(result.status, mode === 'fail' ? 1 : 0, result.stderr || result.stdout);
    const id = result.stdout.match(/^回执 (R-\S+):/m)?.[1];
    assert.ok(id, result.stdout);
    return id;
  };
  const cite = (id) => finish('- [已验证] 回执 ' + id);
  cite(receipt({ cwd: project }));
  assert.match(stop(), /缺少匹配命令和执行目录/);
  cite(receipt({ argv: [process.execPath, '-e', "console.log('HARNESS_RESULT ' + JSON.stringify({version:1,exit:0,passed:2,failed:0,skipped:0}))"] }));
  assert.match(stop(), /缺少匹配命令和执行目录/);
  cite(receipt({ structured: false }));
  assert.match(stop(), /缺少有效的 HARNESS_RESULT/);
  cite(receipt({ mode: 'zero' }));
  assert.match(stop(), /路径回执/);
  cite(receipt({ mode: 'fail' }));
  assert.match(stop(), /匹配回执未通过执行校验/);
  const green = receipt();
  finish('- [已发现] 回执 ' + green + '\n- [未验证] 待查');
  assert.match(stop(), /缺少匹配命令和执行目录/);
  cite(green);
  assert.doesNotMatch(stop(), /路径回执/);
  assert.doesNotMatch(manual(), /路径回执：/);
  config({ ...pathConfig, receiptScope: { exclude: ['src/high-risk/workbench.js'] } });
  cite(receipt());
  assert.match(stop(), /receiptScope\.exclude 排除/);
  config(pathConfig);
  cite(green);
  write(workbench, '// changed after the test\n');
  assert.match(stop(), /路径回执.*回执已过期/);
  git('add', '--', 'apps/alpha/src/high-risk');
  commit('commit the high-risk change');
  assert.doesNotMatch(stop(), /路径回执/);
  assert.match(manual(['--base', pathBase]), /路径回执.*回执已过期/);
  config({ ...pathConfig, pathReceipts: { ...pathConfig.pathReceipts, mode: 'block' } });
  assert.doesNotMatch(manual(['--base', pathBase]), /路径回执：/);
  console.log('交付提示契约：单条路径规则、命令和目录、结构化证据及时效通过');

  const splitNotice = /暂存区与磁盘内容不一致：[^。]+/;
  config(pathConfig);
  finish();
  write(workbench, '// only in the candidate commit\n');
  git('add', '--', 'apps/alpha/src/high-risk/workbench.js');
  assert.doesNotMatch(manual(), splitNotice);
  write(workbench, '// changed after the test\n');
  assert.match(git('status', '--porcelain', '--', 'apps/alpha/src/high-risk/workbench.js'), /^MM /);
  const split = stop();
  assert.match(split, /暂存区与磁盘内容不一致：.*src\/high-risk\/workbench\.js/);
  assert.doesNotMatch(split, /路径回执：/, '暂存区独有代码不能进入磁盘回执的命中范围');
  assert.match(manual(), /暂存区与磁盘内容不一致：.*只提示，不算红/);
  assert.match(manual(['--base', pathBase]), splitNotice);
  write(workbench, '// disk version used by the test\n');
  cite(receipt());
  const withGreen = manual();
  assert.match(withGreen, splitNotice, '磁盘的绿回执不能消除暂存区分裂提示');
  assert.doesNotMatch(withGreen, /路径回执：/);
  finish();

  const added = resolve(project, 'src/新文件.js');
  write(added, '// staged addition\n');
  git('add', '--', 'apps/alpha/src/新文件.js');
  write(added, '// different on disk\n');
  const removedOnDisk = resolve(project, 'src/changed.js');
  write(removedOnDisk, '// staged modification\n');
  git('add', '--', 'apps/alpha/src/changed.js');
  rmSync(removedOnDisk);
  git('rm', '--cached', '--', 'apps/alpha/src/staged.js');
  git('rm', '--', 'apps/alpha/src/omitted.js');
  write(resolve(project, 'src/read-only.js'), '// only unstaged\n');
  const sibling = resolve(repo, 'apps/beta/outside.js');
  write(sibling, '// staged in sibling\n');
  git('add', '--', 'apps/beta/outside.js');
  write(sibling, '// different in sibling\n');
  for (const text of [stop(), manual()]) {
    const notice = text.match(splitNotice)?.[0] ?? '';
    assert.match(notice, /src\/新文件\.js/);
    assert.match(notice, /src\/changed\.js/);
    assert.match(notice, /src\/staged\.js/);
    assert.doesNotMatch(notice, /omitted|read-only|outside/);
  }
  config({ checks: { receipts: 'off', redGreen: 'off', consumerDiff: 'warn' } });
  assert.match(manual(), splitNotice);
  config({ ...pathConfig, pathReceipts: { ...pathConfig.pathReceipts, mode: 'off' } });
  assert.doesNotMatch(stop(), splitNotice);
  assert.doesNotMatch(manual(), splitNotice);
  console.log('交付提示契约：暂存分裂仅在交付 warn 档独立提示，范围与磁盘回执隔离');

  config(pathConfig);
  const cases = 'apps/alpha/staged-deletions';
  const converted = cases + '/converted';
  const file = cases + '/retained-file';
  const link = cases + '/retained-link';
  const submodule = cases + '/retained-submodule';
  write(resolve(repo, converted), 'before converting to a directory\n');
  write(resolve(repo, file), 'remains on disk after git rm --cached\n');
  mkdirSync(resolve(repo, cases, 'link-target'));
  symlinkSync('link-target', resolve(repo, link));

  const moduleRepo = resolve(tmp, 'module-source');
  write(resolve(moduleRepo, 'input.txt'), 'submodule file\n');
  gitIn(moduleRepo, 'init', '-q');
  gitIn(moduleRepo, 'add', '--', 'input.txt');
  commit('submodule source', moduleRepo);
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '--', moduleRepo, submodule);
  assert.match(git('ls-files', '--stage', '--', submodule), /^160000 /);
  git('add', '--', converted, file, link);
  commit('stage deletion baseline');

  rmSync(resolve(repo, converted));
  write(resolve(repo, converted, 'impl.js'), 'export const value = 1;\n');
  git('add', '-A', '--', converted);
  assert.equal(git('diff', '--name-only', '--', converted), '');
  git('rm', '--cached', '--', file, link, submodule);

  for (const text of [stop(), manual()]) {
    const notice = text.match(splitNotice)?.[0] ?? '';
    assert.doesNotMatch(notice, /staged-deletions\/converted/);
    assert.match(notice, /staged-deletions\/retained-file/);
    assert.match(notice, /staged-deletions\/retained-link/);
    assert.match(notice, /staged-deletions\/retained-submodule/);
  }
  console.log('交付提示契约：同名目录容器不误报，暂存删除后残留的普通文件、目录符号链接和子模块仍提示');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
