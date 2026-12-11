#!/usr/bin/env node
// 任务卡交付校验：卡改成 done 时，必填项（契约、同类扫描、判定、证据等级、别重做）不能空着。
// 卡头「新形态：是」时另必填「被打破的老假设 × 消费点」节且要有填好的表格行（新状态/新来源/新类型/新角色入口的卡用）。
// 「影响面与同类扫描」支持两种写法：旧卡单字段「同类扫描」继续通过（不回溯报警）；新卡可拆成「同类出口」「依赖方回扫」两条分别校验。
// 有仓库上下文时（checkCardInRepo）另查：引用的不变量 ID 存在且没有新增第二处实现、[已验证] 引用的回执核对得上。
// 用法：node card-check.mjs <卡…>（CLI，红了退出 1）；--stop（Stop 钩子，读 stdin JSON）；--self-test。
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync, statSync, existsSync, realpathSync, utimesSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve, basename, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { readInvariants, checkInvariants, SKIP_PATH } from './invariants.mjs';
import { verifyReceipt, writeReceipt, readReceipt, matchesManualCard, RECEIPT_ID, MANUAL_CLAIM, MANUAL_REFERENCE } from './receipt.mjs';
import { bindingWarning, sampleWorktree } from './receipt-fingerprint.mjs';
import { sections, cardStatus, EVIDENCE_LINE, RULE_ID, field, filled, findSection } from './card-markdown.mjs';
export { sections, cardStatus, EVIDENCE_LINE, FIELD_LINE, RULE_ID, field, filled, findSection } from './card-markdown.mjs';
import { updateBaseline, SYSTEM_FILE } from './invariants.mjs';
import { inside, resolveProject } from './project-scope.mjs';
import { consumerDiffWarnings } from './consumer-diff.mjs';
import { deliveryChanges, stagedWorktreeWarning } from './delivery-scope.mjs';
import { pathReceiptWarnings } from './path-receipts.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const EXEMPT_LINE = /^\s*(?:[-*]\s*)?校验豁免\s*[:：]\s*(\S.*)$/;
const RED_GREEN_NA = /^\s*(?:[-*]\s*)?红绿不适用\s*[:：]\s*(\S.*)$/;
const MIN_SCAN = 8;
const STOP_WINDOW_HOURS = 6;
const TABLE_ROW = /^\s*\|(.+)\|\s*$/;
const TABLE_SEP = /^\s*\|[\s:|-]+\|\s*$/;
const NEW_SHAPE = /^是/;
const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const isNewShape = (map) => NEW_SHAPE.test((field(map, '', '新形态') ?? '').trim());

function hasFilledTableRow(lines) {
  const rows = lines.map((line) => line.match(TABLE_ROW)).filter((m) => m && !TABLE_SEP.test(m[0]));
  if (rows.length < 2) return false;
  return rows.slice(1).some((m) => m[1].split('|').some((cell) => filled(cell.trim())));
}
export function exemption(text) {
  for (const lines of sections(text).values()) {
    for (const line of lines) {
      const match = line.match(EXEMPT_LINE);
      if (match && filled(match[1])) return match[1].trim();
    }
  }
  return null;
}

// 返回缺项列表；空列表就是通过。豁免另由 exemption() 判断，这里只管内容。
export function checkCard(text) {
  const map = sections(text);
  const problems = [];
  for (const name of ['验收剧本', '改什么', '保住什么']) {
    if (!filled(field(map, '契约', name))) problems.push(`契约·${name}`);
  }
  const scanField = (name, value) => {
    if (!filled(value)) return [name];
    if (/^不适用/.test(value) && !filled(value.replace(/^不适用\s*[:：]?\s*/, ''))) return [`${name}（不适用却没写理由）`];
    if ([...value].length < MIN_SCAN) return [`${name}（少于 ${MIN_SCAN} 个字）`];
    return [];
  };
  const scanOld = field(map, '同类扫描', '同类扫描');
  if (scanOld !== undefined) {
    // 旧卡单字段写法（哪怕没填）：按原判据校验，不回溯要求拆分成新两条。
    problems.push(...scanField('同类扫描', scanOld));
  } else {
    problems.push(...scanField('同类出口', field(map, '同类扫描', '同类出口')));
    problems.push(...scanField('依赖方回扫', field(map, '同类扫描', '依赖方回扫')));
  }
  if (isNewShape(map)) {
    const key = findSection(map, '被打破的老假设');
    if (key === undefined) problems.push('被打破的老假设 × 消费点（缺这一节：新形态为「是」时必填）');
    else if (!hasFilledTableRow(map.get(key))) problems.push('被打破的老假设 × 消费点（表格里没有填好的行）');
  }
  const verdict = field(map, '同类扫描', '判定') ?? '';
  const root = verdict.includes('根因修复');
  const sample = verdict.includes('样例补丁');
  if (root === sample) problems.push('判定（根因修复 / 样例补丁 二选一）');
  const key = findSection(map, '证据');
  const levels = key === undefined ? [] : map.get(key).map((line) => line.match(EVIDENCE_LINE)).filter((m) => m && filled(m[2])).map((m) => m[1]);
  if (!levels.length) problems.push('证据（没有带等级的条目）');
  else if (!levels.includes('已验证') && !levels.includes('未验证')) problems.push('证据（没说验证到哪：要有 [已验证] 或 [未验证]）');
  if (isNewShape(map) && findSection(map, '类别债') === undefined && !filled(field(map, '交接', '类别债'))) {
    problems.push('类别债（新形态须记录；没有写「无」）');
  }
  if (!filled(field(map, '交接', '别重做'))) problems.push('交接·别重做');
  return problems;
}

const commandKey = (receipt) => JSON.stringify([receipt.cmd, receipt.scope?.cwdPath ?? (relative(receipt.root, receipt.cwd) || '.')]);

function referencedReceipts(lines, root) {
  const ids = new Set(lines.join('\n').match(RECEIPT_ID) ?? []);
  const project = ids.size ? resolveProject(root) : null;
  const records = new Map([...ids].map((id) => [id, readReceipt(root, id, project)]));
  return { project, records };
}

// 只有同行另有绿候选时，校准回执才走红绿档位。箭头前的缺失或无效文件也能定位为红候选。
function pairedReds(line, records) {
  const ids = line.match(RECEIPT_ID) ?? [];
  const green = ids.some((id) => {
    const receipt = records.get(id).receipt;
    return receipt && !receipt.expectFail;
  });
  const reds = new Set(green ? ids.filter((id) => records.get(id).receipt?.expectFail) : []);
  const [before, after] = line.split(/→|->/, 2);
  const afterIds = after?.match(RECEIPT_ID) ?? [];
  for (const id of before.match(RECEIPT_ID) ?? []) {
    const receipt = records.get(id).receipt;
    if ((!receipt || receipt.expectFail) && !afterIds.includes(id) && afterIds.some((item) => !records.get(item).receipt?.expectFail)) reds.add(id);
  }
  return reds;
}

function receiptTime(value) {
  const match = typeof value === 'string' && value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/);
  if (!match) return NaN;
  const time = Date.parse(value);
  const canonical = `${match[1]}.${(match[2] ?? '').padEnd(3, '0')}Z`;
  return Number.isFinite(time) && new Date(time).toISOString() === canonical ? time : NaN;
}

function pairTimes(red, green) {
  const times = [red.startedAt, red.endedAt, green.startedAt, green.endedAt];
  if (times.some((time) => time == null || time === '')) return '缺少时间字段（需要红、绿的 startedAt 和 endedAt）';
  const [redStart, redEnd, greenStart, greenEnd] = times.map(receiptTime);
  if (![redStart, redEnd, greenStart, greenEnd].every(Number.isFinite) || redEnd < redStart || greenEnd < greenStart) return '时间字段无效';
  if (greenEnd <= redStart && greenStart < redStart) return '运行倒序（先绿后红）';
  if (redEnd >= greenStart) return '运行重叠或边界时间相同（无法确认红结束后才开始绿）';
  return null;
}

function checkPairs(root, records, paired, redEvidence) {
  const reds = [...records].filter(([id, { receipt }]) => receipt?.expectFail || paired.has(id));
  const greens = [...records].filter(([, { receipt }]) => receipt && !receipt.expectFail);
  const hint = '（需要相同 argv 和项目内执行目录的回执：改前 --expect-fail 跑红、改完跑绿；跑不了写「红绿不适用：理由」）';
  if (!reds.length && !greens.length) return [`红绿：证据里没有回执${hint}`];
  if (!reds.length) return [`红绿：缺改动前跑红的 --expect-fail 回执${hint}`];
  if (!greens.length) return [`红绿：缺改完跑绿的回执${hint}`];
  let first = null;
  for (const [redId, red] of reds) {
    if (!red.receipt) {
      first ??= [`红绿·${redId}：${red.issue}`];
      continue;
    }
    const r = red.receipt;
    for (const [greenId, green] of greens.filter(([, { receipt }]) => commandKey(receipt) === commandKey(r))) {
      redEvidence?.add(redId);
      const g = green.receipt;
      const problems = [
        ...verifyReceipt(root, redId, { red: true, record: red }),
        ...verifyReceipt(root, greenId, { record: green }),
      ].map((why) => `红绿·${why}`);
      const timeIssue = pairTimes(r, g);
      if (timeIssue) problems.push(`红绿：${redId} 与 ${greenId} ${timeIssue}`);
      if (r.head && r.head === g.head && r.dirty === false && g.dirty === false) problems.push(`红绿：${redId} 与 ${greenId} 跑在同一提交且都没有未提交改动，红不是这次改动造成的（环境或偶发）`);
      if (!problems.length) return [];
      first ??= problems;
    }
  }
  return first ?? [`红绿：红、绿回执跑的不是同一条命令（argv 或项目内执行目录不同）${hint}`];
}

function evidenceLines(map) {
  return map.get(findSection(map, '证据')) ?? [];
}

function redGreenProblems(map, root, lines, records, redEvidence) {
  for (const lines of map.values()) if (lines.some((line) => filled(line.match(RED_GREEN_NA)?.[1] ?? ''))) return [];
  lines = lines.filter((line) => !MANUAL_REFERENCE.test(line));
  const commandIds = new Set(lines.join('\n').match(RECEIPT_ID) ?? []);
  records = new Map([...records].filter(([id, { receipt }]) => commandIds.has(id) && receipt?.kind !== 'manual'));
  lines = lines.map((line) => line.replace(RECEIPT_ID, (id) => records.has(id) ? id : ''));
  const paired = lines.map((line) => pairedReds(line, records));
  if ((field(map, '同类扫描', '判定') ?? '').includes('根因修复')) {
    return checkPairs(root, records, new Set(paired.flatMap((ids) => [...ids])), redEvidence);
  }
  // 样例补丁无需配对。主动同行引用一对时，仍按红绿档位核对。
  return lines.flatMap((line, index) => {
    const reds = paired[index];
    if (!reds.size) return [];
    const ids = line.match(RECEIPT_ID);
    return checkPairs(root, new Map(ids.map((id) => [id, records.get(id)])), reds, redEvidence);
  });
}

export function redGreen(text, root) {
  const map = sections(text);
  const lines = evidenceLines(map);
  const { records } = referencedReceipts(lines, root);
  return redGreenProblems(map, root, lines, records);
}

// 内容检查之外，再对着仓库核对：不变量引用、单写者、回执、红绿。mode 取 .harness.json 的 checks.receipts（cite / require / off）。
// 红绿按 checks.redGreen：require 进问题列表，warn（默认）进 warnings（传了才收），off 不查。
function committedManualClaims(cardPath, project, legacyBase, comparisonBase) {
  if (!cardPath || !project.gitRoot || typeof legacyBase !== 'string' || !COMMIT_ID.test(legacyBase)) return [];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (args) => spawnSync('git', ['--no-replace-objects', ...args], {
    cwd: project.gitRoot, env: { ...env, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8', timeout: 2500,
  });
  if (git(['merge-base', '--is-ancestor', legacyBase, 'HEAD']).status !== 0) return [];
  const path = relative(project.gitRoot, cardPath);
  const claimsAt = (commit) => {
    const result = git(['show', commit + ':' + path]);
    if (result.status !== 0 || cardStatus(result.stdout) !== 'done') return [];
    return evidenceLines(sections(result.stdout)).map((line) => line.match(EVIDENCE_LINE))
      .filter((match) => match?.[1] === '已验证' && MANUAL_CLAIM.test(match[2])).map((match) => match[2].trim());
  };
  const legacy = claimsAt(legacyBase);
  if (!legacy.length || comparisonBase === undefined || comparisonBase === legacyBase) return legacy;
  const comparison = git(['rev-parse', '--verify', '--quiet', '--end-of-options', comparisonBase + '^{commit}']);
  if (comparison.status !== 0) return [];
  // 显式复核基线只能缩小历史豁免，重复声明也按次数取交集。
  const compared = claimsAt(comparison.stdout.trim());
  return legacy.filter((claim) => {
    const index = compared.indexOf(claim);
    if (index === -1) return false;
    compared.splice(index, 1);
    return true;
  });
}

function newShapeWarning(root, map, rows, samples, localStop) {
  if (isNewShape(map)) return null;
  const declared = field(map, '同类扫描', '改动路径') ?? '';
  let paths = [...declared.matchAll(/`([^`]+)`/g)].map((match) => relative(root, resolve(root, match[1])));
  if (!paths.length && localStop) {
    paths = [...(deliveryChanges(root, samples).paths ?? [])];
  }
  paths = paths.filter((path) => path && inside(root, resolve(root, path)));
  const authorities = new Set(rows.map((row) => row['权威实现']?.split('#')[0].trim()).filter(Boolean)
    .map((path) => relative(root, resolve(root, path))));
  const touched = [...new Set(paths.filter((path) => authorities.has(path)))];
  if (touched.length) return '工作区或卡片涉及权威实现 ' + touched.slice(0, 3).join('、') + '，请确认是否应标「新形态：是」';
  const modules = new Set(paths.filter((path) => path.includes('/') && !SKIP_PATH.test(path)).map((path) => path.split('/')[0]));
  return modules.size >= 2 ? '工作区或卡片涉及多个代码目录 ' + [...modules].slice(0, 3).join('、') + '，请确认是否应标「新形态：是」' : null;
}

export function checkCardInRepo(text, root, config = {}, warnings = null, samples = new Map(), cardPath = null, localStop = false, base) {
  const problems = checkCard(text);
  if (!root) return problems;
  const map = sections(text);
  const rows = readInvariants(root);
  const consumerWarn = config.checks?.consumerDiff === 'warn';
  const pathWarn = config.pathReceipts?.mode === 'warn';
  const warnOnDone = warnings && (consumerWarn || pathWarn) && cardStatus(text) === 'done';
  if (warnings) {
    const warning = newShapeWarning(root, map, rows, samples, localStop);
    if (warning) warnings.push(warning);
    if (consumerWarn) warnings.push(...consumerDiffWarnings(root, map, rows, samples, base));
    if (warnOnDone) {
      const staged = stagedWorktreeWarning(root, samples);
      if (staged) warnings.push(staged);
    }
  }
  if (rows.length) {
    // 只认和表里 ID 同前缀的编号（如 INV-），别的编号（需求号、决策号）是自然语言，不当不变量查。
    const prefixes = new Set(rows.map((row) => row.ID.replace(/-\d+$/, '')));
    const cited = [...new Set((field(map, '同类扫描', '触碰的规则') ?? '').match(RULE_ID) ?? [])].filter((id) => prefixes.has(id.replace(/-\d+$/, '')));
    if (cited.length) problems.push(...checkInvariants(root, cited).problems.map((line) => `不变量·${line}`));
  }
  const mode = config.checks?.receipts ?? 'cite';
  const redGreenMode = config.checks?.redGreen ?? 'warn';
  const pathMode = pathWarn && warnOnDone;
  if (mode === 'off' && redGreenMode === 'off' && !pathMode) return problems;
  const lines = evidenceLines(map);
  const verified = lines.map((line) => line.match(EVIDENCE_LINE)).filter((m) => m && m[1] === '已验证' && filled(m[2])).map((m) => m[2].trim());
  const { project, records } = referencedReceipts(redGreenMode === 'off' ? verified : lines, root);
  const evidenceIds = new Set(verified.join('\n').match(RECEIPT_ID) ?? []);
  // 一次手动校验或 Stop 中，各卡共享同一配置根的现状采样。
  const current = () => {
    if (!samples.has(root)) samples.set(root, sampleWorktree(project ?? resolveProject(root)));
    return samples.get(root);
  };
  if (pathMode) warnings.push(...pathReceiptWarnings(root, config.pathReceipts, config.receiptScope?.exclude,
    records, evidenceIds, current, samples, base));
  if (mode !== 'off') {
    let legacy;
    for (const line of verified) {
      const signature = line.match(MANUAL_REFERENCE);
      if (signature) {
        const id = signature[1];
        const { receipt, issue } = records.get(id);
        const claim = line.slice(0, signature.index);
        if (!receipt) problems.push('回执·' + id + '：' + issue);
        else if (receipt.kind !== 'manual' || receipt.claim !== claim || !matchesManualCard(receipt.card, cardPath, project)) {
          problems.push('回执·' + id + '：人工签收与本卡或说明不一致');
        }
        continue;
      }
      const ids = line.match(RECEIPT_ID) ?? [];
      if (!ids.length && mode === 'require') {
        if (MANUAL_CLAIM.test(line)) {
          legacy ??= committedManualClaims(cardPath, project ?? resolveProject(root), config.checks?.manualSignoffLegacyBase, base);
          const old = legacy.indexOf(line);
          if (old !== -1) legacy.splice(old, 1);
          else problems.push('回执（新增人工说明需由维护者签收；待确认请标为 [未验证]）');
        } else problems.push('回执（[已验证] 没引用命令回执或人工签收：' + line.slice(0, 30) + '）');
      }
      const reds = pairedReds(line, records);
      for (const id of ids) {
        if (reds.has(id)) continue;
        problems.push(...verifyReceipt(root, id, { record: records.get(id) }).map((why) => `回执·${why}`));
      }
    }
  }
  if (redGreenMode !== 'off') {
    const found = redGreenProblems(map, root, lines, records, evidenceIds);
    if (redGreenMode === 'require') problems.push(...found);
    else if (warnings) warnings.push(...found);
  }
  if (mode !== 'off' && warnings) {
    for (const id of evidenceIds) {
      const { receipt } = records.get(id);
      if (!receipt || receipt.kind === 'manual') continue;
      const note = bindingWarning(receipt, current);
      if (note) warnings.push(`回执·${id}：${note}`);
    }
  }
  return problems;
}

// 近几小时改过、且状态是 done 的卡；只看卡目录顶层，archive 里的不管。
export function recentDoneCards(root, dir, now = Date.now(), hours = STOP_WINDOW_HOURS, candidates = null) {
  const base = resolve(root, dir);
  let names;
  try { names = readdirSync(base); } catch { return []; }
  const out = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.md') || name === 'README.md' || name.startsWith('_')) continue;
    const path = resolve(base, name);
    if (candidates && !candidates.has(path)) continue;
    try {
      const stat = statSync(path);
      if (!stat.isFile() || now - stat.mtimeMs > hours * 3600000) continue;
      if (cardStatus(readFileSync(path, 'utf8')) === 'done') out.push(path);
    } catch { /* 读不了的卡跳过，不拦会话。 */ }
  }
  return out;
}

function localDoneCards({ root, gitRoot, cards }, now) {
  if (!gitRoot) return recentDoneCards(root, cards.dir, now);
  const scope = relative(gitRoot, resolve(root, cards.dir)) || '.';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (args, { unborn = false } = {}) => {
    const result = spawnSync('git', ['--literal-pathspecs', ...args], {
      cwd: gitRoot, env: { ...env, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8', timeout: 2500,
    });
    if (result.status === 0) return result.stdout;
    if (unborn && result.status === 1 && !result.stderr) return '';
    throw new Error(result.error?.message || result.stderr?.trim() || 'Git 退出 ' + result.status);
  };
  const head = git(['rev-parse', '--verify', '--quiet', 'HEAD'], { unborn: true }).trim();
  const newFiles = git(['ls-files', '-z', '--others', '--exclude-standard', ...(!head ? ['--cached'] : []), '--', scope]);
  const candidates = new Map(newFiles.split('\0').filter(Boolean).map((path) => [resolve(gitRoot, path), null]));
  if (head) {
    const changes = git(['diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', head, '--', scope]).split('\0');
    for (let i = 0; i < changes.length - 1;) {
      const status = changes[i++];
      const previous = changes[i++];
      const path = /^[RC]/.test(status) ? changes[i++] : previous;
      if (status !== 'D') candidates.set(resolve(gitRoot, path), status === 'A' ? null : previous);
    }
  }
  return recentDoneCards(root, cards.dir, now, STOP_WINDOW_HOURS, candidates).filter((path) => {
    const previous = candidates.get(path);
    return previous === null || cardStatus(git(['show', head + ':' + previous])) !== 'done';
  });
}

const stateFile = (session) => resolve(process.env.TMPDIR || tmpdir(), 'harness-card-check', `${String(session || 'unknown').replace(/[^\w.-]/g, '_')}.json`);
function loadState(session) { try { return JSON.parse(readFileSync(stateFile(session), 'utf8')); } catch { return { blocked: [] }; } }
function saveState(session, state) {
  const file = stateFile(session);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state));
}

// Stop 钩子：只对接入了的仓（有 .harness.json）生效；同一张卡每会话只拦一次；stop_hook_active 时只提示。
export function stopDecision(input, now = Date.now()) {
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const project = resolveProject(cwd);
  if (project.status === 'invalid') return { systemMessage: project.issue };
  if (project.status !== 'configured') return null;
  const { root, config, cards } = project;
  const mode = config.checks?.cardOnDone ?? 'block';
  if (mode === 'off') return null;
  if (cards.status !== 'ready') return { systemMessage: cards.issue };
  const dir = cards.dir;
  const failing = [];
  const notes = [];
  const samples = new Map();
  let done;
  try {
    done = localDoneCards(project, now);
  } catch (error) {
    return { systemMessage: 'harness 无法判定本地任务卡是否转为 done：' + String(error.message ?? error).slice(0, 140) };
  }
  for (const path of done) {
    const text = readFileSync(path, 'utf8');
    if (exemption(text)) continue;
    const warnings = [];
    const problems = checkCardInRepo(text, root, config, warnings, samples, path, true);
    const card = relative(root, path);
    if (problems.length) failing.push({ path, card, problems });
    notes.push({ path, card, warnings });
  }
  const state = loadState(input.session_id);
  const warned = new Map(Object.entries(Array.isArray(state.warned) ? {} : (state.warned ?? {})));
  let warningChanged = false;
  const freshNotes = notes.filter(({ path, warnings }) => {
    const signature = warnings.length ? JSON.stringify([...new Set(warnings)].sort()) : undefined;
    if (signature === warned.get(path)) return false;
    warningChanged = true;
    if (signature) warned.set(path, signature);
    else warned.delete(path);
    return Boolean(signature);
  });
  const notice = freshNotes.length
    ? `harness 交付提示（不拦）：${freshNotes.map(({ card, warnings }) => `${card}：${warnings.join('、')}`).join('；')}`
    : null;
  const fresh = failing.filter(({ path }) => !state.blocked.includes(path));
  const block = mode === 'block' && !input.stop_hook_active && fresh.length > 0;
  if (warningChanged || block) {
    const blocked = block ? [...state.blocked, ...fresh.map(({ path }) => path)] : state.blocked;
    saveState(input.session_id, { ...state, blocked, warned: Object.fromEntries(warned) });
  }
  if (!failing.length) return notice ? { systemMessage: notice } : null;
  const describe = failing.map(({ card, problems }) => `${card}：缺 ${problems.join('、')}`).join('\n');
  if (block) {
    return {
      decision: 'block',
      reason: `任务卡改成 done，但交付校验没过（harness，每张卡只拦一次）：\n${describe}\n必填项补全；不变量新命中改去调权威实现或在例外列登记；回执对不上就重跑 receipt。确实不适用就在卡里写一行「校验豁免：理由」。模板见 ${dir}/_模板.md。`,
      ...(notice ? { systemMessage: notice } : {}),
    };
  }
  return { systemMessage: [`harness 交付校验：${describe.replace(/\n/g, '；')}`, notice].filter(Boolean).join('\n') };
}

function selfTest() {
  const tmp = mkdtempSync(resolve(ROOT, '.harness-卡片测试-'));
  process.env.TMPDIR = tmp;
  let count = 0;
  const check = (name, test) => { test(); count++; console.log(`  ✓ ${name}`); };
  const good = [
    '# 某任务', '', '- 状态：done', '- 目标：让用户能导出', '',
    '## 契约', '- 验收剧本：点导出得到 CSV；无权限时提示；空表导出只有表头', '- 改什么：导出按钮', '- 保住什么：无（新功能，没有旧行为）', '- 不做什么：Excel', '',
    '## 影响面与同类扫描', '- 触碰的规则：权限 R-3', '- 同类扫描：搜了 export、download 两个词，另两处列表页已有同样权限判断', '- 判定：根因修复', '',
    '## 证据', '- [已落地] 导出按钮 —— 提交 abc123', '- [已验证] 无权限提示 —— pnpm test exit 0，12 用例 0 skip', '',
    '## 类别债', '无', '',
    '## 简报', '- 行为变化：能导出 CSV 了', '- 决定者：权限 R-3', '- 保住：列表筛选不变', '- 证据：pnpm test exit 0', '- 风险：无', '',
    '## 交接', '- 本段做了：导出', '- 别重做：不用前端拼 CSV，已试过会乱码', '- 等你：无',
  ].join('\n');
  const swap = (from, to) => { assert.ok(good.includes(from), from); return good.replace(from, to); };
  try {
    check('写全的卡通过', () => assert.deepEqual(checkCard(good), []));
    check('模板原样不通过，且列出全部缺项', () => {
      const template = readFileSync(resolve(ROOT, 'plugins/harness/templates/docs/tasks/_模板.md'), 'utf8');
      const problems = checkCard(template);
      for (const item of ['契约·验收剧本', '契约·改什么', '契约·保住什么', '同类出口', '依赖方回扫', '判定', '证据', '交接·别重做']) assert.ok(problems.some((p) => p.startsWith(item)), `${item} 未报：${problems}`);
      assert.ok(!problems.some((p) => p.startsWith('类别债')), '普通模板不要求类别债');
      assert.ok(!problems.some((p) => p.startsWith('被打破的老假设')), '模板「新形态」是占位，不该触发被打破的老假设必填');
    });
    check('契约三项各自判空与占位', () => {
      assert.deepEqual(checkCard(swap('- 验收剧本：点导出得到 CSV；无权限时提示；空表导出只有表头', '- 验收剧本：')), ['契约·验收剧本']);
      assert.deepEqual(checkCard(swap('- 改什么：导出按钮', '- 改什么：<>')), ['契约·改什么']);
      assert.deepEqual(checkCard(swap('- 保住什么：无（新功能，没有旧行为）', '- 保住什么：<必须不变的行为>')), ['契约·保住什么']);
    });
    check('同类扫描：空、不适用无理由、太短都红；不适用加理由通过', () => {
      const scan = '- 同类扫描：搜了 export、download 两个词，另两处列表页已有同样权限判断';
      assert.deepEqual(checkCard(swap(scan, '- 同类扫描：')), ['同类扫描']);
      assert.deepEqual(checkCard(swap(scan, '- 同类扫描：不适用')), ['同类扫描（不适用却没写理由）']);
      assert.deepEqual(checkCard(swap(scan, '- 同类扫描：已扫无')), [`同类扫描（少于 ${MIN_SCAN} 个字）`]);
      assert.deepEqual(checkCard(swap(scan, '- 同类扫描：不适用：纯新增页面，没有既有同类实现')), []);
    });
    check('新卡拆成同类出口／依赖方回扫：两条都填才过，缺一条报一条，旧单字段卡不受影响', () => {
      const scan = '- 同类扫描：搜了 export、download 两个词，另两处列表页已有同样权限判断';
      const split = '- 同类出口：另两处列表页已有同样权限判断，无需新增\n- 依赖方回扫：导出改成异步后，旧的同步轮询调用方已确认不受影响';
      assert.deepEqual(checkCard(swap(scan, split)), []);
      assert.deepEqual(checkCard(swap(scan, split.replace('- 同类出口：另两处列表页已有同样权限判断，无需新增\n', ''))), ['同类出口']);
      assert.deepEqual(checkCard(swap(scan, split.replace('- 依赖方回扫：导出改成异步后，旧的同步轮询调用方已确认不受影响', ''))), ['依赖方回扫']);
      assert.deepEqual(checkCard(swap(scan, '')), ['同类出口', '依赖方回扫']);
    });
    check('新形态：是 时必填「被打破的老假设 × 消费点」节，且要有填好的表格行；否或缺省不要求', () => {
      const withFlag = (extra) => good.replace('- 目标：让用户能导出', `- 目标：让用户能导出\n- 新形态：是${extra}`);
      assert.deepEqual(checkCard(withFlag('')), ['被打破的老假设 × 消费点（缺这一节：新形态为「是」时必填）']);
      const emptyTable = withFlag('\n\n## 被打破的老假设 × 消费点\n\n| 老假设 | 消费点 | 处置 |\n| --- | --- | --- |\n| <旧判断> | <file:line> | <处置> |');
      assert.deepEqual(checkCard(emptyTable), ['被打破的老假设 × 消费点（表格里没有填好的行）']);
      const filledTable = withFlag('\n\n## 被打破的老假设 × 消费点\n\n| 老假设 | 消费点 | 处置 |\n| --- | --- | --- |\n| 必有工单号 | mailRepair/detail.ts:120 | 改成可空分支，逐处确认 |');
      assert.deepEqual(checkCard(filledTable), []);
      assert.deepEqual(checkCard(good.replace('- 目标：让用户能导出', '- 目标：让用户能导出\n- 新形态：否')), []);
      assert.deepEqual(checkCard(good), []);
    });
    check('判定必须二选一', () => {
      assert.deepEqual(checkCard(swap('- 判定：根因修复', '- 判定：根因修复 或 样例补丁')), ['判定（根因修复 / 样例补丁 二选一）']);
      assert.deepEqual(checkCard(swap('- 判定：根因修复', '- 判定：')), ['判定（根因修复 / 样例补丁 二选一）']);
      assert.deepEqual(checkCard(swap('- 判定：根因修复', '- 判定：样例补丁，类别债已登记')), []);
    });
    check('证据：没有等级、只有已落地都红；未验证算说清了', () => {
      const evidence = '- [已落地] 导出按钮 —— 提交 abc123\n- [已验证] 无权限提示 —— pnpm test exit 0，12 用例 0 skip';
      assert.deepEqual(checkCard(swap(evidence, '- 做完了，测试全绿')), ['证据（没有带等级的条目）']);
      assert.deepEqual(checkCard(swap(evidence, '- [已落地] 导出按钮 —— 提交 abc123')), ['证据（没说验证到哪：要有 [已验证] 或 [未验证]）']);
      assert.deepEqual(checkCard(swap(evidence, '- [已落地] 导出按钮 —— 提交 abc123\n- [未验证] 真库导出 —— 本机没库')), []);
      assert.deepEqual(checkCard(swap(evidence, '- [已验证] <>')), ['证据（没有带等级的条目）']);
    });
    check('注释与代码围栏里的不算', () => {
      const evidence = '- [已落地] 导出按钮 —— 提交 abc123\n- [已验证] 无权限提示 —— pnpm test exit 0，12 用例 0 skip';
      assert.deepEqual(checkCard(swap(evidence, '<!--\n- [已验证] 写在多行注释里\n-->')), ['证据（没有带等级的条目）']);
      assert.deepEqual(checkCard(swap(evidence, '```\n- [已验证] 写在围栏里\n```')), ['证据（没有带等级的条目）']);
    });
    check('普通卡可省类别债，新形态仍须记录，交接别重做必填', () => {
      const light = swap('## 类别债\n无\n', '');
      assert.deepEqual(checkCard(light), []);
      const shape = light.replace('- 状态：done', '- 状态：done\n- 新形态：是')
        + '\n## 被打破的老假设 × 消费点\n| 假设 | 消费点 | 处置 |\n| --- | --- | --- |\n| 必有编号 | 导出 | 允许空值 |';
      assert.deepEqual(checkCard(shape), ['类别债（新形态须记录；没有写「无」）']);
      assert.deepEqual(checkCard(shape.replace('## 交接', '## 交接\n- 类别债：无')), []);
      assert.deepEqual(checkCard(swap('- 别重做：不用前端拼 CSV，已试过会乱码', '- 别重做：')), ['交接·别重做']);
    });
    check('普通卡声明跨目录变更时建议确认新形态但不拦', () => {
      const changed = good.replace('- 判定：根因修复', '- 改动路径：`src/export.js`、`web/report.js`\n- 判定：根因修复');
      const warnings = [];
      assert.deepEqual(checkCardInRepo(changed, tmp, { checks: { redGreen: 'off' } }, warnings), []);
      assert.match(warnings.join(), /多个代码目录.*新形态/);
    });
    check('状态与豁免读取', () => {
      assert.equal(cardStatus(good), 'done');
      assert.equal(cardStatus(swap('- 状态：done', '- 状态：active')), 'active');
      assert.equal(exemption(good), null);
      assert.equal(exemption(good + '\n校验豁免：一次性脚本，无同类'), '一次性脚本，无同类');
      assert.equal(exemption(good + '\n校验豁免：<理由>'), null);
      assert.equal(exemption(good + '\n<!-- 校验豁免：注释里的不算 -->'), null);
    });
    check('简报可省略或部分覆写，证据、类别债和交接仍单独校验', () => {
      const without = good.replace(/^## 简报\n[\s\S]*?(?=^## 交接)/m, '');
      assert.deepEqual(checkCard(without), []);
      const commentsOnly = without.replace('## 交接', '## 简报（可选覆写）\n<!--\n- 风险：模板示例\n-->\n\n## 交接');
      assert.deepEqual(checkCard(commentsOnly), []);
      assert.deepEqual(checkCard(swap('- 风险：无', '- 风险：<>')), []);
      assert.deepEqual(checkCard(without.replace(/^## 证据\n[\s\S]*?(?=^## 类别债)/m, '')), ['证据（没有带等级的条目）']);
      assert.deepEqual(checkCard(without.replace('## 类别债', '## 其他')), []);
      assert.deepEqual(checkCard(without.replace(/^- 别重做：.*\n/m, '')), ['交接·别重做']);
    });
    // 仓库上下文：不变量表、基线和旧版回执放在独立 Git 根。
    const ctx = resolve(tmp, 'ctx');
    mkdirSync(resolve(ctx, 'src'), { recursive: true });
    mkdirSync(resolve(ctx, 'docs'), { recursive: true });
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: ctx }).status, 0);
    writeFileSync(resolve(ctx, 'src/stage.py'), 'def stage(o):\n    return o.status == "voided"\n');
    writeFileSync(resolve(ctx, SYSTEM_FILE), '## 不变量\n\n| ID | 业务含义 | 权威实现 | 指纹 | 消费者怎么查 | 联动测试 | 例外与到期 |\n|---|---|---|---|---|---|---|\n| INV-01 | 作废不算通过 | src/stage.py#stage | `status == \\"voided\\"` | — | — | — |\n');
    updateBaseline(ctx);
    const rule = '- 触碰的规则：权限 R-3';
    check('引用的不变量：存在就过，不存在报红；没有不变量表时不查', () => {
      assert.deepEqual(checkCardInRepo(swap(rule, '- 触碰的规则：INV-01'), ctx), []);
      assert.match(checkCardInRepo(swap(rule, '- 触碰的规则：INV-01、INV-09'), ctx).join(), /不变量·INV-09：不在/);
      assert.deepEqual(checkCardInRepo(swap(rule, '- 触碰的规则：INV-09'), resolve(tmp, 'repo-none')), []);
    });
    check('引用的不变量有新增第二处实现：报红', () => {
      writeFileSync(resolve(ctx, 'src/copy.py'), 'if o.status == "voided": pass\n');
      assert.match(checkCardInRepo(swap(rule, '- 触碰的规则：INV-01'), ctx).join(), /不变量·INV-01：权威实现之外新出现一处 src\/copy\.py:1/);
      rmSync(resolve(ctx, 'src/copy.py'));
    });
    const evidence = '- [已验证] 无权限提示 —— pnpm test exit 0，12 用例 0 skip';
    const receipt = (id, extra = {}) => writeReceipt(ctx, { id, cmd: ['pytest'], cwd: ctx, root: ctx, exit: 0, counts: { passed: 3, failed: 0, skipped: 0 }, anomalies: [], head: null, ...extra });
    check('回执 cite：引用了就核对，存在且通过就过，找不到、失败、异常都红；没引用不管', () => {
      receipt('R-1108-1530-a3f');
      receipt('R-1108-1531-bad', { exit: 2 });
      receipt('R-1108-1532-e00', { anomalies: ['跑了 0 个用例'] });
      assert.deepEqual(checkCardInRepo(swap(evidence, '- [已验证] 无权限提示 —— 回执 R-1108-1530-a3f'), ctx), []);
      assert.match(checkCardInRepo(swap(evidence, '- [已验证] x —— 回执 R-1108-1599-fff'), ctx).join(), /回执·R-1108-1599-fff：找不到回执/);
      assert.match(checkCardInRepo(swap(evidence, '- [已验证] x —— 回执 R-1108-1531-bad'), ctx).join(), /退出码 2/);
      assert.match(checkCardInRepo(swap(evidence, '- [已验证] x —— 回执 R-1108-1532-e00'), ctx).join(), /跑了 0 个用例/);
      assert.deepEqual(checkCardInRepo(good, ctx), []);
      assert.deepEqual(checkCardInRepo(swap(evidence, '- [已落地] x —— 回执 R-1108-1599-fff\n- [未验证] y —— 没环境'), ctx), []);
    });
    check('回执 require：[已验证] 要有回执或人工签收；off 不查', () => {
      const strict = { checks: { receipts: 'require' } };
      assert.match(checkCardInRepo(good, ctx, strict).join(), /没引用命令回执或人工签收/);
      const manual = '页面导出 —— 人工：浏览器走查，截图在卡里';
      const paper = swap(evidence, '- [已验证] ' + manual);
      assert.match(checkCardInRepo(paper, ctx, strict).join(), /新增人工说明需由维护者签收/);
      const signedCard = resolve(ctx, 'card.md');
      const id = 'R-1109-0930-5af';
      writeReceipt(ctx, { kind: 'manual', id, root: ctx, gitRoot: ctx, card: 'card.md', claim: manual,
        signedAt: '2026-12-11T00:00:00Z' });
      const signed = swap(evidence, '- [已验证] ' + manual + ' · 签收 ' + id);
      assert.deepEqual(checkCardInRepo(signed, ctx, strict, [], new Map(), signedCard), []);
      assert.match(checkCardInRepo(signed, ctx, strict, [], new Map(), resolve(ctx, 'other.md')).join(), /与本卡或说明不一致/);
      assert.match(checkCardInRepo(signed.replace('浏览器走查', '改过的说明'), ctx, strict, [], new Map(), signedCard).join(), /与本卡或说明不一致/);
      assert.deepEqual(checkCardInRepo(swap(evidence, '- [已验证] x —— 回执 R-1108-1530-a3f'), ctx, strict), []);
      assert.deepEqual(checkCardInRepo(swap(evidence, '- [已验证] x —— 回执 R-1108-1599-fff'), ctx, { checks: { receipts: 'off' } }), []);
    });
    // 红绿：临时仓没有 HEAD，由 cmd、cwd 和时间字段核对配对。
    const rg = (id, extra = {}) => writeReceipt(ctx, { id, cmd: ['pytest', 'tests/test_x.py'], cwd: ctx, root: ctx, exit: 0, counts: { passed: 3, failed: 0, skipped: 0 }, anomalies: [], head: null, expectFail: false,
      startedAt: extra.expectFail ? '2026-11-09T09:00:00Z' : '2026-11-09T09:10:00Z',
      endedAt: extra.expectFail ? '2026-11-09T09:00:01Z' : '2026-11-09T09:10:01Z', ...extra });
    rg('R-1109-0900-0a1', { expectFail: true, exit: 1, counts: { passed: 2, failed: 1, skipped: 0 } });
    rg('R-1109-0910-0b1');
    rg('R-1109-0920-0c1', { cmd: ['pytest'] });
    rg('R-1109-0930-0d1', { expectFail: true, exit: 0 });
    rg('R-1109-0940-0e1', { expectFail: true, exit: 1, counts: { passed: 2, failed: 1, skipped: 0 }, head: 'a'.repeat(40), dirty: false });
    rg('R-1109-0950-0f1', { head: 'a'.repeat(40), dirty: false });
    rg('R-1109-0901-0ab', { startedAt: '2026-11-09T08:00:00Z', endedAt: '2026-11-09T08:00:01Z' });
    rg('R-1109-0902-0ac', { startedAt: '2026-11-09T09:00:00Z' });
    rg('R-1109-0903-0ad', { startedAt: undefined });
    rg('R-1109-0904-0ae', { startedAt: 'invalid' });
    rg('R-1109-0905-0af', { cwd: resolve(ctx, 'src') });
    const cite = (line) => swap(evidence, `- [已验证] 修好了 —— ${line}`);
    check('红绿：只管根因修复；没回执、只有绿、只有红、命令不同都报', () => {
      assert.deepEqual(redGreen(swap('- 判定：根因修复', '- 判定：样例补丁，类别债已登记'), ctx), []);
      assert.match(redGreen(good, ctx).join(), /证据里没有回执/);
      assert.match(redGreen(cite('回执 R-1109-0910-0b1'), ctx).join(), /缺改动前跑红/);
      assert.match(redGreen(cite('回执 R-1109-0900-0a1'), ctx).join(), /缺改完跑绿/);
      assert.match(redGreen(cite('红 R-1109-0900-0a1 → 绿 R-1109-0920-0c1'), ctx).join(), /不是同一条命令/);
    });
    check('红绿：同一条命令一红一绿就过；红没红、同一提交都干净时报', () => {
      assert.deepEqual(redGreen(cite('红 R-1109-0900-0a1 → 绿 R-1109-0910-0b1'), ctx), []);
      assert.match(redGreen(cite('红 R-1109-0930-0d1 → 绿 R-1109-0910-0b1'), ctx).join(), /红绿·R-1109-0930-0d1：预期失败却退出 0/);
      assert.match(redGreen(cite('红 R-1109-0940-0e1 → 绿 R-1109-0950-0f1'), ctx).join(), /同一提交且都没有未提交改动/);
      assert.deepEqual(redGreen(cite('红 R-1109-0930-0d1、R-1109-0900-0a1 → 绿 R-1109-0910-0b1'), ctx), [], '多对里有一对站得住就算');
      assert.deepEqual(redGreen(good + '\n红绿不适用：只改了文案，没有能跑的测试', ctx), []);
      assert.match(redGreen(good + '\n红绿不适用：<理由>', ctx).join(), /证据里没有回执/);
    });
    check('红绿：倒序、重叠、缺失或无效时间、项目内执行目录不同分别报', () => {
      const pair = (id) => redGreen(cite(`R-1109-0900-0a1 → ${id}`), ctx).join();
      assert.match(pair('R-1109-0901-0ab'), /倒序/);
      assert.match(pair('R-1109-0902-0ac'), /重叠/);
      assert.match(pair('R-1109-0903-0ad'), /缺少时间字段/);
      assert.match(pair('R-1109-0904-0ae'), /时间字段无效/);
      assert.match(pair('R-1109-0905-0af'), /项目内执行目录不同/);
    });
    check('红绿模式：默认 warn 只进提示；require 进缺项；off 不查', () => {
      const warnings = [];
      assert.deepEqual(checkCardInRepo(good, ctx, {}, warnings), []);
      assert.match(warnings.join(), /证据里没有回执/);
      assert.match(checkCardInRepo(good, ctx, { checks: { redGreen: 'require' } }).join(), /红绿：证据里没有回执/);
      const off = [];
      assert.deepEqual(checkCardInRepo(good, ctx, { checks: { redGreen: 'off' } }, off), []); assert.deepEqual(off, []);
    });
    check('[已验证] 同一行写成红绿一对时，红的那张不按校准回执报；单独引用照报', () => {
      assert.deepEqual(checkCardInRepo(cite('红 R-1109-0900-0a1 → 绿 R-1109-0910-0b1'), ctx, { checks: { redGreen: 'require' } }), []);
      assert.match(checkCardInRepo(cite('回执 R-1109-0900-0a1'), ctx).join(), /校准回执/);
      const warnings = [];
      assert.deepEqual(checkCardInRepo(cite('红 R-1109-0930-0d1 → 绿 R-1109-0910-0b1'), ctx, {}, warnings), []);
      assert.match(warnings.join(), /红绿·R-1109-0930-0d1：预期失败却退出 0/);
    });
    // Stop 钩子：在临时目录里搭仓（不需要 git，退回 cwd）。
    const repo = resolve(tmp, 'repo');
    const cards = resolve(repo, 'docs/tasks');
    mkdirSync(cards, { recursive: true });
    const bad = swap('- 同类扫描：搜了 export、download 两个词，另两处列表页已有同样权限判断', '- 同类扫描：');
    const input = (extra = {}) => ({ cwd: repo, session_id: `s-${count}`, ...extra });
    check('未接入（无 .harness.json）不管', () => {
      writeFileSync(resolve(cards, '2026-11-08-坏卡.md'), bad);
      assert.equal(stopDecision(input()), null);
    });
    writeFileSync(resolve(repo, '.harness.json'), JSON.stringify({ cardDir: 'docs/tasks', checks: { cardOnDone: 'block' } }));
    check('done 且缺项：拦一次，同会话第二次只提示', () => {
      const first = stopDecision(input({ session_id: 'once' }));
      assert.equal(first.decision, 'block'); assert.match(first.reason, /2026-11-08-坏卡\.md：缺 同类扫描/);
      const second = stopDecision(input({ session_id: 'once' }));
      assert.equal(second.decision, undefined); assert.match(second.systemMessage, /缺 同类扫描/);
    });
    check('stop_hook_active 时不拦', () => {
      const out = stopDecision(input({ session_id: 'active', stop_hook_active: true }));
      assert.equal(out.decision, undefined); assert.match(out.systemMessage, /坏卡/);
    });
    check('warn 模式只提示，off 不管，optOut 不管', () => {
      writeFileSync(resolve(repo, '.harness.json'), JSON.stringify({ checks: { cardOnDone: 'warn' } }));
      assert.equal(stopDecision(input({ session_id: 'warn' })).decision, undefined);
      writeFileSync(resolve(repo, '.harness.json'), JSON.stringify({ checks: { cardOnDone: 'off' } }));
      assert.equal(stopDecision(input({ session_id: 'off' })), null);
      writeFileSync(resolve(repo, '.harness.json'), JSON.stringify({ optOut: true }));
      assert.equal(stopDecision(input({ session_id: 'opt' })), null);
      writeFileSync(resolve(repo, '.harness.json'), JSON.stringify({ checks: { cardOnDone: 'block' } }));
    });
    check('豁免、active、过期、模板与 README、写全的卡都不拦', () => {
      writeFileSync(resolve(cards, '2026-11-08-坏卡.md'), bad + '\n校验豁免：演示卡');
      writeFileSync(resolve(cards, '2026-11-08-在做.md'), bad.replace('- 状态：done', '- 状态：active'));
      writeFileSync(resolve(cards, '2026-11-08-好卡.md'), good);
      writeFileSync(resolve(cards, '_模板.md'), bad);
      writeFileSync(resolve(cards, 'README.md'), bad);
      const old = resolve(cards, '2026-10-01-旧卡.md');
      writeFileSync(old, bad);
      const past = new Date(Date.now() - (STOP_WINDOW_HOURS + 1) * 3600000);
      utimesSync(old, past, past);
      // 好卡是根因修复却没有红绿回执：默认 warn，只提示、不拦，同会话只提示一次。
      const out = stopDecision(input({ session_id: 'clean' }));
      assert.ok(out, '默认 warn 应输出红绿交付提示');
      assert.equal(out.decision, undefined); assert.match(out.systemMessage, /不拦）：docs\/tasks\/2026-11-08-好卡\.md：红绿/);
      assert.doesNotMatch(out.systemMessage, /坏卡|在做|模板|README|旧卡/);
      assert.equal(stopDecision(input({ session_id: 'clean' })), null);
      writeFileSync(resolve(repo, '.harness.json'), JSON.stringify({ checks: { cardOnDone: 'block', redGreen: 'off' } }));
      assert.equal(stopDecision(input({ session_id: 'clean-off' })), null);
      writeFileSync(resolve(repo, '.harness.json'), JSON.stringify({ checks: { cardOnDone: 'block' } }));
      writeFileSync(resolve(cards, '2026-11-08-好卡.md'), good + '\n红绿不适用：演示卡，没有测试命令');
      assert.equal(stopDecision(input({ session_id: 'clean-na' })), null);
    });
    check('archive 子目录不扫', () => {
      mkdirSync(resolve(cards, 'archive/2026-10'), { recursive: true });
      writeFileSync(resolve(cards, 'archive/2026-10/x.md'), bad);
      assert.equal(stopDecision(input({ session_id: 'arch' })), null);
    });
    check('自定义卡目录', () => {
      const other = resolve(repo, 'docs/协作/任务');
      mkdirSync(other, { recursive: true });
      writeFileSync(resolve(other, '2026-11-08-坏.md'), bad);
      writeFileSync(resolve(repo, '.harness.json'), JSON.stringify({ cardDir: 'docs/协作/任务' }));
      assert.equal(stopDecision(input({ session_id: 'dir' })).decision, 'block');
    });
    check('Stop 也核对仓库上下文：内容写全但引用的回执不存在，照样拦', () => {
      const fake = swap('- [已验证] 无权限提示 —— pnpm test exit 0，12 用例 0 skip', '- [已验证] 无权限提示 —— 回执 R-0101-0000-fff');
      writeFileSync(resolve(repo, '.harness.json'), JSON.stringify({ cardDir: 'docs/tasks' }));
      for (const name of readdirSync(cards)) if (name.endsWith('.md')) rmSync(resolve(cards, name));
      writeFileSync(resolve(cards, '2026-11-08-假回执.md'), fake);
      const out = stopDecision(input({ session_id: 'ctx' }));
      assert.equal(out.decision, 'block'); assert.match(out.reason, /回执·R-0101-0000-fff：找不到回执/);
      rmSync(resolve(cards, '2026-11-08-假回执.md'));
    });
    check('hook 入口：坏输入不抛错、零退出', () => {
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--stop'], { input: '{bad', encoding: 'utf8' });
      assert.equal(result.status, 0); assert.match(result.stdout, /读取失败|^$/);
    });
    check('CLI：红了退出 1 并列缺项，通过退出 0', () => {
      const badFile = resolve(tmp, 'bad.md');
      const goodFile = resolve(tmp, 'good.md');
      writeFileSync(badFile, bad); writeFileSync(goodFile, good);
      const red = spawnSync(process.execPath, [fileURLToPath(import.meta.url), badFile], { encoding: 'utf8' });
      assert.equal(red.status, 1); assert.match(red.stdout, /缺 同类扫描/);
      const green = spawnSync(process.execPath, [fileURLToPath(import.meta.url), goodFile], { encoding: 'utf8' });
      assert.equal(green.status, 0, green.stdout);
    });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  console.log(`card-check 自测：${count} 项通过`);
}

const self = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (self && process.argv.includes('--self-test')) {
  selfTest();
} else if (self && process.argv.includes('--stop')) {
  // 生产钩子始终零退出：读不了就提示一句，不拦会话。
  try {
    const raw = readFileSync(0, 'utf8');
    const decision = stopDecision(raw.trim() ? JSON.parse(raw) : {});
    if (decision) process.stdout.write(JSON.stringify(decision) + '\n');
  } catch (error) { process.stdout.write(JSON.stringify({ systemMessage: `harness 交付校验读取失败：${String(error.message ?? error).slice(0, 140)}` }) + '\n'); }
} else if (self) {
  const args = process.argv.slice(2);
  const baseIndex = args.indexOf('--base');
  const base = baseIndex < 0 ? undefined : args[baseIndex + 1];
  const files = args.filter((arg, i) => !arg.startsWith('--') && (baseIndex < 0 || i !== baseIndex + 1));
  if (!files.length || (baseIndex >= 0 && (!base || base.startsWith('-')))) {
    console.error('用法：node card-check.mjs [--base <提交>] <任务卡.md…>'); process.exit(2);
  }
  let red = false;
  const samples = new Map();
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const why = exemption(text);
    const physicalFile = realpathSync(file);
    const project = resolveProject(dirname(physicalFile));
    const warnings = [];
    if (project.status === 'invalid') warnings.push(project.issue);
    const problems = why ? [] : project.status === 'configured'
      ? checkCardInRepo(text, project.root, project.config, warnings, samples, physicalFile, false, base) : checkCard(text);
    if (problems.length) red = true;
    console.log(problems.length ? `✗ ${file}：缺 ${problems.join('、')}` : `✓ ${file}${why ? `（豁免：${why}）` : ''}`);
    for (const line of warnings) console.log(`  ⚠ ${line}（只提示，不算红）`);
  }
  process.exit(red ? 1 : 0);
}
