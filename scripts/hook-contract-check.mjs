import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const plugin = resolve(root, 'plugins/harness');
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const manifest = json(resolve(plugin, '.claude-plugin/plugin.json'));
const marketplace = json(resolve(root, '.claude-plugin/marketplace.json'));
const template = json(resolve(plugin, 'templates/.harness.json'));
const version = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)*$/;
assert.ok(typeof manifest.name === 'string' && manifest.name);
assert.match(manifest.version, version);
assert.ok(marketplace.name && marketplace.plugins.some(({ name, source }) => name === manifest.name && resolve(root, source) === plugin));
assert.match(template.templates, version);
assert.ok(typeof template.cardDir === 'string' && template.cardDir);
assert.ok(template.checks && typeof template.checks === 'object' && !Array.isArray(template.checks));
const { hooks } = json(resolve(plugin, 'hooks/hooks.json'));
assert.deepEqual(Object.keys(hooks).sort(), ['PreToolUse', 'SessionStart', 'Stop']);
const entries = (event) => hooks[event].flatMap(({ hooks }) => hooks);
const sessionStart = entries('SessionStart');
const preToolUse = entries('PreToolUse');
const stop = entries('Stop');
assert.deepEqual([sessionStart.length, preToolUse.length, stop.length], [1, 1, 2]);
assert.equal(hooks.PreToolUse[0].matcher, 'Edit|Write|MultiEdit');

const tmp = mkdtempSync(resolve(root, '.harness-hook-测试-'));
try {
  const repo = resolve(tmp, 'repo');
  const home = resolve(tmp, 'home');
  const session_id = 'contract-fixture';
  const cards = resolve(repo, 'docs/tasks');
  const logs = resolve(home, '.claude/projects/fixture');
  mkdirSync(cards, { recursive: true });
  mkdirSync(logs, { recursive: true });
  mkdirSync(resolve(repo, '.claude'));
  writeFileSync(resolve(repo, '.harness.json'), JSON.stringify({ checks: { cardOnDone: 'block', testLock: 'block' } }));
  writeFileSync(resolve(repo, 'AGENTS.md'), '# 指令\n');
  writeFileSync(resolve(repo, 'DECISIONS.md'), '# 决策\n');
  writeFileSync(resolve(cards, '未交付.md'), '# 未交付\n\n- 状态：done\n');
  writeFileSync(resolve(repo, '.claude/settings.json'), '{"autoCompactWindow":1000}');
  writeFileSync(resolve(logs, `${session_id}.jsonl`), JSON.stringify({
    type: 'assistant', message: { usage: { input_tokens: 750 }, model: 'fixture-model' },
  }) + '\n');

  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    CLAUDE_PLUGIN_ROOT: plugin, HOME: home, TMPDIR: tmp, AI_LEDGER_FILE: resolve(tmp, 'events.jsonl'),
  };
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout;
  };
  git(repo, 'init', '-q');
  const run = (hook, input) => {
    assert.equal(hook.type, 'command');
    assert.ok(Number.isFinite(hook.timeout) && hook.timeout > 0, hook.command);
    const cwd = hook === stop[1] ? repo : tmp; // Python 上下文提醒用进程目录读取项目设置。
    const result = spawnSync('sh', ['-c', hook.command], {
      cwd, env, input, encoding: 'utf8', timeout: hook.timeout * 1_000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message || hook.command);
    assert.equal(result.stderr, '', hook.command);
    return result.stdout ? JSON.parse(result.stdout) : null;
  };
  const payload = (hook_event_name, fields = {}) => JSON.stringify({ cwd: repo, session_id, hook_event_name, ...fields });
  const bad = '{broken';

  const start = run(sessionStart[0], payload('SessionStart', { source: 'startup' }));
  assert.match(start.systemMessage, /回到现场/);
  assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(start.hookSpecificOutput.additionalContext, /harness 工具：/);
  assert.match(run(sessionStart[0], bad).hookSpecificOutput.additionalContext, /输入读取失败/);

  const edit = run(preToolUse[0], payload('PreToolUse', { tool_name: 'Write', tool_input: { file_path: resolve(repo, 'docs/scenarios/a.yaml') } }));
  assert.equal(edit.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(edit.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(edit.hookSpecificOutput.permissionDecisionReason, /docs\/scenarios\/a.yaml/);
  assert.match(run(preToolUse[0], bad).systemMessage, /测试锁读取失败/);

  const stopPayload = payload('Stop', { stop_hook_active: false });
  const card = run(stop[0], stopPayload);
  assert.equal(card.decision, 'block');
  assert.match(card.reason, /未交付\.md/);
  const repeated = run(stop[0], stopPayload);
  assert.equal(repeated.decision, undefined);
  assert.match(repeated.systemMessage, /未交付\.md/);
  assert.match(run(stop[0], bad).systemMessage, /交付校验读取失败/);

  const context = run(stop[1], stopPayload);
  assert.match(context.systemMessage, /^🔴.+70%/);
  assert.doesNotMatch(context.systemMessage, /脚本自己出错/);
  assert.deepEqual(run(stop[1], bad), {});

  for (const cwd of [resolve(repo, 'deleted-worktree'), resolve(repo, '.git')]) {
    const degraded = run(sessionStart[0], payload('SessionStart', { cwd }));
    assert.match(degraded.systemMessage, /项目范围读不了/);
    assert.match(degraded.hookSpecificOutput?.additionalContext ?? '', /在跑的外部活/);
    const stopped = run(stop[0], payload('Stop', { cwd }));
    assert.match(stopped?.systemMessage ?? '', /项目范围读不了/);
    assert.equal(stopped.decision, undefined);
    const edited = run(preToolUse[0], payload('PreToolUse', { cwd, tool_name: 'Write', tool_input: { file_path: 'docs/scenarios/a.yaml' } }));
    assert.match(edited?.systemMessage ?? '', /项目范围读不了/);
    assert.equal(edited.hookSpecificOutput, undefined);
  }

  const createProject = (name, label) => {
    const scope = resolve(repo, 'apps', name);
    const cardPath = resolve(scope, 'work/cards');
    const cwd = resolve(scope, 'src/deep');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(cardPath, { recursive: true });
    const config = { cardDir: 'work/cards', budgets: { activeCards: 0 }, checks: { testLock: 'block' } };
    writeFileSync(resolve(scope, '.harness.json'), JSON.stringify(config));
    writeFileSync(resolve(scope, 'AGENTS.md'), '# 指令\n');
    writeFileSync(resolve(scope, 'DECISIONS.md'), '# 决策\n');
    writeFileSync(resolve(cardPath, '未交付.md'), `# ${label}简报\n\n- 状态：done\n`);
    writeFileSync(resolve(cardPath, `${label}.md`), `# 开工\n\n- 状态：active\n\n## 交接\n- 等你：${label}确认\n`);
    return { scope, cardPath, cwd, config };
  };
  writeFileSync(resolve(cards, '根.md'), '# 根\n\n- 状态：active\n\n## 交接\n- 等你：根项目确认\n- 改测试：根项目豁免理由\n');
  const child = createProject('child', '子项目');
  const sibling = createProject('sibling', '同级项目');
  const childConfig = resolve(child.scope, '.harness.json');
  const runScript = (script, cwd, args = []) => spawnSync(process.execPath, [resolve(plugin, 'scripts', script), ...args], { cwd, env, encoding: 'utf8' });
  git(repo, 'add', '--', 'apps/child/work/cards/子项目.md');
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'committed child card');
  writeFileSync(resolve(child.cardPath, '未提交.md'), '# 工作区卡\n\n- 状态：active\n\n## 交接\n- 等你：工作区确认\n');
  const childStart = run(sessionStart[0], payload('SessionStart', { cwd: child.cwd }));
  assert.match(childStart.systemMessage, /等你 2 条/);
  assert.match(childStart.hookSpecificOutput.additionalContext, /子项目确认/);
  assert.match(childStart.hookSpecificOutput.additionalContext, /工作区确认/);
  assert.match(childStart.systemMessage, /进行中的卡 2 张 \/ 0/);
  assert.match(childStart.systemMessage, /1 张卡完成/);
  assert.doesNotMatch(childStart.hookSpecificOutput.additionalContext, /根项目确认|同级项目确认/);

  for (const { cwd } of [child, sibling]) {
    const scopedStop = run(stop[0], payload('Stop', { cwd }));
    assert.equal(scopedStop.decision, 'block', '同会话下另一个配置范围的同名卡仍要校验');
    assert.match(scopedStop.reason, /work\/cards\/未交付\.md/);
  }
  const target = resolve(child.scope, 'docs/scenarios/a.yaml');
  const editChild = (filePath = target) => run(preToolUse[0], payload('PreToolUse', { tool_name: 'Write', tool_input: { file_path: filePath } }));
  assert.equal(editChild().hookSpecificOutput.permissionDecision, 'deny', '跨项目绝对路径要用编辑目标的配置');
  assert.equal(editChild(resolve(child.scope, 'docs/scenarios/new/deep/a.yaml')).hookSpecificOutput.permissionDecision, 'deny');
  writeFileSync(childConfig, '{"optOut":true}');
  assert.equal(editChild(), null, '编辑目标的 optOut 应优先于根仓配置');
  writeFileSync(childConfig, JSON.stringify(child.config));
  writeFileSync(resolve(child.cardPath, '豁免.md'), '# 豁免\n\n- 状态：active\n\n## 契约\n- 改测试：子项目豁免理由\n');
  assert.match(editChild().systemMessage, /work\/cards\/豁免\.md.*子项目豁免理由/);

  const childBrief = runScript('briefs.mjs', child.cwd, ['--mark']);
  assert.equal(childBrief.status, 0, childBrief.stderr);
  assert.match(childBrief.stdout, /子项目简报/);
  assert.doesNotMatch(childBrief.stdout, /同级项目简报/);
  assert.doesNotMatch(runScript('briefs.mjs', child.cwd).stdout, /子项目简报/);
  assert.match(runScript('briefs.mjs', sibling.cwd).stdout, /同级项目简报/);
  assert.match(runScript('briefs.mjs', repo).stdout, /未交付/);

  const worktree = resolve(tmp, 'linked');
  git(repo, 'worktree', 'add', '--detach', '-q', worktree, 'HEAD');
  const linkedChild = resolve(worktree, 'apps/child');
  writeFileSync(resolve(linkedChild, '.harness.json'), JSON.stringify(child.config));
  writeFileSync(resolve(linkedChild, 'work/cards/工作树简报.md'), '# 工作树简报\n\n- 状态：done\n');
  const linkedStart = run(sessionStart[0], payload('SessionStart', { cwd: linkedChild }));
  assert.match(linkedStart.hookSpecificOutput.additionalContext, /子项目确认/);
  assert.doesNotMatch(linkedStart.hookSpecificOutput.additionalContext, /工作区确认/);
  const linkedBrief = runScript('briefs.mjs', linkedChild, ['--mark']);
  assert.equal(linkedBrief.status, 0, linkedBrief.stderr);
  assert.match(linkedBrief.stdout, /工作树简报/);
  assert.doesNotMatch(linkedBrief.stdout, /子项目简报/);
  assert.equal(existsSync(resolve(worktree, '.harness/brief-seen.d')), true);

  const preview = runScript('init.mjs', child.cwd, ['--dry-run']);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /将新建：.*work\/cards\/_模板\.md/);
  assert.equal(existsSync(resolve(child.cardPath, '_模板.md')), false);
  const conflict = runScript('init.mjs', child.cwd, ['--card-dir', 'elsewhere']);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /cardDir 冲突/);
  assert.equal(existsSync(resolve(child.scope, 'PROJECT.md')), false);
  const applied = runScript('init.mjs', child.cwd);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(existsSync(resolve(child.cardPath, '_模板.md')), true);
  assert.deepEqual(json(childConfig), child.config);
  assert.equal(existsSync(resolve(repo, 'PROJECT.md')), false);

  const independent = resolve(child.scope, 'independent');
  mkdirSync(independent);
  git(independent, 'init', '-q');
  assert.doesNotMatch(run(sessionStart[0], payload('SessionStart', { cwd: independent })).hookSpecificOutput.additionalContext, /子项目确认/);
  assert.equal(run(stop[0], payload('Stop', { cwd: independent })), null);

  symlinkSync(sibling.cardPath, resolve(child.scope, 'alias'));
  for (const [config, diagnostic] of [
    ['{bad', /读不了/], ['{"optOut":true}', /optOut/], ['{"cardDir":"missing"}', /任务卡目录不存在/],
    ['{"cardDir":"../sibling/work/cards"}', /cardDir 超出项目目录/], ['{"cardDir":"alias"}', /cardDir 超出项目目录/],
  ]) {
    writeFileSync(childConfig, config);
    const result = run(sessionStart[0], payload('SessionStart', { cwd: child.cwd }));
    assert.match(result.systemMessage, diagnostic);
    assert.doesNotMatch(result.hookSpecificOutput.additionalContext, /根项目确认|子项目确认|同级项目确认/);
    assert.match(runScript('briefs.mjs', child.cwd).stdout, diagnostic);
    const stopped = run(stop[0], payload('Stop', { cwd: child.cwd, session_id: 'fallback-check' }));
    assert.equal(stopped?.decision, undefined);
    if (stopped) assert.match(stopped.systemMessage, diagnostic);
  }

  mkdirSync(resolve(child.scope, 'docs/协作/任务'), { recursive: true });
  writeFileSync(resolve(child.scope, 'docs/协作/任务/旧卡.md'), '# 旧卡\n\n- 状态：active\n\n## 交接\n- 等你：旧目录确认\n');
  writeFileSync(childConfig, '{}');
  const defaultScope = run(sessionStart[0], payload('SessionStart', { cwd: child.cwd }));
  assert.match(defaultScope.hookSpecificOutput.additionalContext, /cardDir 默认为 docs\/tasks/);
  assert.doesNotMatch(defaultScope.hookSpecificOutput.additionalContext, /旧目录确认/);
  const delivery = resolve(tmp, 'delivery');
  const deliveryCards = resolve(delivery, 'custom [cards]');
  const cardPath = 'custom [cards]/本次交付.md';
  const commit = (message) => git(delivery, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
  const deliveryStop = (cwd, id) => run(stop[0], payload('Stop', { cwd, session_id: id }));
  mkdirSync(deliveryCards, { recursive: true });
  git(delivery, 'init', '-q');
  writeFileSync(resolve(delivery, '.gitignore'), '.harness/\n');
  writeFileSync(resolve(delivery, '.harness.json'), JSON.stringify({ cardDir: 'custom [cards]' }));
  const active = '# 本次交付\n- 状态：active\n';
  const incomplete = '# 本次交付\n- 状态：done\n';
  writeFileSync(resolve(delivery, cardPath), incomplete);
  git(delivery, '--literal-pathspecs', 'add', '--', cardPath);
  assert.equal(deliveryStop(delivery, 'staged-done-with-no-head')?.decision, 'block');
  writeFileSync(resolve(delivery, cardPath), active);
  git(delivery, 'add', '--', '.');
  commit('active card');
  writeFileSync(resolve(delivery, cardPath), incomplete);
  assert.equal(deliveryStop(delivery, 'unstaged-done')?.decision, 'block');
  git(delivery, '--literal-pathspecs', 'add', '--', cardPath);
  assert.equal(deliveryStop(delivery, 'staged-done')?.decision, 'block');
  writeFileSync(resolve(delivery, cardPath), active);
  assert.equal(deliveryStop(delivery, 'reverted-in-worktree'), null);
  const fence = String.fromCharCode(96).repeat(3);
  writeFileSync(resolve(delivery, cardPath), '# 示例\n\n' + fence + '\n- 状态：done\n' + fence + '\n');
  assert.equal(deliveryStop(delivery, 'example-done'), null);
  git(delivery, '--literal-pathspecs', 'restore', '--staged', '--', cardPath);
  writeFileSync(resolve(delivery, cardPath), active);
  const newCard = resolve(deliveryCards, '新卡.md');
  writeFileSync(newCard, incomplete);
  assert.match(deliveryStop(delivery, 'untracked-done')?.reason ?? '', /新卡\.md/);
  const old = new Date(Date.now() - 7 * 3600_000);
  utimesSync(newCard, old, old);
  assert.equal(deliveryStop(delivery, 'old-done'), null);
  rmSync(newCard);

  const receipt = runScript('receipt.mjs', delivery, ['--', process.execPath, '-e', '']);
  assert.equal(receipt.status, 0, receipt.stderr);
  const id = receipt.stdout.match(/R-\d{4}-\d{4}-[0-9a-f]{3}/)?.[0];
  assert.ok(id, receipt.stdout);
  const finished = incomplete + [
    '', '## 契约', '- 验收剧本：输入可通过', '- 改什么：演示改动', '- 保住什么：原有分支',
    '', '## 同类扫描', '- 同类扫描：检查其他视图沿用默认', '- 判定：样例补丁',
    '', '## 证据', '- [已验证] 回执 ' + id,
    '', '## 类别债', '- 无', '', '## 交接', '- 别重做：沿用默认', '',
  ].join('\n');
  writeFileSync(resolve(delivery, cardPath), finished);
  git(delivery, '--literal-pathspecs', 'add', '--', cardPath);
  commit('completed card with local receipt');
  assert.equal(deliveryStop(delivery, 'commit-before-stop'), null);
  const missingEvidence = finished.replace(id, 'R-0101-0000-fff');
  writeFileSync(resolve(delivery, cardPath), missingEvidence);
  assert.equal(deliveryStop(delivery, 'edited-historical-card'), null);
  git(delivery, '--literal-pathspecs', 'restore', '--', cardPath);
  git(delivery, '--literal-pathspecs', 'mv', '--', cardPath, 'custom [cards]/已归类.md');
  writeFileSync(resolve(deliveryCards, '已归类.md'), missingEvidence);
  assert.equal(deliveryStop(delivery, 'renamed-historical-card'), null);
  git(delivery, '--literal-pathspecs', 'mv', '--', 'custom [cards]/已归类.md', cardPath);
  const deliveryLinked = resolve(tmp, 'delivery-linked');
  git(delivery, 'worktree', 'add', '--detach', '-q', deliveryLinked, 'HEAD');
  assert.equal(git(deliveryLinked, 'status', '--porcelain'), '');
  assert.equal(deliveryStop(deliveryLinked, 'checked-out-done-cite'), null);
  writeFileSync(resolve(deliveryLinked, '.harness.json'),
    JSON.stringify({ cardDir: 'custom [cards]', checks: { receipts: 'require' } }));
  assert.equal(deliveryStop(deliveryLinked, 'checked-out-done-require'), null);
  const manual = runScript('card-check.mjs', deliveryLinked, [cardPath]);
  assert.equal(manual.status, 1, manual.stderr);
  assert.match(manual.stdout, /找不到回执.*当前工作树本地/);
  writeFileSync(resolve(deliveryLinked, 'custom [cards]/另结新卡.md'), finished);
  assert.match(deliveryStop(deliveryLinked, 'linked-local-done')?.reason ?? '', /找不到回执.*当前工作树本地/);
  writeFileSync(newCard, incomplete);
  git(delivery, 'add', '--', '.');
  commit('done card committed before the hook');
  assert.equal(deliveryStop(delivery, 'committed-with-missing-evidence'), null);
  writeFileSync(resolve(delivery, '.git/index'), 'broken index');
  assert.match(deliveryStop(delivery, 'unreadable-git-state')?.systemMessage ?? '', /无法判定本地任务卡是否转为 done/);

  console.log('hook 契约及寻址检查：4 个入口、嵌套项目、简报、接入和本地结卡通过');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
