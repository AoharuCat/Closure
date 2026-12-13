import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { readFile, writeFile, stat, readdir, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { resolveClosureConfigDir } from './closureUserDirs';

/**
 * Internal Closure workspace directories under `<project>/.closure/` that are NEVER skill packages.
 * Combined with strict `SKILL.md` / `skill.json` verification for project-local packages so
 * runtime/internal folders (e.g. `inquiry`, `runtime`, `chapter-archive`, `trash`) are never
 * misclassified as empty ghost skill packages (`inquiry (0)`, `runtime (0)`).
 */
export const RESERVED_DIRS = new Set([
  'sessions',
  'artifacts',
  'config',
  'runtime',
  'inquiry',
  'chapter-archive',
  'trash',
  'cache',
  'backups',
  'logs',
  'tmp',
  'locks',
  'snapshots',
  'checkpoints',
  'indexes',
  'research-cache',
  'lcm',
  'outbox',
  'media',
  'db',
  'state',
]);

export interface RuntimeConfig {
  externalSkillRoots: string[];
}

export interface SkillPackageConfig {
  enabled: boolean;
  disabledSkills?: string[];
}

export interface SkillsConfig {
  packages: Record<string, SkillPackageConfig>;
}

function getUserOrisonDir(): string {
  return resolveClosureConfigDir();
}

function getUserSkillsDir(): string {
  return path.join(getUserOrisonDir(), 'skills');
}

function getSkillsConfigPath(): string {
  return path.join(getUserOrisonDir(), 'skills.json');
}

export async function loadSkillsConfig(): Promise<SkillsConfig> {
  try {
    const raw = await readFile(getSkillsConfigPath(), 'utf-8');
    return JSON.parse(raw) as SkillsConfig;
  } catch {
    return { packages: {} };
  }
}

async function saveSkillsConfig(config: SkillsConfig): Promise<void> {
  const dir = getUserOrisonDir();
  await mkdir(dir, { recursive: true });
  await writeFile(getSkillsConfigPath(), JSON.stringify(config, null, 2), 'utf-8');
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const s = await stat(filePath);
    return s.isFile();
  } catch {
    return false;
  }
}

/** Returns true iff `dirPath` directly contains a `SKILL.md` or `skill.json` manifest file. */
async function hasSkillManifestFile(dirPath: string): Promise<boolean> {
  return (
    (await isRegularFile(path.join(dirPath, 'SKILL.md'))) ||
    (await isRegularFile(path.join(dirPath, 'skill.json')))
  );
}

/**
 * Verifies that `skillRoot` actually holds at least one real skill (either directly containing
 * `SKILL.md`/`skill.json`, or having at least one child directory with `SKILL.md`/`skill.json`).
 */
async function hasVerifiedSkillsInRoot(skillRoot: string): Promise<boolean> {
  if (await hasSkillManifestFile(skillRoot)) return true;
  try {
    const entries = await readdir(skillRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (await hasSkillManifestFile(path.join(skillRoot, entry.name))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export async function loadRuntimeConfig(projectPath: string): Promise<RuntimeConfig> {
  const userSkillsDir = getUserSkillsDir();
  const config = await loadSkillsConfig();
  const roots: string[] = [];

  // 全局 ~/.closure/skills/
  try {
    const entries = await readdir(userSkillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const pkgConfig = config.packages[entry.name];
      if (pkgConfig && pkgConfig.enabled === false) continue;
      roots.push(await resolveSkillRoot(path.join(userSkillsDir, entry.name)));
    }
  } catch {
    // ~/.closure/skills/ doesn't exist yet
  }

  // 项目本地 <projectPath>/.closure/（仅扫描显式 skills 目录或经校验确含 SKILL.md/skill.json 的真实技能包）
  const localOrisonDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME);
  try {
    const entries = await readdir(localOrisonDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (RESERVED_DIRS.has(entry.name)) continue;
      const pkgConfig = config.packages[entry.name];
      if (pkgConfig && pkgConfig.enabled === false) continue;
      const pkgDir = path.join(localOrisonDir, entry.name);
      const skillRoot = await resolveSkillRoot(pkgDir);
      if (!(await hasVerifiedSkillsInRoot(skillRoot))) {
        continue;
      }
      roots.push(skillRoot);
    }
  } catch {
    // .closure/ doesn't exist in project
  }

  return { externalSkillRoots: roots };
}

async function resolveSkillRoot(pkgDir: string): Promise<string> {
  const skillsSubDir = path.join(pkgDir, 'skills');
  try {
    const s = await stat(skillsSubDir);
    if (s.isDirectory()) return skillsSubDir;
  } catch {
    /* no skills/ subfolder */
  }
  return pkgDir;
}

export interface SkillPackageInfo {
  name: string;
  path: string;
  enabled: boolean;
  skills: Array<{ name: string; description?: string; enabled: boolean }>;
}

export async function listSkillPackages(projectPath?: string): Promise<SkillPackageInfo[]> {
  const config = await loadSkillsConfig();
  const packages: SkillPackageInfo[] = [];

  async function scanDir(dir: string, projectLocal = false) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        if (projectLocal && RESERVED_DIRS.has(entry.name)) continue;
        const pkgPath = path.join(dir, entry.name);
        const pkgConfig = config.packages[entry.name];
        const enabled = pkgConfig?.enabled !== false;
        const disabledSkills = pkgConfig?.disabledSkills ?? [];
        const skillRoot = await resolveSkillRoot(pkgPath);

        const skills: SkillPackageInfo['skills'] = [];
        try {
          if (await hasSkillManifestFile(skillRoot)) {
            skills.push({
              name: entry.name,
              description: await readSkillDescription(skillRoot),
              enabled: !disabledSkills.includes(entry.name),
            });
          } else {
            const skillEntries = await readdir(skillRoot, { withFileTypes: true });
            for (const se of skillEntries) {
              if (!se.isDirectory() || se.name.startsWith('.')) continue;
              const skillDir = path.join(skillRoot, se.name);
              if (projectLocal && !(await hasSkillManifestFile(skillDir))) continue;
              skills.push({
                name: se.name,
                description: await readSkillDescription(skillDir),
                enabled: !disabledSkills.includes(se.name),
              });
            }
          }
        } catch {
          /* empty package */
        }

        // Project-local directories with 0 verified skills are never surfaced as ghost packages.
        if (projectLocal && skills.length === 0) continue;

        packages.push({ name: entry.name, path: pkgPath, enabled, skills });
      }
    } catch {
      /* dir doesn't exist */
    }
  }

  await scanDir(getUserSkillsDir(), false);
  if (projectPath) await scanDir(path.join(projectPath, WORKSPACE_DIRECTORY_NAME), true);

  return packages;
}

async function readSkillDescription(skillDir: string): Promise<string | undefined> {
  try {
    const manifestPath = path.join(skillDir, 'skill.json');
    const raw = await readFile(manifestPath, 'utf-8');
    const manifest = JSON.parse(raw);
    return manifest.description;
  } catch {
    try {
      const mdPath = path.join(skillDir, 'SKILL.md');
      const content = await readFile(mdPath, 'utf-8');
      const match = content.match(/^description:\s*(.+)$/m);
      return match?.[1]?.trim();
    } catch {
      return undefined;
    }
  }
}

export async function setPackageEnabled(packageName: string, enabled: boolean): Promise<void> {
  const config = await loadSkillsConfig();
  if (!config.packages[packageName]) {
    config.packages[packageName] = { enabled };
  } else {
    config.packages[packageName].enabled = enabled;
  }
  await saveSkillsConfig(config);
}

export async function setSkillEnabled(
  packageName: string,
  skillName: string,
  enabled: boolean,
): Promise<void> {
  const config = await loadSkillsConfig();
  if (!config.packages[packageName]) {
    config.packages[packageName] = { enabled: true, disabledSkills: [] };
  }
  const pkg = config.packages[packageName];
  if (!pkg.disabledSkills) pkg.disabledSkills = [];

  if (enabled) {
    pkg.disabledSkills = pkg.disabledSkills.filter((s) => s !== skillName);
  } else if (!pkg.disabledSkills.includes(skillName)) {
    pkg.disabledSkills.push(skillName);
  }
  await saveSkillsConfig(config);
}
