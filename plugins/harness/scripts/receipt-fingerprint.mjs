import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync } from 'node:fs';
import { posix, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { CARD_FENCE, CARD_HEADING, CARD_STATUS, stripCardComments } from './card-markdown.mjs';

const VERSION = 2;
const SAMPLE_MS = 2_000;
const RACY_NS = 1_000_000_000n;
const MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_CHANGES = 5;
const CARD_HEADER_BYTES = 4096;
const GIT_SETTINGS = [
  '-c', 'core.fsmonitor=false', '-c', 'core.ignoreStat=false', '-c', 'core.trustctime=true',
  '-c', 'core.checkStat=default', '-c', 'core.untrackedCache=false',
];
const ATTRS = new Set(['text', 'crlf', 'eol', 'filter', 'ident', 'working-tree-encoding']);
const CARD_STATES = new Set(['active', 'waiting', 'done', 'dropped', 'parked', 'todo']);
const FILTER_SETTING = /^filter[.](.+)[.](?:clean|process|required)$/;
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const repoPath = (root, path) => relative(root, path).split(sep).join('/');
const digest = (text) => createHash('sha256').update(text).digest('hex');

function gitReader(root, deadline) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
  };
  return (args, { input, emptyCode, config = [] } = {}) => {
    const time = Math.floor(deadline - performance.now());
    if (time <= 0) throw new Error('工作树采样超时');
    const settings = Object.fromEntries(config.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value],
    ]));
    const commandEnv = config.length ? { ...env, ...settings, GIT_CONFIG_COUNT: String(config.length) } : env;
    const result = spawnSync('git', [...GIT_SETTINGS, ...args], { cwd: root, input, env: commandEnv, timeout: time, maxBuffer: MAX_OUTPUT });
    if (result.error?.code === 'ETIMEDOUT') throw new Error('工作树采样超时');
    if (result.error || result.status !== 0 && result.status !== emptyCode) {
      throw new Error(`Git 枚举失败（${result.error?.code ?? result.signal ?? result.status}）`);
    }
    return result.stdout;
  };
}

function nulFields(output) {
  if (!output.length) return [];
  if (output.at(-1) !== 0) throw new Error('Git 枚举结果不完整');
  try { return decode.decode(output.subarray(0, -1)).split('\0'); }
  catch { throw new Error('Git 路径或属性包含无法表示的非 UTF-8 数据'); }
}

function scopePolicy(project) {
  const value = project.config?.receiptScope;
  const exclude = value?.exclude === undefined ? [] : value.exclude;
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) {
    throw new Error('receiptScope 应为对象');
  }
  if (!Array.isArray(exclude) || exclude.some((name) => typeof name !== 'string'
    || !name.trim() || /[\\\0]/.test(name) || name.split('/').some((part) => !part || part === '.' || part === '..'))) {
    throw new Error('receiptScope.exclude 应为项目内相对文件路径列表');
  }
  const { gitRoot, root, cards } = project;
  const exact = new Set(exclude.map((name) => repoPath(gitRoot, resolve(root, name))));
  const cardDir = cards?.dir === undefined ? null : repoPath(gitRoot, resolve(root, cards.dir));
  const recordRoots = [...new Set(['', repoPath(gitRoot, root)])];
  const recordPrefix = recordRoots.map((path) => path ? `${path}/.harness/` : '.harness/');
  return {
    id: digest(JSON.stringify([VERSION, cardDir, recordRoots, [...exact].sort()])),
    excludes(path) {
      if (exact.has(path)) return true;
      return recordPrefix.some((prefix) => {
        if (!path.startsWith(prefix)) return false;
        const name = path.slice(prefix.length);
        return ['.gitignore', 'test-lock.jsonl', 'brief-seen'].includes(name) || /^(?:receipts|mutation|brief-seen\.d)(?:\/|$)/.test(name);
      });
    },
    cardCandidate(path) {
      if (cardDir === null || cardDir && !path.startsWith(`${cardDir}/`)) return false;
      const rel = cardDir ? path.slice(cardDir.length + 1) : path;
      const name = posix.basename(rel);
      return name.endsWith('.md') && name !== 'README.md' && !name.startsWith('_')
        && (!rel.includes('/') || rel.startsWith('archive/'));
    },
  };
}

function indexEntries(git, policy) {
  const entries = new Map();
  for (const line of nulFields(git(['ls-files', '--stage', '-v', '--others', '--exclude-standard', '-z']))) {
    const untracked = line.startsWith('? ');
    const tab = line.indexOf('\t');
    const path = untracked ? line.slice(2) : line.slice(tab + 1);
    if (policy.excludes(path)) continue;
    if (untracked) {
      if (path.endsWith('/')) throw new Error(`嵌套 Git 仓库未纳入范围：${path}`);
      entries.set(path, null);
      continue;
    }
    const fields = tab > 0 && line.slice(0, tab).match(/^([A-Za-z?]) ([0-7]{6}) ([0-9a-f]+) ([0-3])$/);
    if (!fields) throw new Error('无法识别 Git 索引条目');
    const [, tag, mode, id, stage] = fields;
    if (stage !== '0') throw new Error(`Git 索引存在未合并路径：${path}`);
    if (mode === '160000') throw new Error(`子模块未纳入范围：${path}`);
    if (!['100644', '100755', '120000'].includes(mode)) throw new Error(`未支持的 Git 索引文件类型：${path}`);
    entries.set(path, { tag, mode, id });
  }
  return entries;
}

// 转换可能使干净索引的 blob 与磁盘字节不同。对这些文件直接读取磁盘。
function gitContentInfo(git, entries) {
  const pattern = '^(core[.]autocrlf|extensions[.]objectformat|filter[.].+[.](clean|process|required))$';
  const config = new Map(nulFields(git(['config', '--null', '--get-regexp', pattern], { emptyCode: 1 }))
    .map((line) => {
      const newline = line.indexOf('\n');
      return newline < 0 ? [line, 'true'] : [line.slice(0, newline), line.slice(newline + 1)];
    }));
  const hash = config.get('extensions.objectformat') ?? 'sha1';
  if (!['sha1', 'sha256'].includes(hash)) throw new Error(`未支持的 Git 对象格式：${hash}`);
  const autocrlf = !/^(?:false|no|off|0)$/i.test(config.get('core.autocrlf') ?? 'false');
  const paths = [...entries].filter(([, entry]) => entry?.tag === 'H' && entry.mode !== '120000').map(([path]) => path);
  const rawPaths = new Set();
  if (autocrlf || !paths.length) return { hash, rawPaths, dirty: new Set(), sizes: new Map() };
  const attrs = nulFields(git(['check-attr', '--all', '-z', '--stdin'], { input: paths.join('\0') + '\0' }));
  if (attrs.length % 3 !== 0) throw new Error('Git 属性结果不完整');
  for (let i = 0; i < attrs.length; i += 3) {
    const [path, attr, value] = attrs.slice(i, i + 3);
    if (!ATTRS.has(attr) || value === 'unset' || value === 'unspecified') continue;
    rawPaths.add(path);
  }
  // diff-files 核对全仓索引，范围外路径也可能需要 Git 重读。
  const filters = new Set([...config.keys()].map((key) => key.match(FILTER_SETTING)?.[1]).filter(Boolean));
  const noFilters = [...filters].flatMap((name) => [
    [`filter.${name}.clean`, ''], [`filter.${name}.process`, ''], [`filter.${name}.required`, 'false'],
  ]);
  const dirty = new Set(nulFields(git(['diff-files', '--name-only', '-z',
    '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--'], { config: noFilters })));
  const reusable = paths.filter((path) => !dirty.has(path) && !rawPaths.has(path));
  return { hash, rawPaths, dirty, sizes: blobSizes(git, reusable.map((path) => entries.get(path).id)) };
}

// 即使当前属性取消了转换，也用磁盘大小排除已知与索引字节不同的 blob。
function blobSizes(git, ids) {
  const sizes = new Map();
  if (ids.length) {
    const input = [...new Set(ids)].join('\n') + '\n';
    const output = git(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input });
    for (const line of output.toString('ascii').split('\n')) {
      const blob = line.match(/^([0-9a-f]+) blob (\d+)$/);
      if (blob) sizes.set(blob[1], BigInt(blob[2]));
    }
  }
  return sizes;
}

function fileStat(root, path, dirs) {
  const parent = posix.dirname(path);
  function physicalDirectory(dir) {
    if (!dirs.has(dir)) dirs.set(dir, physicalDirectory(posix.dirname(dir)) && Boolean(lstatIfPresent(resolve(root, dir))?.isDirectory()));
    return dirs.get(dir);
  }
  return physicalDirectory(parent) ? lstatIfPresent(resolve(root, path)) : null;
}

function lstatIfPresent(path) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

const sameFile = (a, b) => a && b && ['dev', 'ino', 'size', 'mode', 'ctimeNs', 'mtimeNs'].every((key) => a[key] === b[key]);
const blobHash = (hash, size) => createHash(hash).update(`blob ${size}\0`);

function readRawId(hash, full, path, stat, scratch, deadline) {
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFile(stat, fstatSync(fd, { bigint: true }))) throw new Error(`采样期间文件变化：${path}`);
    const sha = blobHash(hash, stat.size);
    let total = 0n;
    for (;;) {
      if (performance.now() > deadline) throw new Error('工作树采样超时');
      const read = readSync(fd, scratch);
      if (!read) break;
      total += BigInt(read);
      sha.update(scratch.subarray(0, read));
    }
    if (total !== stat.size || !sameFile(stat, lstatIfPresent(full))) throw new Error(`采样期间文件变化：${path}`);
    return sha.digest('hex');
  } finally { closeSync(fd); }
}

function taskCard(full, path, stat, scratch) {
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFile(stat, fstatSync(fd, { bigint: true }))) throw new Error(`采样期间文件变化：${path}`);
    const size = readSync(fd, scratch, 0, CARD_HEADER_BYTES, 0);
    if (!sameFile(stat, lstatIfPresent(full))) throw new Error(`采样期间文件变化：${path}`);
    const header = stripCardComments(scratch.toString('utf8', 0, size));
    let fenced = false;
    for (const line of header.split('\n')) {
      if (CARD_FENCE.test(line)) { fenced = !fenced; continue; }
      if (fenced) continue;
      if (CARD_HEADING.test(line)) break;
      if (CARD_STATES.has(line.match(CARD_STATUS)?.[1])) return true;
    }
    return false;
  } finally { closeSync(fd); }
}

// 清单仅在内存中保留，用于比较两次采样。Git 和文件 I/O 失败只会降级时效提示。
export function sampleWorktree(project, previous) {
  const t0 = performance.now();
  const safeBefore = BigInt(Date.now()) * 1_000_000n - RACY_NS;
  const deadline = t0 + SAMPLE_MS;
  try {
    if (!project.gitRoot) throw new Error('无 Git 工作树');
    const git = gitReader(project.gitRoot, deadline);
    const policy = scopePolicy(project);
    const index = indexEntries(git, policy);
    const { hash, dirty, rawPaths, sizes } = gitContentInfo(git, index);
    const scratch = Buffer.allocUnsafe(64 * 1024);
    const dirs = new Map([['.', true]]);
    const files = new Map();
    const cache = new Map();
    const prior = previous?.scope === policy.id && previous.hash === hash ? previous.cache : null;
    const sha = createHash('sha256');
    for (const path of [...index.keys()].sort()) {
      if (performance.now() > deadline) throw new Error('工作树采样超时');
      const entry = index.get(path);
      const stat = fileStat(project.gitRoot, path, dirs);
      if (!stat) continue;
      const full = resolve(project.gitRoot, path);
      let type;
      let id;
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(full, { encoding: 'buffer' });
        type = 'symlink';
        id = blobHash(hash, target.length).update(target).digest('hex');
      } else if (stat.isFile()) {
        const safeStat = stat.ctimeNs < safeBefore && stat.mtimeNs < safeBefore;
        const saved = prior?.get(path);
        const last = safeStat && sameFile(stat, saved?.stat) ? saved : null;
        const observed = { stat };
        if (policy.cardCandidate(path)) {
          observed.card = last?.card ?? taskCard(full, path, stat, scratch);
          if (safeStat) cache.set(path, observed);
          if (observed.card) continue;
        }
        type = Number(stat.mode & 0o111n);
        const reuse = safeStat && entry?.tag === 'H' && entry.mode !== '120000'
          && sizes.get(entry.id) === stat.size && !rawPaths.has(path) && !dirty.has(path);
        if (reuse) id = entry.id;
        else {
          id = observed.raw = last?.raw ?? readRawId(hash, full, path, stat, scratch, deadline);
          if (safeStat) cache.set(path, observed);
        }
      } else {
        // 索引中的普通文件被目录替换时，其子文件作为未跟踪路径单独枚举。
        if (stat.isDirectory() && entry) continue;
        throw new Error(`未支持的工作树文件类型：${path}`);
      }
      const value = JSON.stringify([type, id]);
      files.set(path, value);
      sha.update(JSON.stringify([path, value]) + '\n');
    }
    return { scope: policy.id, digest: sha.digest('hex'), files, hash, cache, durationMs: performance.now() - t0 };
  } catch (error) {
    return { reason: error.code ? `工作树文件读不了（${error.code}）` : error.message, durationMs: performance.now() - t0 };
  }
}

export function bindWorktree(before, after) {
  const base = { version: VERSION, fingerprintMs: Math.round(before.durationMs + after.durationMs) };
  if (before.reason || after.reason || before.scope !== after.scope) {
    const reasons = [before.reason && `运行前：${before.reason}`, after.reason && `运行后：${after.reason}`].filter(Boolean);
    return {
      ...base, status: 'unavailable', reason: reasons.join('、') || '采样范围发生变化',
      before: before.digest ?? null, after: after.digest ?? null,
    };
  }
  const binding = { ...base, scope: before.scope, before: before.digest, after: after.digest };
  if (before.digest === after.digest) return { ...binding, status: 'stable' };
  const paths = [];
  let more = 0;
  for (const path of [...new Set([...before.files.keys(), ...after.files.keys()])].sort()) {
    if (before.files.get(path) === after.files.get(path)) continue;
    if (paths.length < MAX_CHANGES) paths.push(path);
    else more++;
  }
  return { ...binding, status: 'changed', paths, more };
}

function changedDuringRun(binding) {
  const paths = Array.isArray(binding.paths) ? binding.paths.slice(0, MAX_CHANGES)
    .filter((path) => typeof path === 'string').map((path) => JSON.stringify(path)).join('、') : '';
  const more = Number.isInteger(binding.more) && binding.more > 0 ? `（另有 ${binding.more} 条）` : '';
  return `运行期间输入变化${paths ? `：${paths}${more}` : ''}`;
}

export function bindingSummary(binding) {
  if (binding.status === 'changed') return changedDuringRun(binding);
  if (binding.status === 'stable') return `已绑定工作树 ${binding.after.slice(0, 12)}`;
  return `工作树不可比：${binding.reason}`;
}

// 历史红回执无需与当前代码相同。它自己的运行期变化或未绑定状态仍可提示。
export function bindingWarning(receipt, current) {
  const binding = receipt.binding;
  if (binding === undefined) return '历史回执未绑定工作树内容';
  if (binding?.version !== VERSION) return '工作树不可比：回执范围版本不同或记录无效';
  if (binding.status === 'changed') return changedDuringRun(binding);
  if (binding.status === 'unavailable') return `工作树不可比：${binding.reason ?? '历史采样未完成'}`;
  const validDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  if (binding.status !== 'stable' || !validDigest(binding.after)
    || binding.before !== binding.after || !validDigest(binding.scope)) {
    return '工作树不可比：回执绑定记录无效';
  }
  if (receipt.expectFail || receipt.exit !== 0) return null;
  const now = current();
  if (now.reason) return `工作树不可比：${now.reason}`;
  if (now.scope !== binding.scope) return '工作树不可比：回执范围或排除配置不同';
  if (now.digest !== binding.after) return '回执已过期：当前工作树内容与执行时不同';
  return null;
}
