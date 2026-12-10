import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const plugin = resolve(root, 'plugins/harness');
const { hooks } = JSON.parse(readFileSync(resolve(plugin, 'hooks/hooks.json'), 'utf8'));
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
  const init = spawnSync('git', ['init', '-q'], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr || init.error?.message);
  const run = (hook, input) => {
    assert.equal(hook.type, 'command');
    const result = spawnSync('sh', ['-c', hook.command], {
      cwd: repo, env, input, encoding: 'utf8', timeout: hook.timeout * 1_000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message || hook.command);
    assert.equal(result.stderr, '', hook.command);
    return JSON.parse(result.stdout);
  };
  const payload = (hook_event_name, fields = {}) => JSON.stringify({ cwd: repo, session_id, hook_event_name, ...fields });
  const bad = '{broken';

  const start = run(sessionStart[0], payload('SessionStart', { source: 'startup' }));
  assert.match(start.systemMessage, /回到现场/);
  assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(start.hookSpecificOutput.additionalContext, /harness 工具：/);
  assert.match(run(sessionStart[0], bad).hookSpecificOutput.additionalContext, /输入读取失败/);

  const edit = run(preToolUse[0], payload('PreToolUse', { tool_name: 'Write', tool_input: { file_path: 'docs/scenarios/a.yaml' } }));
  assert.equal(edit.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(edit.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(edit.hookSpecificOutput.permissionDecisionReason, /docs\/scenarios\/a.yaml/);
  assert.match(run(preToolUse[0], bad).systemMessage, /测试锁读取失败/);

  const stopPayload = payload('Stop', { stop_hook_active: false });
  const card = run(stop[0], stopPayload);
  assert.equal(card.decision, 'block');
  assert.match(card.reason, /未交付\.md/);
  assert.match(run(stop[0], bad).systemMessage, /交付校验读取失败/);

  const context = run(stop[1], stopPayload);
  assert.match(context.systemMessage, /^🔴.+70%/);
  assert.doesNotMatch(context.systemMessage, /脚本自己出错/);
  assert.deepEqual(run(stop[1], bad), {});
  console.log('hook 契约检查：4 个入口的正常及损坏载荷通过');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
