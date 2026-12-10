#!/usr/bin/env node
// 变更简报汇总：把一段时间内 done 卡的「简报」五行汇成一页，维护者读这一页而不读 diff。
// 「上次看过」记在 .harness/brief-seen（本机）；SessionStart 用 pendingBriefs 报「上次以来 N 张卡完成」。
// 用法：node briefs.mjs [--since YYYY-MM-DD] [--mark]；--self-test。
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync, statSync, existsSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, resolve, join, basename, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { sections, cardStatus, EVIDENCE_LINE, FIELD_LINE, RULE_ID, field, filled, findSection } from './card-check.mjs';
import { readInvariants } from './invariants.mjs';
import { latestMutation, mutationLine } from './mutate.mjs';
import { DEFAULT_CARD_DIR, resolveProject } from './project-scope.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const BRIEF_FIELDS = ['行为变化', '决定者', '保住', '证据', '风险'];
const SEEN_FILE = '.harness/brief-seen';
const DEFAULT_DAYS = 7;
const DAY = 24 * 3600 * 1000;

function manualBrief(map) {
  const key = findSection(map, '简报');
  if (key === undefined) return null;
  const out = {};
  for (const line of map.get(key)) {
    const m = line.match(FIELD_LINE);
    if (m && BRIEF_FIELDS.includes(m[1].trim())) out[m[1].trim()] = m[2].trim();
  }
  return out;
}

export function brief(text) {
  return manualBrief(sections(text));
}

// 只识别明确的纯技术写法。其余描述照录契约，交给作者补足用户视角。
const FILE_REFERENCE = /(?:`[^`]+`|[\w./-]+\.[\w-]+|\/?(?:[\w.-]+\/)+[\w.-]+)/.source;
const TECHNICAL_ONLY = new RegExp(`^(?:(?:重构|抽取|提取|拆分|重命名|迁移|修改|更新|调整)\\s*)?${FILE_REFERENCE}(?:\\s*[,，、]\\s*${FILE_REFERENCE})*[。.]?$`);
const validOverride = (value) => filled(value) && !/^(?:待补|[（(]\s*无\s*[）)])[。.]?$/.test(value.trim());

function registeredAuthorities(root) {
  const authorities = new Map();
  for (const row of readInvariants(root)) {
    const value = row['权威实现'];
    authorities.set(row.ID, !authorities.has(row.ID) && filled(value) ? value : null);
  }
  return authorities;
}

function derivedBrief(map, authorities) {
  const change = field(map, '契约', '改什么');
  const preserved = field(map, '契约', '保住什么');
  const ids = new Set((field(map, '同类扫描', '触碰的规则') ?? '').match(RULE_ID) ?? []);
  const decisions = [...ids].filter((id) => authorities.get(id)).map((id) => `${id} → ${authorities.get(id)}`);
  const evidence = (map.get(findSection(map, '证据')) ?? []).map((line) => line.match(EVIDENCE_LINE))
    .filter((match) => match && filled(match[2]));
  const evidenceText = ([, level, body]) => `[${level}] ${body.trim()}`;
  const debts = (map.get(findSection(map, '类别债')) ?? []).map((line) => line.trim().replace(/^[-*]\s+/, ''))
    .filter((line) => filled(line) && !/^(?:无|暂无)(?:类别债)?[。.]?$/.test(line));
  const risks = evidence.filter((match) => match[1] === '未验证').map(evidenceText);
  risks.push(...debts);
  return {
    行为变化: filled(change) && !TECHNICAL_ONLY.test(change) ? change : '⚠ 待补行为变化',
    决定者: decisions.join(' · ') || '⚠ 未登记决定者',
    保住: filled(preserved) ? preserved : '⚠ 待补保住项',
    证据: evidence.map(evidenceText).join(' · ') || '⚠ 待补证据',
    风险: risks.join(' · ') || '⚠ 未登记剩余风险',
  };
}

// 卡目录顶层和 archive 下的 done 卡，按修改时间过滤。
function doneCards(root, dir, since) {
  const out = [];
  const walk = (rel) => {
    let names;
    try { names = readdirSync(resolve(root, rel)); } catch { return; }
    for (const name of names) {
      const path = join(rel, name);
      let stat;
      try { stat = statSync(resolve(root, path)); } catch { continue; }
      if (stat.isDirectory()) { if (rel === dir ? name === 'archive' : true) walk(path); continue; }
      if (!name.endsWith('.md') || name === 'README.md' || name.startsWith('_') || stat.mtimeMs < since) continue;
      const text = readFileSync(resolve(root, path), 'utf8');
      if (cardStatus(text) === 'done') out.push({ path, at: stat.mtimeMs, text });
    }
  };
  walk(dir);
  return out.sort((a, b) => b.at - a.at);
}

function seenFile(root, projectRoot) {
  if (root === projectRoot) return resolve(root, SEEN_FILE);
  const key = createHash('sha256').update(relative(root, projectRoot)).digest('hex');
  return resolve(root, SEEN_FILE + '.d', key);
}

export function seenAt(root, now = Date.now(), projectRoot = root) {
  try { return Number(readFileSync(seenFile(root, projectRoot), 'utf8').trim()) || now - DEFAULT_DAYS * DAY; } catch { return now - DEFAULT_DAYS * DAY; }
}
export function markSeen(root, now = Date.now(), projectRoot = root) {
  const path = seenFile(root, projectRoot);
  mkdirSync(dirname(path), { recursive: true });
  const ignore = resolve(root, '.harness/.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n!.gitignore\n!invariants-baseline.json\n');
  writeFileSync(path, String(now));
}

export function pendingBriefs(cwd, now = Date.now(), project = resolveProject(cwd)) {
  if (project.status !== 'configured' || project.cards.status !== 'ready') return 0;
  const { root, cards } = project;
  return doneCards(root, cards.dir, seenAt(project.gitRoot ?? root, now, root)).length;
}

export function render(cwd, since, project = resolveProject(cwd)) {
  const { root, gitRoot } = project;
  const issue = project.issue ?? project.cards?.issue;
  if (issue) return `⚠ ${issue}`;
  const cards = doneCards(root, project.cards?.dir ?? DEFAULT_CARD_DIR, since);
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const lines = [`# 变更简报（${day(since)} 以来，${cards.length} 张卡完成）`, ''];
  if (!cards.length) lines.push('这段时间没有完成的卡。');
  const authorities = cards.length ? registeredAuthorities(root) : new Map();
  for (const card of cards) {
    const title = card.text.match(/^#\s+(.+)$/m)?.[1] ?? basename(card.path, '.md');
    const map = sections(card.text);
    const manual = manualBrief(map);
    const derived = derivedBrief(map, authorities);
    lines.push(`## ${title}`, `（${card.path}，${day(card.at)}）`);
    for (const name of BRIEF_FIELDS) {
      const value = validOverride(manual?.[name]) ? manual[name] : derived[name];
      lines.push(`- ${name}：${value}`);
    }
    lines.push('');
  }
  const mutation = latestMutation(gitRoot ?? root);
  if (mutation) lines.push('---', `${mutationLine(mutation)}（最近一次，只是信号，不拦；node mutate.mjs 重跑）`);
  return lines.join('\n');
}

function selfTest() {
  const tmp = mkdtempSync(resolve(ROOT, '.harness-简报测试-'));
  let count = 0;
  const check = (name, test) => { test(); count++; console.log(`  ✓ ${name}`); };
  const card = (title, status, briefText) => `# ${title}\n\n- 状态：${status}\n\n## 简报\n\n${briefText}\n\n## 交接\n- 别重做：x\n`;
  const full = '- 行为变化：导出按钮能用了\n- 决定者：INV-02\n- 保住：列表筛选不变\n- 证据：回执 R-1108-1530-a3f\n- 风险：无';
  try {
    check('读简报五行；没有简报节返回 null', () => {
      assert.deepEqual(brief(card('a', 'done', full)), { 行为变化: '导出按钮能用了', 决定者: 'INV-02', 保住: '列表筛选不变', 证据: '回执 R-1108-1530-a3f', 风险: '无' });
      assert.equal(brief('# x\n- 状态：done\n'), null);
    });
    const repo = resolve(tmp, 'repo');
    const dir = resolve(repo, 'docs/tasks');
    mkdirSync(resolve(dir, 'archive/2026-10'), { recursive: true });
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
    const now = Date.now();
    const put = (path, text, at) => { writeFileSync(resolve(repo, path), text); const t = new Date(at); utimesSync(resolve(repo, path), t, t); };
    put('docs/tasks/2026-11-08-导出.md', card('导出', 'done', full), now - 3600000);
    put('docs/tasks/2026-11-08-没简报.md', '# 没简报\n\n- 状态：done\n', now - 1800000);
    put('docs/tasks/2026-11-08-在做.md', card('在做', 'active', full), now - 3600000);
    put('docs/tasks/2026-10-01-很早.md', card('很早', 'done', full), now - 30 * DAY);
    put('docs/tasks/archive/2026-10/2026-11-07-归档.md', card('归档', 'done', full.replace('- 风险：无', '')), now - DAY);
    put('docs/tasks/_模板.md', card('模板', 'done', full), now);
    check('未接入（无 .harness.json）不报', () => assert.equal(pendingBriefs(repo, now), 0));
    writeFileSync(resolve(repo, '.harness.json'), '{}');
    check('没看过：默认近 7 天的 done 卡，含 archive，不含 active、模板、更早的', () => {
      assert.equal(pendingBriefs(repo, now), 3);
    });
    check('汇总页：新的在前，完整旧简报照录，缺事实提示待补', () => {
      const page = render(repo, now - 7 * DAY);
      assert.match(page, /^# 变更简报（\d{4}-\d{2}-\d{2} 以来，3 张卡完成）/);
      assert.ok(page.indexOf('## 没简报') < page.indexOf('## 导出'), '新的在前');
      assert.match(page, /## 没简报\n.*\n- 行为变化：⚠ 待补行为变化/);
      assert.match(page, /- 证据：⚠ 待补证据/);
      assert.ok(page.includes(full));
      assert.match(page, /## 归档[\s\S]*- 风险：⚠ 未登记剩余风险/);
      assert.doesNotMatch(page, /在做|很早|模板|变异/);
      mkdirSync(resolve(repo, '.harness/mutation'), { recursive: true });
      writeFileSync(resolve(repo, '.harness/mutation/M-1113-0900-abc.json'), JSON.stringify({ id: 'M-1113-0900-abc', endedAt: '2026-11-13T09:05:00.000Z', files: ['a'], counts: null, exit: 2 }));
      assert.match(render(repo, now - 7 * DAY), /\n---\n变异信号 M-1113-0900-abc（11-13，1 个改动文件）：输出没解析出来/);
      rmSync(resolve(repo, '.harness/mutation'), { recursive: true });
    });
    const fromCard = [
      '# 派生简报', '- 状态：done', '## 契约', '- 改什么：点导出可下载 CSV',
      '- 保住什么：列表筛选不变', '## 影响面与同类扫描', '- 触碰的规则：INV-02、INV-03、INV-77、D-1',
      '## 证据', '- [已落地] 已接入导出服务', '- [已验证] 人工：检查权限，回执 R-1108-1530-a3f',
      '- [未验证] 大数据量导出待压测', '- [已验证] <>',
      '<!-- - [已验证] 注释示例 -->', '```markdown', '- [已验证] 围栏示例', '```',
      '## 类别债', '- 回扫归档导出到期权限', '## 交接', '- 别重做：沿用同一导出服务', '',
    ].join('\n');
    check('无简报时只从登记规则和带等级证据派生，保留未验证与类别债', () => {
      put('docs/SYSTEM.md', [
        '## 不变量', '| ID | 权威实现 |', '| --- | --- |', '| INV-02 | src/export.mjs#canExport |',
        '| INV-03 | <路径#符号> |', '| INV-77 | src/a.mjs#a |', '| INV-77 | src/b.mjs#b |',
      ].join('\n'), now);
      put('docs/tasks/2026-11-08-派生.md', fromCard, now - 1000);
      const page = render(repo, now - 60_000);
      assert.match(page, /- 行为变化：点导出可下载 CSV/);
      assert.match(page, /- 决定者：INV-02 → src\/export\.mjs#canExport\n/);
      assert.match(page, /- 保住：列表筛选不变/);
      assert.match(page, /- 证据：\[已落地\] 已接入导出服务 · \[已验证\] 人工：检查权限，回执 R-1108-1530-a3f · \[未验证\] 大数据量导出待压测/);
      assert.match(page, /- 风险：\[未验证\] 大数据量导出待压测 · 回扫归档导出到期权限/);
      assert.doesNotMatch(page, /注释示例|围栏示例|INV-03|INV-77|D-1|\[已验证\] 大数据量/);
    });
    check('有效覆写逐字段优先，空或占位覆写回退；技术描述保留待补', () => {
      const technical = fromCard.replace('点导出可下载 CSV', 'briefs.mjs, card-check.mjs');
      put('docs/tasks/2026-11-08-技术.md', technical + [
        '## 简报', '- **风险**：上线前先跑一次压测', '- 行为变化：<>', '- 保住：', '- 证据：待补', '- 决定者：（无）',
      ].join('\n'), now - 500);
      const page = render(repo, now - 750);
      assert.match(page, /- 行为变化：⚠ 待补行为变化/);
      assert.match(page, /- 风险：上线前先跑一次压测/);
      assert.match(page, /- 保住：列表筛选不变/);
      assert.match(page, /- 决定者：INV-02 → src\/export\.mjs#canExport/);
      assert.match(page, /\[未验证\] 大数据量导出待压测/);
      assert.doesNotMatch(page, /- 风险：.*回扫归档导出到期权限/);
    });
    check('模板注释不覆写，文件名可出现在行为描述中，类别债写无时仍保留未验证风险', () => {
      const described = fromCard.replace('点导出可下载 CSV', '让 `briefs.mjs` 派生五行简报')
        .replace('- 回扫归档导出到期权限', '无');
      const template = '## 简报（可选覆写）\n<!--\n- 风险：模板示例\n-->\n';
      put('docs/tasks/2026-11-08-模板节.md', described + template, now - 300);
      const page = render(repo, now - 350);
      assert.match(page, /- 行为变化：让 `briefs\.mjs` 派生五行简报/);
      assert.match(page, /- 风险：\[未验证\] 大数据量导出待压测\n/);
      assert.doesNotMatch(page, /模板示例|未登记剩余风险/);
    });
    check('旧卡四项手写照录，空白字段独立回退', () => {
      put('docs/tasks/2026-11-08-旧卡空一项.md', fromCard + '## 简报\n' + full.replace('- 风险：无', '- 风险：'), now - 200);
      const page = render(repo, now - 250);
      assert.ok(page.includes(full.split('\n').slice(0, 4).join('\n')));
      assert.match(page, /- 风险：\[未验证\] 大数据量导出待压测 · 回扫归档导出到期权限/);
    });
    check('子项目决定者只取自己的登记，并保留卡上有效 ID 顺序', () => {
      mkdirSync(resolve(repo, 'child/docs/tasks'), { recursive: true });
      put('child/.harness.json', '{}', now);
      put('child/docs/SYSTEM.md', [
        '## 不变量', '| ID | 权威实现 |', '| --- | --- |', '| INV-02 | child/export.mjs#child |',
        '| INV-03 | child/scope.mjs#scope |',
      ].join('\n'), now);
      put('child/docs/tasks/子项目.md', fromCard.replace('INV-02、INV-03、INV-77、D-1', 'INV-03、INV-99、INV-02、INV-03'), now - 100);
      const page = render(resolve(repo, 'child/docs/tasks'), now - 1000);
      assert.match(page, /- 决定者：INV-03 → child\/scope\.mjs#scope · INV-02 → child\/export\.mjs#child\n/);
      assert.doesNotMatch(page, /src\/export|INV-99/);
    });
    check('标记看过后清零，之后新完成的才算', () => {
      markSeen(repo, now);
      assert.equal(pendingBriefs(repo, now), 0);
      put('docs/tasks/2026-11-08-新.md', card('新', 'done', full), now + 1000);
      assert.equal(pendingBriefs(repo, now + 2000), 1);
      assert.match(readFileSync(resolve(repo, '.harness/.gitignore'), 'utf8'), /^\*$/m);
    });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  console.log(`简报自测：${count} 项通过`);
}

const self = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (self && process.argv.includes('--self-test')) selfTest();
else if (self) {
  const cwd = process.cwd();
  const project = resolveProject(cwd);
  const { root, gitRoot } = project;
  const storageRoot = gitRoot ?? root;
  const now = Date.now();
  const i = process.argv.indexOf('--since');
  const since = i > 0 ? Date.parse(process.argv[i + 1]) : NaN;
  console.log(render(cwd, Number.isNaN(since) ? seenAt(storageRoot, now, root) : since, project));
  if (process.argv.includes('--mark') && !project.issue && !project.cards?.issue) markSeen(storageRoot, now, root);
}
