import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { resolveModelInfo, type RemoteModel } from '@closure/shared-contracts';
import {
  getLinuxStaticUserBinDirs,
  mergeLinuxPathWithUserBins,
} from '@closure/shell-core/platform/adapter/linux/shellEnv';
import { getCachedDarwinHydratedPath as getHydratedPosixPath } from '@closure/shell-core/platform/adapter/darwin/shellPath';
import { resolvePrivateProfileHostHome } from './antigravityHostHome';

const binaryNames = (platform: NodeJS.Platform): readonly string[] =>
  platform === 'win32' ? ['agy.exe', 'antigravity-cli.exe'] : ['agy', 'antigravity-cli'];

function joinLinuxPath(base: string, ...segments: string[]): string {
  return base.startsWith('/') ? path.posix.join(base, ...segments) : path.join(base, ...segments);
}

function linuxAgyLocations(home: string): string[] {
  const staticBinCandidates = getLinuxStaticUserBinDirs(home).map((dir) =>
    joinLinuxPath(dir, 'agy'),
  );
  return [
    ...new Set([
      joinLinuxPath(home, '.local', 'bin', 'agy'),
      joinLinuxPath(home, '.antigravity', 'bin', 'agy'),
      joinLinuxPath(home, '.npm-global', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/usr/bin/agy',
      '/opt/Antigravity/bin/agy',
      '/opt/antigravity/bin/agy',
      '/usr/share/antigravity/bin/agy',
      '/snap/bin/agy',
      '/home/linuxbrew/.linuxbrew/bin/agy',
      ...staticBinCandidates,
    ]),
  ];
}

export function knownLocations(
  home: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'darwin') {
    return [
      path.join(home, '.gemini', 'antigravity', 'bin', 'agy'),
      path.join(home, '.antigravity', 'bin', 'agy'),
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
      path.join(
        home,
        'Applications',
        'Antigravity.app',
        'Contents',
        'Resources',
        'app',
        'bin',
        'agy',
      ),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      path.join(home, '.local', 'bin', 'agy'),
    ];
  }
  if (platform === 'linux') {
    return linuxAgyLocations(home);
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(localAppData, 'agy', 'bin', 'antigravity-cli.exe'),
      path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
      path.join(localAppData, 'Programs', 'antigravity', 'resources', 'app', 'bin', 'agy.exe'),
      path.join(home, '.local', 'bin', 'agy.exe'),
      path.join(home, '.gemini', 'bin', 'agy.exe'),
    ];
  }
  return [];
}

const LINUX_SNAP_BIN_CANDIDATE_RE = /^\/(?:var\/lib\/snapd\/)?snap\/bin\/[^/]+$/;
const LINUX_SNAP_LAUNCHER_TARGET_RE = /^\/(?:usr\/bin\/snap|snap\/snapd\/[^/]+\/usr\/bin\/snap)$/;

export async function existingFile(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  try {
    const canonical = await fs.realpath(candidate);
    const stat = await fs.lstat(canonical);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    if (platform === 'win32') {
      // Never admit `.cmd` / `.bat` / script wrappers on Windows: direct spawn with
      // `shell: false` and Windows Job Object tracking require a real `.exe`.
      if (path.extname(canonical).toLowerCase() !== '.exe') return undefined;
    } else if ((stat.mode & 0o111) === 0) {
      return undefined;
    }
    if (platform === 'linux') {
      const resolvedCandidate = candidate.startsWith('/')
        ? path.posix.resolve(candidate)
        : path.resolve(candidate);
      if (
        LINUX_SNAP_BIN_CANDIDATE_RE.test(resolvedCandidate) &&
        LINUX_SNAP_LAUNCHER_TARGET_RE.test(canonical)
      ) {
        return resolvedCandidate;
      }
    }
    return canonical;
  } catch {
    return undefined;
  }
}

export async function resolveAntigravityExecutable(selected?: string): Promise<string | undefined> {
  const BINARY_NAMES = binaryNames(process.platform);
  let candidates: string[];
  if (selected) {
    candidates = [selected];
  } else {
    const currentHome = os.homedir();
    const hostHome = resolvePrivateProfileHostHome({
      currentHome,
      env: process.env,
      platform: process.platform,
    });
    const known = [
      ...knownLocations(currentHome, process.platform, process.env),
      ...(hostHome
        ? knownLocations(hostHome, process.platform, { ...process.env, LOCALAPPDATA: undefined })
        : []),
    ];
    candidates = [...new Set([...known, ...BINARY_NAMES])];
  }
  const rawPath =
    process.platform === 'linux'
      ? mergeLinuxPathWithUserBins(process.env.PATH)
      : process.platform === 'darwin'
        ? getHydratedPosixPath(process.env)
        : (process.env.PATH ?? '');
  const pathDirs = rawPath.split(path.delimiter).filter(Boolean);
  for (const candidate of candidates) {
    const paths =
      path.isAbsolute(candidate) || candidate.includes('/') || candidate.includes('\\')
        ? [path.resolve(candidate)]
        : pathDirs.map((directory) => path.resolve(directory, candidate));
    for (const file of paths) {
      const resolved = await existingFile(file, process.platform);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

/**
 * 模型 id 合法字符白名单（CR-12，09-12 agy provider CR 批）：slug 族 = 字母数字 +
 * `. _ : + / -`。`agy models` 的横幅/提示行（含空格、中文、制表符以外的箱线字符等）
 * 不成假模型 id 被选中持久化——白名单外的首列整行跳过。
 */
const AGY_MODEL_ID_RE = /^[A-Za-z0-9._:+/-]+$/;

/**
 * `agy models` TSV 输出 → RemoteModel 列表。每行 `slug<TAB>显示名`；显示名缺席时
 * 回落 registry alias；capability 经 registry 推断（未知 slug 兜底 text——与 HTTP
 * 发现 listModels 同一映射源，盘上 healDerivedModelFields 读侧重算同源）。
 */
export function parseAgyModelsTsv(stdout: string): RemoteModel[] {
  const out: RemoteModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf('\t');
    const id = (tabIdx >= 0 ? line.slice(0, tabIdx) : line).trim();
    // CR-12：噪声/横幅行（首列含白名单外字符——空格、提示文案等）不成假模型 id。
    if (!id || !AGY_MODEL_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const displayName = tabIdx >= 0 ? line.slice(tabIdx + 1).trim() : '';
    const info = resolveModelInfo(id);
    out.push({ id, capability: info.capability, alias: displayName || info.alias });
  }
  return out;
}

/**
 * 空请求时的默认可执行候选（探测序）：Windows 先试独立安装目录
 * `%LOCALAPPDATA%\agy\bin\agy.exe`（装机实证路径）再试 PATH 上的 `agy.exe`；macOS
 * 先枚举常见 bin 目录（多 OS R4：打包 app 经 Finder/launchpad 启动继承极简 PATH——
 * homebrew / 用户级安装目录不在其中，裸名探测必 ENOENT）再落 PATH 裸名兜底（终端
 * 开发场景）；Linux 同病同修（CR-8：GUI 菜单启动的桌面会话 PATH 同样极简，用户级
 * `~/.local/bin` 与系统级 `/usr/local/bin` 安装位不在其中）——先用户级安装惯例位、
 * 再系统级手动安装惯例位，最后 PATH 裸名兜底；其余平台直接 PATH 上的 `agy`。
 * 纯函数——platform/env 由调用方传入供单测。
 */
export function defaultAgyExecutableCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform === 'darwin') {
    const home = os.homedir();
    return [
      path.join(home, '.gemini', 'antigravity', 'bin', 'agy'),
      path.join(home, '.antigravity', 'bin', 'agy'),
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      path.join(home, '.local', 'bin', 'agy'),
      'agy',
    ];
  }
  if (platform === 'linux') {
    return [...linuxAgyLocations(os.homedir()), 'agy'];
  }
  if (platform !== 'win32') return ['agy'];
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return [path.join(localAppData, 'agy', 'bin', 'agy.exe'), 'agy.exe'];
}
