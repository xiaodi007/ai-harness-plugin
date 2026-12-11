#!/usr/bin/env node
// 可信执行回执：由本脚本自己起子进程、拿真实退出码、解析通过/失败/跳过数，写进 .harness/receipts/ 并打印一行可贴进任务卡的摘要。
// 退出码透传（--expect-fail 时反转）。verifyReceipt 供 card-check 核对引用。
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, lstatSync, realpathSync, readdirSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import assert from 'node:assert/strict';
import { inside, resolveProject } from './project-scope.mjs';
import { bindingSummary, bindWorktree, sampleWorktree } from './receipt-fingerprint.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const RECEIPT_DIR = '.harness/receipts';
export const RECEIPT_ID = /\bR-\d{4}-\d{4}-[0-9a-f]{3}\b/g;
export const MANUAL_REFERENCE = /\s+·\s*签收 (R-\d{4}-\d{4}-[0-9a-f]{3})$/;
export const MANUAL_CLAIM = /人工\s*[:：]\s*\S/;
const KEEP = 8 * 1024 * 1024;
const TAIL = 4096;
const RESULT_PREFIX = 'HARNESS_RESULT ';
const RESULT_LIMIT = 4096;
const countFields = ['passed', 'failed', 'skipped'];
const nonnegativeInteger = (value) => Number.isSafeInteger(value) && value >= 0;
const localPath = (root, path) => relative(root, path) || '.';

const gitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_OPTIONAL_LOCKS: '0' });
const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv() });
const strip = (text) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

// 常见测试框架的摘要行；认不出返回 null（回执里标「未解析」，不猜）。
export function parseCounts(raw) {
  const text = strip(raw);
  const num = (re) => { const m = text.match(re); return m ? Number(m[1]) : 0; };
  let m;
  // vitest：Tests  1 failed | 11 passed | 2 skipped (14)
  const vitest = [...text.matchAll(/^\s*Tests\s+((?:\d+ \w+(?: \| )?)+)\s*\(\d+\)/gm)].at(-1);
  if (vitest) {
    const part = (word) => Number(vitest[1].match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
    return { passed: part('passed'), failed: part('failed'), skipped: part('skipped') + part('todo'), parser: 'vitest' };
  }
  // jest：Tests:       1 failed, 2 skipped, 10 passed, 13 total
  if ((m = [...text.matchAll(/^Tests:\s+(.+total)\s*$/gm)].at(-1))) {
    const part = (word) => Number(m[1].match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
    return { passed: part('passed'), failed: part('failed'), skipped: part('skipped') + part('todo'), parser: 'jest' };
  }
  // pytest：=== 10 passed, 2 skipped, 1 failed in 0.52s ===（也有只剩「no tests ran」）
  if ((m = [...text.matchAll(/^=+ (.*?(?:passed|failed|skipped|error|errors|no tests ran).*?) in [\d.]+s.*=+\s*$/gm)].at(-1))) {
    const part = (word) => Number(m[1].match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
    return { passed: part('passed'), failed: part('failed') + part('errors?'), skipped: part('skipped') + part('xfailed') + part('deselected'), parser: 'pytest' };
  }
  // cargo test：每个测试二进制一行 test result，求和。
  const cargo = [...text.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/gm)];
  if (cargo.length) return cargo.reduce((sum, r) => ({ ...sum, passed: sum.passed + Number(r[1]), failed: sum.failed + Number(r[2]), skipped: sum.skipped + Number(r[3]) }), { passed: 0, failed: 0, skipped: 0, parser: 'cargo' });
  // unittest：Ran 5 tests in 0.01s / OK (skipped=1) 或 FAILED (failures=1, errors=1, skipped=1)
  if ((m = [...text.matchAll(/^Ran (\d+) tests? in [\d.]+s\s*\n+\s*(OK|FAILED)(?: \(([^)]*)\))?/gm)].at(-1))) {
    const part = (word) => Number(m[3]?.match(new RegExp(`${word}=(\\d+)`))?.[1] ?? 0);
    const skipped = part('skipped') + part('expected failures');
    const failed = part('failures') + part('errors') + part('unexpected successes');
    return { passed: Number(m[1]) - skipped - failed, failed, skipped, parser: 'unittest' };
  }
  // node:test（TAP 摘要）
  if (/^# (?:pass|tests) \d+/m.test(text)) return { passed: num(/^# pass (\d+)/m), failed: num(/^# fail (\d+)/m), skipped: num(/^# skipped (\d+)/m) + num(/^# todo (\d+)/m), parser: 'node-test' };
  // go test -v：逐条 --- PASS/FAIL/SKIP
  const go = { passed: (text.match(/^\s*--- PASS:/gm) ?? []).length, failed: (text.match(/^\s*--- FAIL:/gm) ?? []).length, skipped: (text.match(/^\s*--- SKIP:/gm) ?? []).length };
  if (go.passed + go.failed + go.skipped) return { ...go, parser: 'go' };
  return null;
}

export function anomalies(exit, counts, output) {
  const out = [];
  if (counts) {
    const total = counts.passed + counts.failed + counts.skipped;
    if (total === 0) out.push('跑了 0 个用例');
    else if (counts.skipped * 2 > total) out.push(`跳过过半（${counts.skipped}/${total}）`);
    if (exit === 0 && counts.failed > 0) out.push(`退出码 0 但有 ${counts.failed} 个失败`);
    if (counts.passed === 0 && counts.failed === 0 && total > 0) out.push('全部跳过');
  }
  if (exit === 0 && !counts?.failed && /^\s*(?:FAIL|FAILED)\b/m.test(strip(output))) out.push('退出码 0 但输出里有 FAIL 行');
  return out;
}

// 两个流分别按行处理。重复摘要即使已被正文缓冲淘汰，也会被发现。
function summaryReader() {
  let matches = 0;
  let summary;
  function takeLine(line) {
    if (!line.startsWith(RESULT_PREFIX)) return;
    matches++;
    summary = line;
  }
  return {
    stream() {
      const decoder = new StringDecoder('utf8');
      let line = '';
      function write(text) {
        const parts = text.split('\n');
        for (const part of parts.slice(0, -1)) {
          takeLine((line + part).slice(0, RESULT_LIMIT + 1));
          line = '';
        }
        line = (line + parts.at(-1)).slice(0, RESULT_LIMIT + 1);
      }
      return {
        write(chunk) { write(decoder.write(chunk)); },
        end() { write(decoder.end()); takeLine(line); },
      };
    },
    result(exit) {
      if (!matches) return { status: 'missing' };
      if (matches > 1) return { status: 'invalid', issue: '结果摘要重复' };
      let data;
      try { data = JSON.parse(summary.slice(RESULT_PREFIX.length)); } catch { /* 统一报告格式错误 */ }
      if (summary.length > RESULT_LIMIT || data?.version !== 1 || !nonnegativeInteger(data?.exit)
        || !countFields.every((key) => nonnegativeInteger(data[key]))) {
        return { status: 'invalid', issue: '结果摘要格式无效（需要版本 1、退出码及通过/失败/跳过计数）' };
      }
      if (data.exit !== exit || (exit === 0) !== (data.failed === 0)) {
        return { status: 'invalid', issue: '结果摘要与实际退出码矛盾' };
      }
      const { passed, failed, skipped } = data;
      return { status: 'valid', counts: { passed, failed, skipped, parser: 'result-v1' } };
    },
  };
}

function executionFault(receipt) {
  if (receipt.errorCode === 'ETIMEDOUT') return '命令执行超时（ETIMEDOUT）';
  if (receipt.error) return `命令没能启动：${receipt.errorCode ?? receipt.error}`;
  if (receipt.signal) return `命令被信号 ${receipt.signal} 终止`;
  return null;
}

function nodeCollectionFault(text) {
  const lines = text.split('\n');
  let commentsStart = 0;
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('#')) {
      commentsStart = index + 1;
      continue;
    }
    // Node 的顶层异常以进程版本结尾，随后才是 TAP 的文件级失败。
    const title = line.match(/^# Subtest: (.+)$/)?.[1];
    if (!title || !/^# Node\.js v\d+\.\d+\.\d+/.test(lines[index - 1] ?? '')) continue;
    const failed = lines[index + 1]?.match(/^not ok \d+ - (.+)$/)?.[1];
    if (failed !== title || lines[index + 2] !== '  ---') continue;
    let end = index + 3;
    while (lines[end]?.startsWith('  ') && lines[end] !== '  ...') end++;
    if (lines[end] !== '  ...' || !lines.slice(index + 3, end).includes("  code: 'ERR_TEST_FAILURE'")) continue;
    const diagnostics = lines.slice(commentsStart, index);
    if (diagnostics.some((entry) => entry.startsWith('# Error [ERR_MODULE_NOT_FOUND]:'))) return 'Node ERR_MODULE_NOT_FOUND';
    if (diagnostics.some((entry) => /^# +code: 'MODULE_NOT_FOUND',?$/.test(entry))) return 'Node MODULE_NOT_FOUND';
    if (diagnostics.some((entry) => entry.startsWith('# SyntaxError:'))) return 'Node SyntaxError';
  }
  return null;
}

function detectCollectionFault(output, parser) {
  if (!output) return null;
  const text = strip(output).replace(/\r\n/g, '\n');
  if (parser === 'node-test') return nodeCollectionFault(text);
  if (parser !== 'pytest' && parser != null) return null;
  // pytest -q 的末行没有等号，仍可用明确的收集标记与错误统计交叉验证。
  const collecting = /^_+ ERROR collecting .+ _+$|^!+ Interrupted: \d+ errors? during collection !+$/m;
  const errors = /^(?:=+ )?(?=[^\n]*\b[1-9]\d* errors?\b)\d+[^\n]* in [\d.]+s(?: .*)?$/m;
  return collecting.test(text) && errors.test(text) ? 'pytest 测试收集失败' : null;
}

function collectionFault(receipt) {
  if (receipt.exit === 0 || receipt.resultSummary !== undefined) return null;
  return receipt.collectionFault ?? detectCollectionFault(receipt.tail, receipt.counts?.parser);
}

function outcome(receipt) {
  if (executionFault(receipt)) return 'execution-fault';
  if (receipt.exit === 0) return 'passed';
  if (collectionFault(receipt)) return 'collection-fault';
  if (receipt.resultSummary?.status !== undefined && receipt.resultSummary.status !== 'valid') return 'unresolved';
  return nonnegativeInteger(receipt.counts?.failed) && receipt.counts.failed > 0 ? 'check-failed' : 'unresolved';
}

export function stamp(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`;
}

export function summaryLine(receipt) {
  const c = receipt.counts;
  const counts = c ? `${c.passed} 通过 ${c.skipped} 跳过 ${c.failed} 失败` : '用例数未解析';
  const head = receipt.head ? `HEAD ${receipt.head.slice(0, 7)}${receipt.dirty ? '+改动' : ''}` : '无 git';
  const flag = receipt.anomalies.length ? ` · ⚠ ${receipt.anomalies.join('；')}` : '';
  const result = outcome(receipt);
  const calib = receipt.expectFail && result === 'check-failed' ? ' · 校准通过：确认检查失败'
    : receipt.expectFail && receipt.exit === 0 ? ' · ✗ 校准失败：预期失败却退出 0' : '';
  const unresolved = result === 'unresolved' ? ' · 非零退出，缺少可核对的失败证据' : '';
  const collection = result === 'collection-fault' ? ' · 加载或收集故障：' + collectionFault(receipt) : '';
  const binding = receipt.binding ? ` · ${bindingSummary(receipt.binding)}（采样 ${receipt.binding.fingerprintMs}ms）` : '';
  return `回执 ${receipt.id}: exit ${receipt.exit} · ${counts} · ${head} · ${Math.round(receipt.durationMs / 1000)}s${flag}${calib}${unresolved}${collection}${binding}`;
}

// .harness/ 下的子目录；第一次建时写 .gitignore（只放过基线文件），回执、变异记录、测试锁日志都不进库。
export function harnessDir(root, sub) {
  const dir = resolve(root, '.harness', sub);
  mkdirSync(dir, { recursive: true });
  const ignore = resolve(root, '.harness/.gitignore');
  try { writeFileSync(ignore, '*\n!.gitignore\n!invariants-baseline.json\n', { flag: 'wx' }); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return dir;
}

export function writeReceipt(root, receipt) {
  checkReceiptDirectory(root, { allowMissing: true });
  const dir = harnessDir(root, 'receipts');
  writeFileSync(resolve(dir, `${receipt.id}.json`), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
}

function saveReceipt(root, receipt, started) {
  for (let attempt = 0; attempt < 16; attempt++) {
    receipt.id = 'R-' + stamp(started) + '-' + randomBytes(2).toString('hex').slice(0, 3);
    try {
      writeReceipt(root, receipt);
      return receipt;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('无法分配新的回执编号');
}

async function attest(card, claim) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI
    || process.env.CLAUDECODE || process.env.CLAUDE_CODE_SESSION_ID || process.env.HARNESS_SESSION_ID) {
    throw new Error('人工签收需由维护者在独立交互终端确认');
  }
  const cardPath = realpathSync(card);
  const project = resolveProject(dirname(cardPath));
  const { root, gitRoot } = project;
  if (project.status !== 'configured' || project.cards.status !== 'ready'
    || !inside(resolve(root, project.cards.dir), cardPath) || !cardPath.endsWith('.md') || !lstatSync(cardPath).isFile()) {
    throw new Error('请选择已接入项目卡目录中的 Markdown 任务卡');
  }
  if (!claim || !MANUAL_CLAIM.test(claim) || MANUAL_REFERENCE.test(claim) || /[\u0000-\u001f\u007f]/.test(claim)) {
    throw new Error('请提供证据行中 [已验证] 后面完整的「人工：」说明');
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const approval = await prompt.question('任务卡 ' + relative(root, cardPath) + '\n人工验收 ' + claim + '\n输入 SIGN 确认：');
    if (approval.trim() !== 'SIGN') throw new Error('人工签收已取消');
  } finally { prompt.close(); }
  const time = new Date();
  const receipt = saveReceipt(root, {
    kind: 'manual', root, cwd: root, gitRoot, card: relative(root, cardPath),
    claim, signedAt: time.toISOString(),
  }, time);
  console.log('- [已验证] ' + claim + ' · 签收 ' + receipt.id);
}

const ARCHIVE_MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;

export function matchesManualCard(signedPath, cardPath, project) {
  if (!cardPath || !project) return false;
  const { root, cards } = project;
  if (signedPath === relative(root, cardPath)) return true;
  if (cards?.status !== 'ready') return false;
  const cardDir = resolve(root, cards.dir);
  const parts = relative(cardDir, cardPath).split(sep);
  const name = parts.at(-1);
  if (parts[0] !== 'archive' || !(parts.length === 2 || (parts.length === 3 && ARCHIVE_MONTH.test(parts[1])))) return false;
  const original = resolve(cardDir, name);
  if (signedPath !== relative(root, original)) return false;
  const archive = resolve(cardDir, 'archive');
  try {
    if (lstatSync(original, { throwIfNoEntry: false })) return false;
    const months = readdirSync(archive, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && ARCHIVE_MONTH.test(entry.name))
      .map((entry) => resolve(archive, entry.name));
    // 同名副本不能继承签收。只检查产品支持的平铺及按月归档位置。
    return [archive, ...months].every((dir) => {
      const candidate = resolve(dir, name);
      return candidate === cardPath || !lstatSync(candidate, { throwIfNoEntry: false });
    });
  } catch { return false; }
}

function checkReceiptDirectory(root, { allowMissing = false } = {}) {
  for (const name of ['.harness', RECEIPT_DIR]) {
    const path = resolve(root, name);
    try {
      if (!lstatSync(path).isDirectory()) throw new Error(`${name} 必须是项目内的实际目录`);
    } catch (error) {
      if (allowMissing && error.code === 'ENOENT') return;
      throw error;
    }
  }
}

// 跑回执的会话：HARNESS_SESSION_ID（手动或别的 agent 指定）优先，其次 Claude Code 给 Bash 的 CLAUDE_CODE_SESSION_ID；都没有记 null。
export function sessionId(env = process.env) {
  return env.HARNESS_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || null;
}


// 跑命令：输出原样转给终端，同时留尾部和用于解析的正文。
export async function run(argv, {
  cwd = process.cwd(), root: explicitRoot, expectFail = false, resultSummary = false, quiet = false,
} = {}) {
  const requested = explicitRoot === undefined ? cwd : resolve(canonical(cwd), explicitRoot);
  const project = resolveProject(requested);
  if (project.issue) throw new Error(project.issue);
  const { root, gitRoot } = project;
  if (explicitRoot !== undefined && (project.status !== 'configured' || project.cwd !== root || requested !== root)) {
    throw new Error('--root 必须指向带有效 .harness.json 的实际项目配置根');
  }
  checkReceiptDirectory(root, { allowMissing: true });
  const before = sampleWorktree(project);
  const started = new Date();
  let body = '';
  const summary = resultSummary ? summaryReader() : null;
  const child = spawn(argv[0], argv.slice(1), { cwd: project.cwd, stdio: ['inherit', 'pipe', 'pipe'] });
  const take = (stream, sink) => {
    const parser = summary?.stream();
    stream.on('data', (chunk) => {
      if (!quiet) sink.write(chunk);
      parser?.write(chunk);
      body = (body + chunk.toString()).slice(-KEEP);
    });
    stream.on('end', () => parser?.end());
  };
  take(child.stdout, process.stdout);
  take(child.stderr, process.stderr);
  let error;
  const { exitCode, signal } = await new Promise((done) => {
    child.on('error', (failure) => { error = failure; });
    child.on('close', (exitCode, signal) => done({ exitCode, signal }));
  });
  const ended = new Date();
  const binding = bindWorktree(before, sampleWorktree(project, before));
  const head = gitRoot && git(gitRoot, ['rev-parse', 'HEAD']);
  const dirty = gitRoot && git(gitRoot, ['status', '--porcelain=v1', '--untracked-files=normal']);
  const exit = error ? 127 : (exitCode ?? 128);
  const receipt = {
    cmd: argv, cwd: project.cwd, root,
    scope: {
      version: 1, configRoot: project.configPath ? root : null, gitRoot,
      projectPath: gitRoot ? localPath(gitRoot, root) : null,
      cwdPath: localPath(root, project.cwd),
    },
    head: head?.status === 0 ? head.stdout.trim() : null,
    dirty: dirty?.status === 0 ? Boolean(dirty.stdout.trim()) : null,
    startedAt: started.toISOString(), endedAt: ended.toISOString(), durationMs: ended - started,
    session: sessionId(),
    exit, exitCode: error ? null : exitCode, signal, error: error ? String(error.message ?? error) : null,
    errorCode: error?.code ?? null, expectFail, binding,
    runtime: { node: process.version, platform: process.platform },
    tail: strip(body).slice(-TAIL),
  };
  const fault = executionFault(receipt);
  const { counts, ...summaryStatus } = summary && !fault ? summary.result(exit) : {};
  if (summary) receipt.resultSummary = fault ? { status: 'ignored' } : summaryStatus;
  receipt.counts = fault ? null : summary ? (counts ?? null) : parseCounts(body);
  if (!fault && !summary && exit !== 0) {
    const collection = detectCollectionFault(body, receipt.counts?.parser);
    if (collection) receipt.collectionFault = collection;
  }
  receipt.outcome = outcome(receipt);
  receipt.anomalies = fault ? [fault] : anomalies(exit, receipt.counts, body);
  if (summaryStatus.issue) receipt.anomalies.push(summaryStatus.issue);
  return saveReceipt(root, receipt, started);
}

function receiptShape(receipt, id) {
  const scope = receipt?.scope;
  return receipt?.id === id && nonnegativeInteger(receipt.exit)
    && Array.isArray(receipt.cmd) && receipt.cmd.length > 0 && receipt.cmd.every((arg) => typeof arg === 'string')
    && [receipt.root, receipt.cwd].every((path) => typeof path === 'string' && isAbsolute(path))
    && (receipt.expectFail === undefined || typeof receipt.expectFail === 'boolean')
    && (receipt.head == null || typeof receipt.head === 'string')
    && (receipt.collectionFault === undefined || (typeof receipt.collectionFault === 'string' && Boolean(receipt.collectionFault.trim())))
    && (receipt.anomalies === undefined || Array.isArray(receipt.anomalies) && receipt.anomalies.every((item) => typeof item === 'string'))
    && (receipt.counts == null || countFields.every((key) => nonnegativeInteger(receipt.counts[key])))
    && (scope === undefined || (scope?.version === 1 && typeof scope.cwdPath === 'string'
      && ['configRoot', 'gitRoot', 'projectPath'].every((key) => scope[key] === null || typeof scope[key] === 'string')));
}

function canonical(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function belongsToProject(receipt, project) {
  const { root, gitRoot } = project;
  const cwd = canonical(receipt.cwd);
  if (project.cwd !== root || canonical(receipt.root) !== root || !inside(root, cwd)) return false;
  const scope = receipt.scope;
  if (scope) {
    const configRootMatches = scope.configRoot === root || (scope.configRoot === null && (!gitRoot || gitRoot === root));
    return configRootMatches && scope.gitRoot === gitRoot
      && scope.projectPath === (gitRoot ? localPath(gitRoot, root) : null)
      && scope.cwdPath === localPath(root, cwd);
  }
  // 旧版写在 Git 根。只承认原 Git 根项目的存量，避免把旧的子项目执行当成仓根证据。
  if (gitRoot && root !== gitRoot) return false;
  let probe = cwd;
  while (!existsSync(probe) && probe !== root) probe = dirname(probe);
  return resolveProject(probe).root === root;
}

export function readReceipt(root, id, project = resolveProject(root)) {
  const name = `${RECEIPT_DIR}/${id}.json`;
  if (!/^R-\d{4}-\d{4}-[0-9a-f]{3}$/.test(id)) return { issue: '回执格式无效（编号）' };
  let receipt;
  try {
    checkReceiptDirectory(root);
    const path = resolve(root, name);
    if (!lstatSync(path).isFile()) return { issue: `回执格式无效（${name} 不是常规文件）` };
    receipt = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { issue: `找不到回执（当前工作树本地 ${name}）` };
    if (error instanceof SyntaxError) return { issue: `回执格式无效（${name}）` };
    return { issue: `回执读不了（${name}：${error.code ?? error.message}）` };
  }
  if (receipt?.kind === 'manual') {
    if (receipt.id !== id || typeof receipt.claim !== 'string' || !MANUAL_CLAIM.test(receipt.claim)
      || typeof receipt.card !== 'string' || !Number.isFinite(Date.parse(receipt.signedAt))) {
      return { issue: '人工签收格式无效（' + name + '）' };
    }
    if (project.issue || project.root !== receipt.root || project.gitRoot !== receipt.gitRoot || root !== receipt.root) {
      return { issue: '人工签收项目归属不符（' + name + '）' };
    }
    return { receipt, gitRoot: project.gitRoot };
  }
  if (!receiptShape(receipt, id)) return { issue: `回执格式无效（${name}）` };
  if (project.issue || !belongsToProject(receipt, project)) return { issue: `回执项目归属不符（${name}）` };
  return { receipt, gitRoot: project.gitRoot };
}

export function loadReceipt(root, id) {
  return readReceipt(root, id).receipt ?? null;
}

// 核对任务卡引用的回执：存在、退出 0、不是校准回执、跑了用例、没有异常、HEAD 是当前 HEAD 或其祖先。
// red: true 时反过来当「改动前跑红」核对：必须是 --expect-fail 回执、真的红了，而且红在用例上（不是命令没起来、不是 0 个用例）。
export function verifyReceipt(root, id, { red = false, record = readReceipt(root, id) } = {}) {
  const { receipt, issue, gitRoot } = record;
  if (!receipt) return [`${id}：${issue}`];
  if (receipt.kind === 'manual') return [id + '：人工签收不能充当命令执行回执'];
  const problems = [];
  const fault = executionFault(receipt);
  const collection = red && !fault ? collectionFault(receipt) : null;
  if (red) {
    if (!receipt.expectFail) problems.push(`${id}：不是 --expect-fail 回执，不能当改动前跑红的证据`);
    else if (receipt.exit === 0) problems.push(`${id}：预期失败却退出 0，没红`);
    else if (collection) problems.push(`${id}：加载或收集故障：${collection}`);
    else if (!fault && outcome(receipt) !== 'check-failed') problems.push(`${id}：退出 ${receipt.exit}，缺少可核对的失败证据${receipt.counts ? '（没有失败的用例）' : ''}`);
  } else if (receipt.expectFail) problems.push(`${id}：这是校准回执（--expect-fail），不能当通过的证据`);
  else if (receipt.exit !== 0) problems.push(`${id}：退出码 ${receipt.exit}，不是通过`);
  if (fault) problems.push(`${id}：执行故障：${fault}`);
  const otherAnomalies = receipt.anomalies?.filter((issue) => issue !== fault);
  if (otherAnomalies?.length) problems.push(`${id}：回执有异常：${otherAnomalies.join('；')}`);
  if (receipt.head && gitRoot) {
    const now = git(gitRoot, ['rev-parse', 'HEAD']);
    if (now.status === 0 && now.stdout.trim() !== receipt.head && git(gitRoot, ['merge-base', '--is-ancestor', receipt.head, 'HEAD']).status !== 0) {
      problems.push(`${id}：回执跑在 ${receipt.head.slice(0, 7)}，不是当前 HEAD 的祖先（换了分支或历史被改写）`);
    }
  }
  return problems;
}

async function selfTest() {
  const tmp = mkdtempSync(resolve(ROOT, '.harness-回执测试-'));
  let count = 0;
  const check = async (name, test) => { await test(); count++; console.log(`  ✓ ${name}`); };
  try {
    await check('解析 vitest / jest / pytest / cargo / node:test / go，认不出返回 null', () => {
      assert.deepEqual(parseCounts(' Test Files  2 passed (2)\n      Tests  1 failed | 11 passed | 2 skipped (14)\n'), { passed: 11, failed: 1, skipped: 2, parser: 'vitest' });
      assert.deepEqual(parseCounts('Tests:       1 failed, 2 skipped, 10 passed, 13 total\n'), { passed: 10, failed: 1, skipped: 2, parser: 'jest' });
      assert.deepEqual(parseCounts('===== 10 passed, 2 skipped, 1 failed in 0.52s =====\n'), { passed: 10, failed: 1, skipped: 2, parser: 'pytest' });
      assert.deepEqual(parseCounts('======= no tests ran in 0.01s =======\n'), { passed: 0, failed: 0, skipped: 0, parser: 'pytest' });
      assert.deepEqual(parseCounts('test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured\ntest result: ok. 2 passed; 1 failed; 0 ignored;\n'), { passed: 5, failed: 1, skipped: 1, parser: 'cargo' });
      assert.deepEqual(parseCounts('# tests 4\n# pass 3\n# fail 0\n# skipped 1\n'), { passed: 3, failed: 0, skipped: 1, parser: 'node-test' });
      assert.deepEqual(parseCounts('--- PASS: TestA\n--- SKIP: TestB\n'), { passed: 1, failed: 0, skipped: 1, parser: 'go' });
      assert.deepEqual(parseCounts('...s\n----\nRan 4 tests in 0.002s\n\nOK (skipped=1)\n'), { passed: 3, failed: 0, skipped: 1, parser: 'unittest' });
      assert.deepEqual(parseCounts('Ran 5 tests in 0.1s\n\nFAILED (failures=1, errors=1)\n'), { passed: 3, failed: 2, skipped: 0, parser: 'unittest' });
      assert.deepEqual(parseCounts('Ran 0 tests in 0.000s\n\nOK\n'), { passed: 0, failed: 0, skipped: 0, parser: 'unittest' });
      assert.equal(parseCounts('build ok\n'), null);
      assert.deepEqual(parseCounts('\x1b[32m      Tests  3 passed (3)\x1b[0m\n'), { passed: 3, failed: 0, skipped: 0, parser: 'vitest' });
    });
    await check('异常：0 用例、跳过过半、全部跳过、退出 0 却有失败、退出 0 却有 FAIL 行', () => {
      assert.deepEqual(anomalies(0, { passed: 0, failed: 0, skipped: 0 }, ''), ['跑了 0 个用例']);
      assert.deepEqual(anomalies(0, { passed: 1, failed: 0, skipped: 3 }, ''), ['跳过过半（3/4）']);
      assert.deepEqual(anomalies(0, { passed: 0, failed: 0, skipped: 2 }, ''), ['跳过过半（2/2）', '全部跳过']);
      assert.deepEqual(anomalies(0, { passed: 5, failed: 1, skipped: 0 }, ''), ['退出码 0 但有 1 个失败']);
      assert.deepEqual(anomalies(0, null, 'x\nFAIL src/a.test.ts\n'), ['退出码 0 但输出里有 FAIL 行']);
      assert.deepEqual(anomalies(1, { passed: 5, failed: 1, skipped: 0 }, 'FAIL x'), []);
      assert.deepEqual(anomalies(0, { passed: 5, failed: 0, skipped: 1 }, '0 failed'), []);
    });
    // 独立小仓，回执写在它自己的 .harness 里，不落到本工作树。
    const repo = resolve(tmp, 'repo');
    mkdirSync(repo);
    const env = { ...gitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init']]) {
      assert.equal(spawnSync('git', args, { cwd: repo, env }).status, 0);
    }
    const sh = (script) => ['sh', '-c', script];
    let pass;
    await check('跑命令：真实退出码、解析用例数、写回执、摘要行', async () => {
      pass = await run(sh('echo "# tests 2"; echo "# pass 2"; exit 0'), { cwd: repo, quiet: true });
      assert.equal(pass.exit, 0); assert.deepEqual(pass.counts, { passed: 2, failed: 0, skipped: 0, parser: 'node-test' });
      assert.match(pass.id, /^R-\d{4}-\d{4}-[0-9a-f]{3}$/);
      const root = pass.root;
      assert.equal(root, repo);
      assert.ok(existsSync(resolve(root, RECEIPT_DIR, `${pass.id}.json`)));
      assert.match(summaryLine(pass), /^回执 R-\S+: exit 0 · 2 通过 0 跳过 0 失败 · HEAD [0-9a-f]{7}/);
      assert.deepEqual(verifyReceipt(root, pass.id), []);
    });
    await check('失败命令：退出码透传，核对报不是通过', async () => {
      const fail = await run(sh('exit 3'), { cwd: repo, quiet: true });
      assert.equal(fail.exit, 3); assert.match(verifyReceipt(fail.root, fail.id).join(), /退出码 3，不是通过/);
      rmSync(resolve(fail.root, RECEIPT_DIR, `${fail.id}.json`));
    });
    await check('校准回执：普通非零缺少失败证据；不能当通过证据', async () => {
      const calib = await run(sh('exit 1'), { cwd: repo, quiet: true, expectFail: true });
      assert.match(summaryLine(calib), /缺少可核对的失败证据/);
      assert.match(verifyReceipt(calib.root, calib.id).join(), /校准回执/);
      const bad = await run(sh('exit 0'), { cwd: repo, quiet: true, expectFail: true });
      assert.match(summaryLine(bad), /校准失败/);
      for (const r of [calib, bad]) rmSync(resolve(r.root, RECEIPT_DIR, `${r.id}.json`));
    });
    await check('有异常的回执不能当证据；找不到的回执报找不到', async () => {
      const empty = await run(sh('echo "# tests 0"; echo "# pass 0"'), { cwd: repo, quiet: true });
      assert.match(verifyReceipt(empty.root, empty.id).join(), /跑了 0 个用例/);
      assert.match(verifyReceipt(empty.root, 'R-0101-0000-abc').join(), /找不到回执/);
      rmSync(resolve(empty.root, RECEIPT_DIR, `${empty.id}.json`));
    });
    await check('回执记会话：HARNESS_SESSION_ID 优先，其次 CLAUDE_CODE_SESSION_ID，都没有为 null', async () => {
      assert.equal(sessionId({ HARNESS_SESSION_ID: 'h', CLAUDE_CODE_SESSION_ID: 'c' }), 'h');
      assert.equal(sessionId({ CLAUDE_CODE_SESSION_ID: 'c' }), 'c');
      assert.equal(sessionId({}), null);
      const saved = process.env.HARNESS_SESSION_ID;
      process.env.HARNESS_SESSION_ID = 'sess-a';
      try {
        const r = await run(sh('echo "# tests 1"; echo "# pass 1"'), { cwd: repo, quiet: true });
        assert.equal(loadReceipt(r.root, r.id).session, 'sess-a');
        rmSync(resolve(r.root, RECEIPT_DIR, `${r.id}.json`));
      } finally { if (saved === undefined) delete process.env.HARNESS_SESSION_ID; else process.env.HARNESS_SESSION_ID = saved; }
    });
    await check('当红回执核对：真红在用例上才算；退出 0、普通回执、命令没起来、0 用例都不算', async () => {
      const red = await run(sh('echo "# tests 2"; echo "# pass 1"; echo "# fail 1"; exit 1'), { cwd: repo, quiet: true, expectFail: true });
      assert.deepEqual(verifyReceipt(red.root, red.id, { red: true }), []);
      const green = await run(sh('exit 1'), { cwd: repo, quiet: true, expectFail: true });
      assert.match(verifyReceipt(green.root, green.id, { red: true }).join(), /缺少可核对的失败证据/);
      const noRed = await run(sh('exit 0'), { cwd: repo, quiet: true, expectFail: true });
      assert.match(verifyReceipt(noRed.root, noRed.id, { red: true }).join(), /没红/);
      const plain = await run(sh('exit 1'), { cwd: repo, quiet: true });
      assert.match(verifyReceipt(plain.root, plain.id, { red: true }).join(), /不是 --expect-fail 回执/);
      const broken = await run(sh('echo "# tests 1"; echo "# pass 1"; exit 2'), { cwd: repo, quiet: true, expectFail: true });
      assert.match(verifyReceipt(broken.root, broken.id, { red: true }).join(), /没有失败的用例/);
      const missing = await run(['harness-no-such-command-xyz'], { cwd: repo, quiet: true, expectFail: true });
      assert.match(verifyReceipt(missing.root, missing.id, { red: true }).join(), /没能启动/);
      assert.match(summaryLine(red), /校准通过/);
      for (const r of [red, green, noRed, plain, broken, missing]) rmSync(resolve(r.root, RECEIPT_DIR, `${r.id}.json`));
    });
    await check('命令不存在：记 127 和启动失败', async () => {
      const missing = await run(['harness-no-such-command-xyz'], { cwd: repo, quiet: true });
      assert.equal(missing.exit, 127); assert.match(missing.anomalies.join(), /没能启动/);
      rmSync(resolve(missing.root, RECEIPT_DIR, `${missing.id}.json`));
    });
    await check('命令写盘时区分通过结果和运行期间变化', async () => {
      const changed = await run(sh('echo fixture > sampled-input'), { cwd: repo, quiet: true });
      assert.equal(changed.exit, 0);
      assert.equal(changed.binding.status, 'changed');
      assert.deepEqual(changed.binding.paths, ['sampled-input']);
      assert.match(summaryLine(changed), /运行期间输入变化/);
      rmSync(resolve(repo, 'sampled-input'));
    });
    await check('显式结果摘要：重复、失配不能盖过真实退出；信号优先', async () => {
      const line = 'HARNESS_RESULT {"version":1,"exit":1,"passed":0,"failed":1,"skipped":0}';
      const options = { cwd: repo, quiet: true, expectFail: true, resultSummary: true };
      const valid = await run(sh(`echo '${line}'; exit 1`), options);
      assert.equal(valid.outcome, 'check-failed');
      const repeated = await run(sh(`echo '${line}'; echo '${line}' >&2; exit 1`), options);
      assert.match(repeated.resultSummary.issue, /重复/);
      assert.equal(repeated.outcome, 'unresolved');
      const contradictory = await run(sh(`echo '${line}'; exit 2`), options);
      assert.match(contradictory.resultSummary.issue, /退出码矛盾/);
      const signaled = await run(sh(`echo '${line}'; kill -TERM $$`), options);
      assert.equal(signaled.outcome, 'execution-fault');
      assert.equal(signaled.resultSummary.status, 'ignored');
      assert.match(verifyReceipt(signaled.root, signaled.id, { red: true }).join(), /SIGTERM/);
    });
    await check('pytest 区分收集错误、测试失败和 setup 错误', async () => {
      const collection = '___ ERROR collecting test_sample.py ___\n'
        + 'E   ModuleNotFoundError: No module named sample\n'
        + '!!! Interrupted: 1 error during collection !!!\n'
        + '=== 1 error in 0.05s ===\n';
      const quietCollection = collection.replace('=== 1 error in 0.05s ===', '1 error in 0.05s');
      const continuedCollection = collection.replace(/^!!!.*\n/m, '') + 'x'.repeat(TAIL);
      const assertion = '___ test_assertion ___\nE   AssertionError: assert 1 == 2\n=== 1 failed in 0.05s ===\n';
      const setup = '___ ERROR at setup of test_sample ___\n=== 1 error in 0.05s ===\n';
      const collect = (message, options = {}) => run([
        process.execPath, '-e', 'process.stdout.write(' + JSON.stringify(message) + '); process.exitCode = 1;',
      ], { cwd: repo, quiet: true, expectFail: true, ...options });
      for (const output of [collection, quietCollection, continuedCollection]) {
        const receipt = await collect(output);
        assert.equal(receipt.outcome, 'collection-fault');
        assert.match(summaryLine(receipt), /加载或收集故障.*pytest/);
        assert.match(verifyReceipt(receipt.root, receipt.id, { red: true }).join(), /加载或收集故障.*pytest/);
      }
      for (const output of [assertion, setup]) {
        const receipt = await collect(output);
        assert.equal(receipt.outcome, 'check-failed');
        assert.deepEqual(verifyReceipt(receipt.root, receipt.id, { red: true }), []);
      }
      const summary = await collect(collection + 'HARNESS_RESULT {"version":1,"exit":1,"passed":0,"failed":1,"skipped":0}\n',
        { resultSummary: true });
      assert.equal(summary.outcome, 'check-failed');
      assert.deepEqual(verifyReceipt(summary.root, summary.id, { red: true }), []);
    });
    await check('HEAD 不是当前祖先就报', () => {
      const root = pass.root;
      const file = resolve(root, RECEIPT_DIR, `${pass.id}.json`);
      const data = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...data, head: '0123456789abcdef0123456789abcdef01234567' }));
      assert.match(verifyReceipt(root, pass.id).join(), /不是当前 HEAD 的祖先/);
      rmSync(file);
    });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  console.log(`回执自测：${count} 项通过`);
}

const USAGE = '用法：node receipt.mjs [--root <目录>] [--expect-fail] [--result-summary] -- <命令…>\n'
  + '人工签收：node receipt.mjs --manual <任务卡.md> <人工说明>';
const self = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (self && process.argv.length === 3 && process.argv[2] === '--self-test') {
  await selfTest();
} else if (self && process.argv[2] === '--manual') {
  try {
    if (process.argv.length !== 5) throw new Error('请指定任务卡与人工说明');
    await attest(process.argv[3], process.argv[4].trim());
  } catch (error) {
    console.error('回执：' + error.message + '\n' + USAGE);
    process.exitCode = 2;
  }
} else if (self) {
  try {
    const dash = process.argv.indexOf('--', 2);
    if (dash < 0 || !process.argv[dash + 1]) throw new Error('请在 -- 后指定命令');
    const options = {};
    for (let i = 2; i < dash; i++) {
      const arg = process.argv[i];
      if (arg === '--expect-fail') options.expectFail = true;
      else if (arg === '--result-summary') options.resultSummary = true;
      else if (arg === '--root' && options.root === undefined && i + 1 < dash && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) {
        options.root = process.argv[++i];
      } else throw new Error(`无效选项：${arg}`);
    }
    const receipt = await run(process.argv.slice(dash + 1), options);
    console.log(`\n${summaryLine(receipt)}`);
    process.exitCode = options.expectFail ? (receipt.exit !== 0 ? 0 : 1) : receipt.exit;
  } catch (error) {
    console.error(`回执：${error.message}\n${USAGE}`);
    process.exitCode = 2;
  }
}
