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

describe('skill catalog visibility', () => {
  let projectPath = '';
  let homePath = '';
  let userConfigDir = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-skill-catalog-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-skill-home-'));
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
    vi.resetModules();
  });

  it('hides disabled individual skills from listing and execution catalog', async () => {
    const pkg = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'story-tools');
    const root = path.join(pkg, 'skills');
    const enabledSkill = path.join(root, 'enabled-skill');
    const disabledSkill = path.join(root, 'disabled-skill');
    mkdirSync(enabledSkill, { recursive: true });
    mkdirSync(disabledSkill, { recursive: true });

    writeFileSync(
      path.join(enabledSkill, 'SKILL.md'),
      [
        '---',
        'name: enabled-skill',
        'description: Enabled skill visible to the agent',
        '---',
        'Enabled body.',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      path.join(disabledSkill, 'SKILL.md'),
      [
        '---',
        'name: disabled-skill',
        'description: Disabled skill hidden from the agent',
        '---',
        'Disabled body.',
      ].join('\n'),
      'utf-8',
    );

    mkdirSync(userConfigDir, { recursive: true });
    writeFileSync(
      path.join(userConfigDir, 'skills.json'),
      JSON.stringify(
        {
          packages: {
            'story-tools': {
              enabled: true,
              disabledSkills: ['disabled-skill'],
            },
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    const { buildSkillCatalog } = await import('../src/skill/catalog');
    const catalog = await buildSkillCatalog(projectPath);
    const names = catalog.skills.map((skill) => skill.name);

    expect(names).toContain('enabled-skill');
    expect(names).not.toContain('disabled-skill');
    expect(catalog.byName.has('enabled-skill')).toBe(true);
    expect(catalog.byName.has('disabled-skill')).toBe(false);
  });
});
