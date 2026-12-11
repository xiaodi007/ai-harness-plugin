import { spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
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
const split = (stdout) => stdout.split('\0').filter(Boolean);

function gitChanges(root, base) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (args) => spawnSync('git', args, {
    cwd: root, env: { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8',
    timeout: 1200, maxBuffer: 4 * 1024 * 1024,
  });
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
