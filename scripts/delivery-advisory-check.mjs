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
const git = (...args) => {
  const result = run(repo, 'git', args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const commit = (message) => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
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
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
