import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveClosureConfigDir } from '../src/runtime/closureUserDirs';

// 把 os.homedir() 指到临时目录，避免读到开发机真实的 ~/.orison/
const homeRef = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => homeRef.dir || actual.homedir();
  return {
    ...actual,
    homedir,
    default: { ...actual, homedir },
  };
});

describe('runtime config loader', () => {
  let projectPath = '';
  let userConfigDir = '';

  beforeEach(() => {
    homeRef.dir = mkdtempSync(path.join(os.tmpdir(), 'orison-runtime-config-home-'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(homeRef.dir, '.config'));
    userConfigDir = resolveClosureConfigDir({ homedir: homeRef.dir });
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-runtime-config-'));
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmBestEffort(projectPath);
    rmBestEffort(homeRef.dir);
    homeRef.dir = '';
    userConfigDir = '';
    vi.resetModules();
  });

  it('collects global packages from ~/.orison/skills, preferring the skills/ subdir', async () => {
    const pkgWithSubdir = path.join(userConfigDir, 'skills', 'pkg-a');
    mkdirSync(path.join(pkgWithSubdir, 'skills'), { recursive: true });
    const pkgFlat = path.join(userConfigDir, 'skills', 'pkg-b');
    mkdirSync(pkgFlat, { recursive: true });

    const { loadRuntimeConfig } = await import('../src/runtime/config');
    const config = await loadRuntimeConfig(projectPath);

    expect(config.externalSkillRoots).toContain(path.join(pkgWithSubdir, 'skills'));
    expect(config.externalSkillRoots).toContain(pkgFlat);
  });

  it('collects verified project-local skill packages from .closure/ and skips reserved/runtime/empty dirs', async () => {
    const localPkg = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'team-skills');
    const localSkillDir = path.join(localPkg, 'my-custom-skill');
    mkdirSync(localSkillDir, { recursive: true });
    writeFileSync(
      path.join(localSkillDir, 'SKILL.md'),
      '---\nname: my-custom-skill\ndescription: Real custom project skill\n---\nBody\n',
      'utf-8',
    );
    const explicitSkillsDir = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'skills',
      'proj-skill',
    );
    mkdirSync(explicitSkillsDir, { recursive: true });
    writeFileSync(
      path.join(explicitSkillsDir, 'skill.json'),
      JSON.stringify({ name: 'proj-skill', description: 'Manifest skill' }),
      'utf-8',
    );
    // Internal runtime directories & arbitrary empty/non-skill dirs MUST NOT be misclassified as skill packages
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions'), { recursive: true });
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'artifacts'), { recursive: true });
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'config'), { recursive: true });
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'inquiry', 'run-123'), {
      recursive: true,
    });
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'blobs'), {
      recursive: true,
    });
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'chapter-archive'), {
      recursive: true,
    });
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'trash'), { recursive: true });
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'empty-dir'), { recursive: true });
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'misc-data', 'sub'), {
      recursive: true,
    });
    writeFileSync(
      path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'misc-data', 'sub', 'notes.json'),
      '{}',
      'utf-8',
    );

    const { loadRuntimeConfig, listSkillPackages } = await import('../src/runtime/config');
    const config = await loadRuntimeConfig(projectPath);

    expect(config.externalSkillRoots).toContain(localPkg);
    expect(config.externalSkillRoots).toContain(
      path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'skills'),
    );
    expect(config.externalSkillRoots).toHaveLength(2);
    expect(config.externalSkillRoots.map((r) => path.basename(r))).not.toContain('inquiry');
    expect(config.externalSkillRoots.map((r) => path.basename(r))).not.toContain('runtime');

    const packages = await listSkillPackages(projectPath);
    const names = packages.map((p) => p.name);
    expect(names).toContain('team-skills');
    expect(names).toContain('skills');
    expect(names).not.toContain('inquiry');
    expect(names).not.toContain('runtime');
    expect(names).not.toContain('chapter-archive');
    expect(names).not.toContain('trash');
    expect(names).not.toContain('empty-dir');
    expect(names).not.toContain('misc-data');
    expect(packages.every((p) => p.skills.length > 0)).toBe(true);
  });

  it('skips packages disabled in ~/.orison/skills.json', async () => {
    const disabledPkg = path.join(userConfigDir, 'skills', 'disabled-pkg');
    mkdirSync(disabledPkg, { recursive: true });
    const enabledPkg = path.join(userConfigDir, 'skills', 'enabled-pkg');
    mkdirSync(enabledPkg, { recursive: true });
    writeFileSync(
      path.join(userConfigDir, 'skills.json'),
      JSON.stringify(
        {
          packages: { 'disabled-pkg': { enabled: false } },
        },
        null,
        2,
      ),
      'utf-8',
    );

    const { loadRuntimeConfig } = await import('../src/runtime/config');
    const config = await loadRuntimeConfig(projectPath);

    expect(config.externalSkillRoots).not.toContain(disabledPkg);
    expect(config.externalSkillRoots).toContain(enabledPkg);
  });
});
