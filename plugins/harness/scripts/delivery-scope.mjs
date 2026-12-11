import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { inside } from './project-scope.mjs';

export function projectPath(root, path) {
  if (!path || isAbsolute(path) || /[\0\r\n]/.test(path)) return null;
  const full = resolve(root, path);
  return inside(root, full) ? (relative(root, full).split(sep).join('/') || '.') : null;
}

export function pathKind(root, path) {
  try {
    const actual = realpathSync(resolve(root, path));
    const stat = statSync(actual);
    if (!inside(root, actual)) return 'outside';
    if (stat.isFile()) return 'file';
    if (stat.isDirectory()) return 'directory';
    return 'unavailable';
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : 'unavailable';
  }
}

const changedPaths = Symbol('delivery Git changes');
const stagedWarnings = Symbol('staged worktree warnings');
const split = (stdout) => stdout.split('\0').filter(Boolean);

function scopedGit(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return (args) => spawnSync('git', args, {
    cwd: root, env: { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8',
    timeout: 1200, maxBuffer: 4 * 1024 * 1024,
  });
}

function gitChanges(root, base) {
  const git = scopedGit(root);
  const ref = git(['rev-parse', '--verify', '--quiet', '--end-of-options', base + '^{commit}']);
  const unborn = base === 'HEAD' && ref.status === 1 && !ref.stderr;
  if (ref.status !== 0 && !unborn) return { issue: '无法读取 Git 比较基线 ' + base };
  const fresh = git(['ls-files', '-z', '--others', '--exclude-standard', ...(unborn ? ['--cached'] : []), '--', '.']);
  if (fresh.status !== 0) return { issue: '无法读取 Git 工作区的新增路径' };
  const paths = new Set(split(fresh.stdout));
  const removed = new Set();
  if (!unborn) {
    // 关闭移名识别，移出的旧路径和移入的新路径都会进入相应项目的改动集。
    const diff = git(['diff', '--name-status', '--relative', '--no-renames', '--no-ext-diff', '-z', ref.stdout.trim(), '--', '.']);
    if (diff.status !== 0) return { issue: '无法读取 Git 改动路径' };
    const changes = split(diff.stdout);
    for (let i = 0; i < changes.length; i += 2) {
      const [status, path] = changes.slice(i, i + 2);
      paths.add(path);
      if (status === 'D') removed.add(path);
    }
  }
  return { paths, removed };
}

export function deliveryChanges(root, samples, base = 'HEAD') {
  if (!samples.has(changedPaths)) samples.set(changedPaths, new Map());
  const cache = samples.get(changedPaths);
  const key = JSON.stringify([root, base]);
  if (!cache.has(key)) cache.set(key, gitChanges(root, base));
  return cache.get(key);
}

function stagedWarning(root) {
  const git = scopedGit(root);
  const options = ['--relative', '--no-renames', '--no-ext-diff', '--no-textconv', '-z'];
  const failed = '暂存区差异：无法核对 Git 暂存区与磁盘内容';
  const staged = git(['diff', '--cached', '--raw', ...options, '--', '.']);
  if (staged.status !== 0) {
    const location = git(['rev-parse', '--show-toplevel']);
    return location.error?.code === 'ENOENT' || /not a git repository/.test(location.stderr ?? '') ? null : failed;
  }
  const changes = split(staged.stdout);
  if (!changes.length) return null;
  const disk = git(['diff', '--name-only', ...options, '--', '.']);
  if (disk.status !== 0) return failed;
  const unstaged = new Set(split(disk.stdout));
  const mismatched = [];
  for (let i = 0; i < changes.length; i += 2) {
    const [metadata, path] = changes.slice(i, i + 2);
    const [oldMode, , , , status] = metadata.slice(1).split(' ');
    if (status === 'U') continue;
    if (unstaged.has(path)) mismatched.push(path);
    else if (status === 'D') {
      // 普通目录只是子路径容器，原 gitlink 仍需核对磁盘上的子模块目录。
      try {
        const entry = lstatSync(resolve(root, path), { throwIfNoEntry: false });
        if (entry && (!entry.isDirectory() || oldMode === '160000')) mismatched.push(path);
      } catch (error) {
        if (error.code !== 'ENOTDIR') return failed;
      }
    }
  }
  if (!mismatched.length) return null;
  const files = mismatched.slice(0, 5).map((path) => JSON.stringify(path)).join('、');
  const more = mismatched.length > 5 ? `（另 ${mismatched.length - 5} 个）` : '';
  return `暂存区与磁盘内容不一致：${files}${more}。磁盘回执只能证明实际执行的版本`;
}

export function stagedWorktreeWarning(root, samples) {
  if (!samples.has(stagedWarnings)) samples.set(stagedWarnings, new Map());
  const cache = samples.get(stagedWarnings);
  if (!cache.has(root)) cache.set(root, stagedWarning(root));
  return cache.get(root);
}
