import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveClosureConfigDir } from '../src/runtime/closureUserDirs';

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
// E9.2 W2（D-2）：bundled 方法论库 = catalog 第三根。
// 优先序 project > external > bundled；同名遮蔽 warn 留痕（mirror craftKbPaths 撞名
// warn 纪律）；bundled 根显式包名 'bundled'（包级禁用语义保留）；三态 source 标记；
// listMethodologies 过滤；装配期 produces 一致性 warn（D-3）；listSkills 映射钉。
// ─────────────────────────────────────────────────────────────────────────────

function writeSkill(
  skillDir: string,
  frontmatter: Record<string, string>,
  body = '提问序列正文。',
): void {
  mkdirSync(skillDir, { recursive: true });
  const lines = ['---', `name: ${path.basename(skillDir)}`];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (key !== 'name') lines.push(`${key}: ${value}`);
  }
  lines.push('---', '', body);
  writeFileSync(path.join(skillDir, 'SKILL.md'), lines.join('\n'), 'utf-8');
}

describe('skill catalog bundled third root', () => {
  let projectPath = '';
  let homePath = '';
  let userConfigDir = '';
  let bundledRootA = '';
  let bundledRootB = '';
  let sharedRoot = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-catalog-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-catalog-home-'));
    homeRef.dir = homePath;
    vi.stubEnv('XDG_CONFIG_HOME', path.join(homePath, '.config'));
    userConfigDir = resolveClosureConfigDir({ homedir: homePath });
    bundledRootA = mkdtempSync(path.join(os.tmpdir(), 'orison-catalog-bundled-a-'));
    bundledRootB = mkdtempSync(path.join(os.tmpdir(), 'orison-catalog-bundled-b-'));
    sharedRoot = mkdtempSync(path.join(os.tmpdir(), 'orison-catalog-shared-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    homeRef.dir = '';
    userConfigDir = '';
    rmBestEffort(bundledRootA);
    rmBestEffort(bundledRootB);
    rmBestEffort(sharedRoot);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function importCatalogModule() {
    const catalog = await import('../src/skill/catalog');
    catalog.setBundledSkillsRoots([bundledRootA, bundledRootB]);
    return catalog;
  }

  it('discovers bundled skills in a fresh project and tags source "bundled"', async () => {
    writeSkill(path.join(bundledRootA, 'six-step-method'), {
      kind: 'methodology',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update]',
    });

    const { buildSkillCatalog } = await importCatalogModule();
    const catalog = await buildSkillCatalog(projectPath);
    const skill = catalog.byName.get('six-step-method');
    expect(skill?.source).toBe('bundled');
    expect(skill?.kind).toBe('methodology');
    expect(skill?.produces).toBe('scene-design');
  });

  it('project skill shadows the bundled same-name skill, with a warn trail', async () => {
    writeSkill(path.join(bundledRootA, 'my-method'), {
      kind: 'methodology',
      produces: 'scene-design',
    });
    writeSkill(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'skills', 'my-method'), {
      kind: 'methodology',
      produces: 'scene-design',
    });

    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { buildSkillCatalog } = await importCatalogModule();

    const catalog = await buildSkillCatalog(projectPath);
    expect(catalog.byName.get('my-method')?.source).toBe('project');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ skill: 'my-method', keptSource: 'project' }),
      'skill catalog: bundled skill shadowed by same-name skill — dropping the bundled copy',
    );
  });

  it('external skill shadows the bundled same-name skill, with a warn trail', async () => {
    writeSkill(path.join(bundledRootA, 'shared-method'), {
      kind: 'methodology',
      produces: 'scene-design',
    });
    writeSkill(path.join(userConfigDir, 'skills', 'ext-pack', 'skills', 'shared-method'), {
      kind: 'methodology',
      produces: 'scene-design',
    });

    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { buildSkillCatalog } = await importCatalogModule();

    const catalog = await buildSkillCatalog(projectPath);
    expect(catalog.byName.get('shared-method')?.source).toBe('external');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ skill: 'shared-method', keptSource: 'external' }),
      'skill catalog: bundled skill shadowed by same-name skill — dropping the bundled copy',
    );
  });

  it('bundled root participates in package-level disable under the fixed "bundled" name', async () => {
    writeSkill(path.join(bundledRootA, 'official-method'), {
      kind: 'methodology',
      produces: 'scene-design',
    });
    writeSkill(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'skills', 'my-own'), {});
    mkdirSync(userConfigDir, { recursive: true });
    writeFileSync(
      path.join(userConfigDir, 'skills.json'),
      JSON.stringify({ packages: { bundled: { enabled: false } } }),
      'utf-8',
    );

    const { buildSkillCatalog } = await importCatalogModule();
    const catalog = await buildSkillCatalog(projectPath);
    const names = catalog.skills.map((skill) => skill.name);
    expect(names).toContain('my-own');
    expect(names).not.toContain('official-method');
  });

  it('duplicate skill across two bundled roots warns (packaging bug trail) and keeps the first', async () => {
    writeSkill(path.join(bundledRootA, 'dup-method'), {
      kind: 'methodology',
      produces: 'scene-design',
    });
    writeSkill(path.join(bundledRootB, 'dup-method'), {
      kind: 'methodology',
      produces: 'scene-design',
    });

    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { buildSkillCatalog } = await importCatalogModule();

    const catalog = await buildSkillCatalog(projectPath);
    const skill = catalog.byName.get('dup-method');
    expect(skill?.source).toBe('bundled');
    expect(skill?.location).toBe(path.join(bundledRootA, 'dup-method'));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ skill: 'dup-method', keptSource: 'bundled' }),
      'skill catalog: bundled skill shadowed by same-name skill — dropping the bundled copy',
    );
  });

  it('assembly-time methodology consistency check warns without blocking the load', async () => {
    // produces 在词表内但 allowedTools 与路由写工具无交集 → warn 留痕、skill 仍可发现。
    writeSkill(path.join(bundledRootA, 'broken-method'), {
      kind: 'methodology',
      produces: 'scene-design',
      'allowed-tools': '[asset_cards_update]',
    });

    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { buildSkillCatalog, listMethodologies } = await importCatalogModule();

    const catalog = await buildSkillCatalog(projectPath);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ skill: 'broken-method' }),
      'skill catalog: methodology skill failed consistency check',
    );
    // 不阻断：skill 照常进目录与方法论清单。
    expect(listMethodologies(catalog).map((skill) => skill.name)).toContain('broken-method');
  });

  it('listMethodologies filters to kind: methodology only', async () => {
    writeSkill(path.join(bundledRootA, 'real-method'), {
      kind: 'methodology',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update]',
    });
    writeSkill(path.join(bundledRootA, 'plain-skill'), {});

    const { buildSkillCatalog, listMethodologies } = await importCatalogModule();
    const catalog = await buildSkillCatalog(projectPath);
    expect(listMethodologies(catalog).map((skill) => skill.name)).toEqual(['real-method']);
  });

  it('runtime listSkills carries the three fields plus the bundled source', async () => {
    writeSkill(path.join(bundledRootA, 'listed-method'), {
      kind: 'methodology',
      appliesTo: '场景设计',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update]',
    });

    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    await importCatalogModule();
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: '', finishReason: 'stop' as const })),
    });
    const skills = await runtime.listSkills(projectPath);
    const listed = skills.find((skill) => skill.name === 'listed-method');
    expect(listed).toMatchObject({
      source: 'bundled',
      kind: 'methodology',
      appliesTo: '场景设计',
      produces: 'scene-design',
    });
  });

  it('sibling directory sharing the project path prefix is external, not project（CR-13 前缀边界）', async () => {
    // 兄弟目录 <project>-sibling 对裸 startsWith(projectPath) 是真前缀——边界判定必须整段。
    const siblingSkills = path.join(projectPath + '-sibling', WORKSPACE_DIRECTORY_NAME, 'skills');
    writeSkill(path.join(siblingSkills, 'sib-method'), {
      kind: 'methodology',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update]',
    });

    const { buildSkillCatalog } = await importCatalogModule();
    const catalog = await buildSkillCatalog(projectPath, [siblingSkills]);
    expect(catalog.byName.get('sib-method')?.source).toBe('external');
  });

  it('a root present both as external extra root and bundled root warns with kept/dropped trail（CR-13）', async () => {
    writeSkill(path.join(sharedRoot, 'shared-method'), {
      kind: 'methodology',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update]',
    });

    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const catalogModule = await import('../src/skill/catalog');
    catalogModule.setBundledSkillsRoots([sharedRoot]);

    const catalog = await catalogModule.buildSkillCatalog(projectPath, [sharedRoot]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kept: path.resolve(sharedRoot),
        dropped: path.resolve(sharedRoot),
      }),
      'skill catalog: duplicate skill root — later copy dropped',
    );
    // skill 不因根去重丢失：幸存根在 bundledRootKeys 内 → 按 bundled 装载一次。
    expect(catalog.byName.get('shared-method')?.source).toBe('bundled');
  });

  it('external root whose inferred package name collides with reserved "bundled" warns（CR-15）', async () => {
    // inferPackageName：basename 为 skills 时取父目录名——<home>/ext-packs/bundled/skills → 'bundled'。
    const collidingRoot = path.join(homePath, 'ext-packs', 'bundled', 'skills');
    writeSkill(path.join(collidingRoot, 'name-collide'), {
      kind: 'methodology',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update]',
    });

    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { buildSkillCatalog } = await importCatalogModule();

    const catalog = await buildSkillCatalog(projectPath, [collidingRoot]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ root: path.resolve(collidingRoot), packageName: 'bundled' }),
      expect.stringContaining('保留包名'),
    );
    // warn 不阻断：skill 照常装载，根路径在 project 外 → source external。
    expect(catalog.byName.get('name-collide')?.source).toBe('external');
  });
});
