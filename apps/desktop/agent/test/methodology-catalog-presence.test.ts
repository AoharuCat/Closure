import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveClosureConfigDir } from '../src/runtime/closureUserDirs';
import { checkMethodologyConsistency } from '../src/skill/methodology';
import { BUNDLED_SKILLS_ROOT } from './methodology-seed-test-utils';

// homedir 隔离（mirror six-step-seed）：防真 home 的 skills.json（如 bundled 包级禁用）漏进断言。
const homeRef = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => homeRef.dir || actual.homedir();
  return {
    ...actual,
    homedir,
    default: { ...actual.default, homedir },
  };
});

// ─────────────────────────────────────────────────────────────────────────────
// CR-09-22-e9-2bcd-3：三新方法论 skill 的 catalog 发现级集成测试。
// 此前只有 seed 文件直读面（loadSkillFromDir / parseSkillFile），没有「真 bundled 根注入 →
// buildSkillCatalog → listMethodologies 含三 skill」的发现面——catalog 扫描 / 包开关 /
// source 标记断链时 seed 测试仍绿（假信心门）。mirror six-step-seed.integration.test.ts
// B 段形态（setBundledSkillsRoots 注入真根 + homedir 隔离防真 skills.json 漏入）。
// ─────────────────────────────────────────────────────────────────────────────

const NEW_METHODOLOGIES = [
  'four-causes-method',
  'information-gap-method',
  'desire-emotion-method',
] as const;

describe('三新方法论 skill catalog 发现级集成（CR-09-22-e9-2bcd-3）', () => {
  let projectPath = '';
  let homePath = '';
  let userConfigDir = '';

  beforeEach(() => {
    // 守卫：真 bundled 根缺失 = 打包布线断裂，响亮失败而非空跑假绿（mirror six-step-seed A1）。
    if (!existsSync(BUNDLED_SKILLS_ROOT)) {
      throw new Error(
        `bundled skills root not found at "${BUNDLED_SKILLS_ROOT}" — bundled skills wiring is broken`,
      );
    }
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-catalog-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-catalog-home-'));
    homeRef.dir = homePath;
    vi.stubEnv('XDG_CONFIG_HOME', path.join(homePath, '.config'));
    userConfigDir = resolveClosureConfigDir({ homedir: homePath });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    homeRef.dir = '';
    userConfigDir = '';
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function importWiredCatalog() {
    const catalog = await import('../src/skill/catalog');
    catalog.setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);
    return catalog;
  }

  for (const name of NEW_METHODOLOGIES) {
    it(`${name}：真根注入 → catalog 命中 + source='bundled' + listMethodologies 可见 + 一致性零 issue`, async () => {
      const catalog = await importWiredCatalog();
      const built = await catalog.buildSkillCatalog(projectPath);
      const skill = built.byName.get(name);
      expect(skill, `catalog 应发现 bundled skill「${name}」`).toBeDefined();
      expect(skill?.source).toBe('bundled');
      expect(skill?.kind).toBe('methodology');
      expect(skill?.location).toBe(path.join(BUNDLED_SKILLS_ROOT, name));
      expect(catalog.listMethodologies(built).map((entry) => entry.name)).toContain(name);
      // 一致性全过（CR-09-22-e9-2bcd-7 部分覆盖判据下同样成立——三 seed allowed-tools 全覆盖路由）。
      expect(checkMethodologyConsistency(skill!)).toEqual([]);
    });
  }

  it('listMethodologies 含全部四条 bundled 方法论（R5 库成型面：六步法 + 三新）', async () => {
    const catalog = await importWiredCatalog();
    const built = await catalog.buildSkillCatalog(projectPath);
    const names = catalog.listMethodologies(built).map((entry) => entry.name);
    for (const name of ['six-step-method', ...NEW_METHODOLOGIES]) {
      expect(names, `listMethodologies 应含「${name}」`).toContain(name);
    }
  });

  it('三新 skill 可被包级禁用（bundled disabledSkills 面——AC「可禁用」机械锚）', async () => {
    mkdirSync(userConfigDir, { recursive: true });
    writeFileSync(
      path.join(userConfigDir, 'skills.json'),
      JSON.stringify({ packages: { bundled: { disabledSkills: ['information-gap-method'] } } }),
      'utf-8',
    );
    const catalog = await importWiredCatalog();
    const built = await catalog.buildSkillCatalog(projectPath);
    expect(built.byName.has('information-gap-method')).toBe(false);
    // 禁用只打点名的一件，其余三件照常可发现。
    for (const name of ['six-step-method', 'four-causes-method', 'desire-emotion-method']) {
      expect(built.byName.has(name), name).toBe(true);
    }
  });
});
