import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { loadRuntimeConfig, loadSkillsConfig } from '../runtime/config';
import { loadSkillFromDir } from './loadSkillFromDir';
import { checkMethodologyConsistency } from './methodology';
import type { SkillSecurityFinding } from './skillSecurityGuard';
import { warnSkillDiagnosticOnce } from './warnOnce';
import type { NormalizedSkill } from './types';

export interface BlockedSkillEntry {
  readonly name: string;
  readonly location: string;
  readonly source: NonNullable<NormalizedSkill['source']>;
  readonly reason: string;
  readonly findings: readonly SkillSecurityFinding[];
}

export interface SkillCatalog {
  skills: NormalizedSkill[];
  byName: Map<string, NormalizedSkill>;
  blockedSkills?: BlockedSkillEntry[];
}

// ── bundled 方法论库根（E9.2 D-2）──
//
// 随 app 分发的官方 skill 库（shell resources/skills，打包走 extraResources）。运行时无
// process.resourcesPath 概念（agent 是纯 node 包），由 shell 启动探测真实绝对路径后经
// setter 注入（mirror setPromptsBaseDir 注入缝）。未注入 = 无第三根，行为同现状。
//
// 优先序：project > external > bundled——roots 数组序即优先序（first-root-wins），bundled
// 排最后：用户显式配置（项目/external）永远胜官方随包分发。bundled 被同名 skill 遮蔽时
// 构建期 warn 留痕（mirror craftKbPaths 撞名 warn 纪律——静默遮蔽会让「官方库有但被覆盖」不可见）。
let bundledSkillRoots: string[] = [];

/**
 * Wiring seam：注入 bundled skill 根目录（绝对路径，每个根下是 `<skill-name>/SKILL.md` 目录）。
 * shell main 启动探测到真实基址后调用；根可以多于一个（未来社区包/多套官方库）。
 */
export function setBundledSkillsRoots(roots: string[]): void {
  bundledSkillRoots = roots.map((root) => path.resolve(root));
}

/**
 * 读取当前已注入的 bundled skill 根目录副本（供规划器/写章链只读参考表定位复用，解决开发态 CJS 路径猜测降级）。
 */
export function getBundledSkillRoots(): string[] {
  return [...bundledSkillRoots];
}

/** bundled 根的包级开关固定名（不走 inferPackageName 目录名猜测——`resources/skills` 的父目录名猜出来是 "resources"）。 */
const BUNDLED_PACKAGE_NAME = 'bundled';

export async function buildSkillCatalog(
  projectPath: string,
  extraRoots: string[] = [],
): Promise<SkillCatalog> {
  const runtimeConfig = await loadRuntimeConfig(projectPath);
  const skillsConfig = await loadSkillsConfig();
  const bundledRoots = uniqueRoots(bundledSkillRoots);
  const bundledRootKeys = new Set(bundledRoots.map((root) => rootKey(root)));
  const primaryProjectSkillsRoot = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'skills');
  const legacyProjectSkillsRoot = path.join(projectPath, '.orison', 'skills');
  const projectSkillsRoots = uniqueRoots([primaryProjectSkillsRoot, legacyProjectSkillsRoot]);
  const projectSkillsRootKeys = new Set(projectSkillsRoots.map((root) => rootKey(root)));
  // loadRuntimeConfig 的项目扫描会把 <project>/.closure/skills 再列成 external 根（结构性重复，
  // 先前被 uniqueRoots 静默吞掉）——此处显式剔除主路径与 .orison/skills 向后兼容回退路径，
  // 防 CR-13 丢弃 warn 对这个已知重复每 turn 误发；重复项本就惰性（显式 project 根在前，first-root-wins），剔除零行为差。
  const externalRoots = runtimeConfig.externalSkillRoots.filter(
    (root) => !projectSkillsRootKeys.has(rootKey(root)),
  );
  const roots = uniqueRoots([
    ...projectSkillsRoots,
    ...extraRoots,
    ...externalRoots,
    ...bundledRoots,
  ]);

  const byName = new Map<string, NormalizedSkill>();
  const blockedSkills: BlockedSkillEntry[] = [];

  for (const root of roots) {
    const isBundledRoot = bundledRootKeys.has(rootKey(root));
    const packageName = isBundledRoot ? BUNDLED_PACKAGE_NAME : inferPackageName(root);
    if (!isBundledRoot && packageName === BUNDLED_PACKAGE_NAME) {
      warnSkillDiagnosticOnce(
        `reserved-pkg:${rootKey(root)}`,
        { root, packageName },
        'skill catalog: 此根目录的包名推断结果与保留包名「bundled」相撞——packages.bundled 开关会连带控制这个根，建议改名避让',
      );
    }
    const packageConfig = skillsConfig.packages[packageName];
    if (packageConfig?.enabled === false) continue;

    const disabledSkills = new Set(packageConfig?.disabledSkills ?? []);
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (disabledSkills.has(entry.name)) continue;

      const entryDir = path.join(root, entry.name);
      const source: NormalizedSkill['source'] = isBundledRoot
        ? 'bundled'
        : isWithinProjectRoot(root, projectPath)
          ? 'project'
          : 'external';
      const outcome = await loadSkillFromDir(entryDir, source);
      if (outcome.kind === 'blocked') {
        blockedSkills.push({
          name: outcome.skillName ?? entry.name,
          location: entryDir,
          source,
          reason: outcome.reason ?? 'blocked by Hermes static security guard',
          findings: outcome.findings ?? [],
        });
        continue;
      }
      if (outcome.kind !== 'loaded') continue;

      const skill = outcome.skill;
      if (disabledSkills.has(skill.name)) continue;
      if (skill.visibility === 'hidden') continue;
      const existing = byName.get(skill.name);
      if (existing) {
        if (skill.source === 'bundled') {
          warnSkillDiagnosticOnce(
            `shadow:${skill.name}`,
            {
              skill: skill.name,
              kept: existing.location,
              keptSource: existing.source,
              dropped: skill.location,
            },
            'skill catalog: bundled skill shadowed by same-name skill — dropping the bundled copy',
          );
        }
        continue;
      }

      byName.set(skill.name, skill);
    }
  }

  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));

  // 装配期方法论一致性校验（D-3）：只 warn 不阻断——skill 是用户可编辑物，瑕疵要被看见但不该把
  // 「写错一个字段」升级成「skill 消失」。once-per-process 去重（CR-7）：catalog 每 turn 重建，
  // 同一 skill 的同一问题只发一次，防每 turn 重发刷屏。
  for (const skill of skills) {
    for (const issue of checkMethodologyConsistency(skill)) {
      warnSkillDiagnosticOnce(
        `consistency:${skill.name}`,
        { skill: issue.skill, reason: issue.reason },
        'skill catalog: methodology skill failed consistency check',
      );
    }
  }

  return {
    skills,
    byName: new Map(skills.map((skill) => [skill.name, skill])),
    ...(blockedSkills.length > 0 ? { blockedSkills } : {}),
  };
}

/** 过滤出方法论 skill（kind: methodology）——leader 能力段注入（9.1）/动态选方法论（9.5）共用入口。 */
export function listMethodologies(catalog: SkillCatalog): NormalizedSkill[] {
  return catalog.skills.filter((skill) => skill.kind === 'methodology');
}

/** 根路径归一键（win32 大小写不敏感）——来源判定 / 去重 / warn 键共用。 */
function rootKey(root: string): string {
  return foldPathForDenyOrKey(path.resolve(root));
}

/** CR-13：project 判定必须整段边界（root === project 或 root 以 project + 分隔符开头）——
 * 裸 startsWith(projectPath) 会把兄弟目录前缀（/proj vs /proj-extra）误标成 project。 */
function isWithinProjectRoot(root: string, projectPath: string): boolean {
  const key = rootKey(root);
  const project = rootKey(projectPath);
  const prefix = project.endsWith('/') ? project : `${project}/`;
  return key === project || key.startsWith(prefix);
}

function uniqueRoots(roots: string[]): string[] {
  const kept = new Map<string, string>();
  const result: string[] = [];
  for (const root of roots) {
    const normalized = path.resolve(root);
    const key = rootKey(normalized);
    const existing = kept.get(key);
    if (existing) {
      warnSkillDiagnosticOnce(
        `dup-root:${key}`,
        { kept: existing, dropped: normalized },
        'skill catalog: duplicate skill root — later copy dropped',
      );
      continue;
    }
    kept.set(key, normalized);
    result.push(normalized);
  }
  return result;
}

function inferPackageName(root: string): string {
  const normalized = path.resolve(root);
  if (path.basename(normalized).toLowerCase() === 'skills') {
    return path.basename(path.dirname(normalized));
  }
  return path.basename(normalized);
}
