import { posix, relative, sep } from 'node:path';
import { deliveryChanges, projectPath } from './delivery-scope.mjs';
import { matchesAny } from './test-lock.mjs';
import { verifyReceipt } from './receipt.mjs';
import { bindingWarning } from './receipt-fingerprint.mjs';

const words = (value) => Array.isArray(value) && value.every((word) => typeof word === 'string' && word.trim());
const globs = (value) => words(value) && value.every((glob) => !glob.startsWith('/') && !glob.split('/').includes('..'));

function parseRule(root, value) {
  if (!value || !globs(value.paths) || !value.paths.length || !words(value.commandPrefix) || !value.commandPrefix.length) return null;
  const exclude = value.exclude ?? [];
  const cwd = value.cwd ?? '.';
  if (typeof cwd !== 'string' || !projectPath(root, cwd) || !globs(exclude)) return null;
  return { paths: value.paths, exclude, prefix: value.commandPrefix, cwd: projectPath(root, cwd) };
}

function resultIssue(root, rule, records, ids, current, matched, removed) {
  const issues = new Set();
  for (const id of ids) {
    const record = records.get(id);
    const receipt = record?.receipt;
    if (!receipt || receipt.kind === 'manual') continue;
    const cwd = projectPath(root, receipt.scope?.cwdPath ?? (relative(root, receipt.cwd) || '.'));
    if (cwd !== rule.cwd || !rule.prefix.every((word, index) => receipt.cmd[index] === word)) continue;
    if (verifyReceipt(root, id, { record }).length) {
      issues.add('匹配回执未通过执行校验');
      continue;
    }
    if (receipt.resultSummary?.status !== 'valid' || receipt.counts?.parser !== 'result-v1'
      || receipt.counts.passed <= 0 || receipt.counts.failed !== 0) {
      issues.add('匹配回执缺少有效的 HARNESS_RESULT 通过结果');
      continue;
    }
    const stale = bindingWarning(receipt, current);
    if (stale) {
      issues.add(stale);
      continue;
    }
    const repoPrefix = (receipt.scope?.projectPath ?? '').split(sep).join('/');
    const files = current().files;
    if (matched.some((path) => !removed.has(path) && !files?.has(posix.join(repoPrefix, path)))) {
      issues.add('回执的内容指纹未覆盖命中路径');
      continue;
    }
    return null;
  }
  return issues.size ? [...issues].slice(0, 3).join('；') : '证据中缺少匹配命令和执行目录的回执';
}

export function pathReceiptWarnings(root, config, exactExclusions, records, evidenceIds, current, samples, base) {
  if (!Array.isArray(config.rules)) return ['路径回执：rules 须为规则列表'];
  if (!config.rules.length) return [];
  const warnings = [];
  const rules = [];
  for (const [i, rule] of config.rules.entries()) {
    const parsed = parseRule(root, rule);
    if (parsed) rules.push(parsed);
    else warnings.push('路径回执：第 ' + (i + 1) + ' 条规则的 paths、commandPrefix、cwd 或 exclude 无效');
  }
  if (!rules.length) return warnings;
  const changes = deliveryChanges(root, samples, base);
  if (changes.issue) return [...warnings, '路径回执：' + changes.issue];
  const excluded = new Set(Array.isArray(exactExclusions)
    ? exactExclusions.filter((path) => typeof path === 'string').map((path) => projectPath(root, path)) : []);
  for (const rule of rules) {
    const matched = [...changes.paths].filter((path) => matchesAny(path, rule.paths) && !matchesAny(path, rule.exclude));
    if (!matched.length) continue;
    const issue = matched.some((path) => excluded.has(path)) ? '命中路径被 receiptScope.exclude 排除，无法证明其内容时效'
      : resultIssue(root, rule, records, evidenceIds, current, matched, changes.removed);
    if (issue) {
      const files = matched.slice(0, 3).map((path) => JSON.stringify(path)).join('、');
      const more = matched.length > 3 ? '（另 ' + (matched.length - 3) + ' 个）' : '';
      warnings.push('路径回执：工作区改动 ' + files + more + '；需要在 ' + rule.cwd + ' 运行 '
        + JSON.stringify(rule.prefix) + ' 并引用匹配的绿回执。' + issue);
    }
  }
  return warnings;
}
