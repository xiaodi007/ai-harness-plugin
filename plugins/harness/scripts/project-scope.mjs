import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const DEFAULT_CARD_DIR = 'docs/tasks';
export const LEGACY_CARD_DIRS = ['docs/协作/任务', DEFAULT_CARD_DIR, 'tasks'];

export function inside(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function gitTop(cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd, env: { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8', timeout: 2500,
  });
  if (result.error?.code === 'ENOENT' || /not a git repository/.test(result.stderr ?? '')) return null;
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr?.trim() || `git 退出 ${result.status}`);
  return realpathSync(result.stdout.replace(/\r?\n$/, ''));
}

export function existingCardDir(root, candidates = LEGACY_CARD_DIRS) {
  return candidates.find((name) => resolveCardDir(root, name).status === 'ready') ?? null;
}

// 目录尚未建成时也检查可见的父路径，供 init 安全地补建。
export function resolveCardDir(root, value = DEFAULT_CARD_DIR) {
  if (typeof value !== 'string' || !value.trim()) return { status: 'invalid', issue: 'cardDir 应为非空目录路径' };
  const requested = resolve(root, value);
  if (!inside(root, requested)) return { status: 'invalid', issue: `cardDir 超出项目目录：${value}` };
  let probe = requested;
  for (;;) {
    try { lstatSync(probe); } catch (error) {
      if (error.code !== 'ENOENT') return { status: 'invalid', issue: `任务卡目录读不了：${value}（${error.code ?? error.message}）` };
      probe = dirname(probe);
      continue;
    }
    try {
      const physical = realpathSync(probe);
      if (!inside(root, physical)) return { status: 'invalid', issue: `cardDir 超出项目目录：${value}` };
      if (!statSync(physical).isDirectory()) return { status: 'invalid', issue: `任务卡目录不是目录：${value}` };
      const dir = relative(root, resolve(physical, relative(probe, requested))) || '.';
      return probe === requested ? { status: 'ready', dir } : { status: 'missing', dir, issue: `任务卡目录不存在：${value}` };
    } catch (error) { return { status: 'invalid', issue: `任务卡目录读不了：${value}（${error.code ?? error.message}）` }; }
  }
}

// 配置文件无效或退出接入时，仍保留它作为最近的项目边界。
export function resolveProject(start) {
  let cwd = start;
  let gitRoot;
  try {
    cwd = realpathSync(start);
    gitRoot = gitTop(cwd);
  } catch (error) {
    return { cwd, root: cwd, gitRoot: null, status: 'invalid', issue: `项目范围读不了：${String(error.code ?? error.message).slice(0, 100)}` };
  }
  let root = cwd;
  for (;;) {
    const configPath = join(root, '.harness.json');
    try { lstatSync(configPath); } catch (error) {
      if (error.code !== 'ENOENT') return { cwd, root, gitRoot, configPath, status: 'invalid', issue: `.harness.json 读不了：${error.code ?? error.message}` };
      const parent = dirname(root);
      if (root === gitRoot || parent === root) return { cwd, root: gitRoot ?? cwd, gitRoot, status: 'unconfigured' };
      root = parent;
      continue;
    }
    let config;
    try {
      config = JSON.parse(readFileSync(configPath, 'utf8'));
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('应为 JSON 对象');
    } catch (error) { return { cwd, root, gitRoot, configPath, status: 'invalid', issue: `.harness.json 读不了：${error.message.slice(0, 80)}` }; }
    if (config.optOut) return { cwd, root, gitRoot, configPath, config, status: 'opt-out', issue: '本项目已退出 harness 自动治理（optOut）' };
    return { cwd, root, gitRoot, configPath, status: 'configured', config, cards: resolveCardDir(root, config.cardDir) };
  }
}
