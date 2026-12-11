import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { field, findSection, RULE_ID } from './card-markdown.mjs';
import { cells, SYSTEM_FILE } from './invariants.mjs';
import { deliveryChanges, pathKind, projectPath } from './delivery-scope.mjs';

const consumerCache = Symbol('consumer queries');
const MAX_SHOWN = 5;
const backticks = (text = '') => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
const filePart = (value) => value.replace(/:\d+(?::\d+)?(?:-\d+)?$/, '');
const list = (paths) => paths.slice(0, MAX_SHOWN).map((path) => JSON.stringify(path)).join('、')
  + (paths.length > MAX_SHOWN ? '（另 ' + (paths.length - MAX_SHOWN) + ' 个）' : '');

function consumerPoints(map) {
  const table = (map.get(findSection(map, '被打破的老假设')) ?? []).filter((line) => /^\s*\|/.test(line));
  if (!table.length) return [];
  const header = cells(table[0]);
  const consumer = header.findIndex((name) => name.includes('消费点'));
  const action = header.findIndex((name) => name.includes('处置'));
  if (consumer < 0 || action < 0) return [];
  return table.slice(1).flatMap((line) => {
    const columns = cells(line, false);
    const disposition = columns[action]?.replace(/^`|`$/g, '') ?? '';
    return backticks(columns[consumer]).map((raw) => ({
      raw: filePart(raw),
      readOnly: /^(?:只读|不改|确认不受影响|不受影响)/.test(disposition),
      remove: /^(?:删除|移除)/.test(disposition),
    }));
  });
}

// 只接受小范围的单条 rg 查询。参数直接交给 rg，自动收尾无需 shell。
function findArgs(root, command) {
  const input = command.trim();
  const lexer = /\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s'"\x60;|&<>\\]+))(?=\s|$)/gy;
  const tokens = [];
  while (lexer.lastIndex < input.length) {
    const token = lexer.exec(input);
    if (!token) return null;
    tokens.push(token[1] ?? token[2] ?? token[3]);
  }
  if (tokens.shift() !== 'rg') return null;
  const options = [];
  const words = [];
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i];
    if (word === '-n' || word === '--line-number' || word === '-l' || word === '--files-with-matches') continue;
    if (['-F', '--fixed-strings', '-w', '--word-regexp', '-i', '--ignore-case'].includes(word)) options.push(word);
    else if (word === '-g' || word === '--glob') {
      if (!tokens[i + 1]) return null;
      options.push('--glob=' + tokens[++i]);
    } else if (word === '--') {
      words.push(...tokens.slice(i + 1));
      break;
    } else if (word.startsWith('-')) return null;
    else words.push(word);
  }
  const [pattern, ...locations] = words;
  if (!pattern) return null;
  const paths = (locations.length ? locations : ['.']).map((path) => projectPath(root, path));
  if (paths.some((path) => !path || !['directory', 'file'].includes(pathKind(root, path)))) return null;
  return ['--no-config', '--files-with-matches', '--null', '--color=never', ...options, '-e', pattern, '--', ...paths];
}

function registeredConsumers(root, row, samples) {
  if (!samples.has(consumerCache)) samples.set(consumerCache, { queries: new Map(), budget: 1800 });
  const cache = samples.get(consumerCache);
  const key = JSON.stringify([root, row.ID]);
  if (cache.queries.has(key)) return cache.queries.get(key);
  const command = row['消费者怎么查'];
  const args = command && findArgs(root, command);
  let result;
  if (!args) result = { issue: command ? '查询需手动运行' : '未登记消费者查询' };
  else if (cache.budget <= 0) result = { issue: '本轮消费者查询时间已用完' };
  else {
    const start = performance.now();
    const search = spawnSync('rg', args, {
      cwd: root, encoding: 'utf8', timeout: Math.min(800, Math.ceil(cache.budget)), maxBuffer: 1024 * 1024,
    });
    cache.budget -= performance.now() - start;
    if (search.status === 0 || search.status === 1) {
      const authority = projectPath(root, (row['权威实现'] ?? '').split('#')[0].trim());
      const paths = new Set(search.stdout.split('\0').map((path) => projectPath(root, path)).filter(Boolean));
      paths.delete(authority);
      paths.delete(SYSTEM_FILE);
      result = { paths: [...paths].sort() };
    } else result = { issue: search.error?.code === 'ENOENT' ? '未找到 rg，需手动核对' : '查询失败或超时，需手动核对' };
  }
  cache.queries.set(key, result);
  return result;
}

export function consumerDiffWarnings(root, map, rows, samples, base) {
  const points = consumerPoints(map);
  const cited = new Set((field(map, '同类扫描', '触碰的规则') ?? '').match(RULE_ID) ?? []);
  const relevant = rows.filter(({ ID }) => cited.has(ID));
  if (!points.length && !relevant.length) return [];
  const changes = deliveryChanges(root, samples, base);
  const checked = new Set(['改动路径', '依赖方回扫'].flatMap((key) => backticks(field(map, '同类扫描', key)))
    .map((path) => projectPath(root, filePart(path))).filter(Boolean));
  const missing = new Set();
  const unchanged = new Set();
  for (const { raw, readOnly, remove } of points) {
    const path = projectPath(root, raw);
    const kind = path ? pathKind(root, path) : 'outside';
    if (kind === 'file' || (remove && kind === 'missing' && changes.removed?.has(path))) {
      checked.add(path);
      if (!readOnly && changes.paths && !changes.paths.has(path)) unchanged.add(path);
    } else missing.add(raw);
  }
  const warnings = [];
  if (missing.size) warnings.push('消费点路径不存在、并非文件或超出项目范围：' + list([...missing]));
  if (changes.issue) return [...warnings, '消费点差集：' + changes.issue];
  if (unchanged.size) warnings.push('消费点声称有处置，但 Git 差异未见改动：' + list([...unchanged]) + '。仅核查时请写「只读」或「不改」');
  for (const row of relevant) {
    const result = registeredConsumers(root, row, samples);
    if (result.issue) warnings.push(row.ID + ' 消费点差集：' + result.issue);
    else {
      const omitted = result.paths.filter((path) => !changes.paths.has(path) && !checked.has(path));
      if (omitted.length) warnings.push(row.ID + ' 消费者待回扫（未见于卡片或 Git 差异）：' + list(omitted));
    }
  }
  return warnings;
}
