import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { handleScreenwritingBlueprintCommit } from '../main/ipc/toolHandlers/screenwritingBlueprintHandlers';

const tempDirs: string[] = [];

function createBlueprintTempProject(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-bp-commit-'));
  tempDirs.push(dir);
  mkdirSync(dir, { recursive: true });
  const doc = createEmptyProjectDocument('Blueprint Test', 'novel');
  doc.asset_cards = [
    {
      id: 'char-hero',
      type: 'character',
      name: '主角',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
    } as never,
    {
      id: 'char-rival',
      type: 'character',
      name: '宿敌',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
    } as never,
  ];
  saveProject(dir, doc);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('screenwritingBlueprintHandlers lenient growth_curve handling', () => {
  it('does not crash commit when growth_curve contains a malformed legacy entry and preserves valid curves', async () => {
    const dir = createBlueprintTempProject();
    const outlineShardPath = path.join(dir, 'canon', 'outline.yaml');
    const outlineObj = YAML.parse(readFileSync(outlineShardPath, 'utf8')) as Record<
      string,
      unknown
    >;
    outlineObj.growth_curve = [
      {
        character_id: 'char-hero',
        start_state: '谨慎克制的孤狼',
        desire: '寻找真相',
        turning_points: [],
        regressions: [],
        linked_episode_ids: [],
      },
      {
        // Malformed legacy entry missing required `start_state`
        character_id: 'char-corrupt',
        desire: '残缺历史条目',
      },
    ];
    writeFileSync(outlineShardPath, YAML.stringify(outlineObj), 'utf8');

    const res = await handleScreenwritingBlueprintCommit(
      dir,
      {
        characterBones: [
          {
            characterId: 'char-rival',
            fourBeatJourney: {
              origin: '执念复仇的世家弃子',
              transition: '发现家族灭门另有幕后黑手',
              turn: '被迫与主角联手破局',
              destination: '放下私仇守护城池',
            },
          },
        ],
      },
      { allowAdultOverride: true },
    );

    expect(res.ok).toBe(true);
    expect(res.projectSaved).toBe(true);
    expect(res.saveCallCount).toBe(1);
    expect(res.updatedFields).toContain('growth_curve');
    expect(res.warnings.some((w) => w.includes('growth_curve'))).toBe(true);

    const saved = loadProject(dir);
    expect(saved).not.toBeNull();
    const curves = Array.isArray(saved?.growth_curve) ? saved.growth_curve : [];
    expect(curves).toHaveLength(2);
    expect(curves.find((c) => c.character_id === 'char-hero')?.start_state).toBe('谨慎克制的孤狼');
    expect(curves.find((c) => c.character_id === 'char-rival')?.fourBeatJourney?.origin).toBe(
      '执念复仇的世家弃子',
    );
    expect(curves.some((c) => c.character_id === 'char-corrupt')).toBe(false);
  });

  it('tolerates malformed entries inside legacy Record-shaped growth_curve', async () => {
    const dir = createBlueprintTempProject();
    const outlineShardPath = path.join(dir, 'canon', 'outline.yaml');
    const outlineObj = YAML.parse(readFileSync(outlineShardPath, 'utf8')) as Record<
      string,
      unknown
    >;
    outlineObj.growth_curve = {
      'char-hero': { start_state: '旧格式主角起点' },
      'char-broken': { not_a_valid_curve: true },
    };
    writeFileSync(outlineShardPath, YAML.stringify(outlineObj), 'utf8');

    const res = await handleScreenwritingBlueprintCommit(
      dir,
      {
        characterBones: [
          {
            characterId: 'char-hero',
            fourBeatJourney: {
              origin: '从怀疑一切开始',
              destination: '学会信任同伴',
            },
          },
        ],
      },
      { allowAdultOverride: true },
    );

    expect(res.ok).toBe(true);
    expect(res.warnings.some((w) => w.includes('growth_curve'))).toBe(true);
    const saved = loadProject(dir);
    const curves = Array.isArray(saved?.growth_curve) ? saved.growth_curve : [];
    expect(curves).toHaveLength(1);
    expect(curves[0]?.character_id).toBe('char-hero');
    expect(curves[0]?.start_state).toBe('旧格式主角起点');
    expect(curves[0]?.fourBeatJourney?.destination).toBe('学会信任同伴');
  });

  it('preserves valid growth_curve entries when committing only dramaticBone or conception without fourBeatJourney', async () => {
    const dir = createBlueprintTempProject();
    const outlineShardPath = path.join(dir, 'canon', 'outline.yaml');
    const outlineObj = YAML.parse(readFileSync(outlineShardPath, 'utf8')) as Record<
      string,
      unknown
    >;
    outlineObj.growth_curve = [
      {
        character_id: 'char-hero',
        start_state: '被保留的合法成长起点',
        desire: '守住底线',
        turning_points: [],
        regressions: [],
        linked_episode_ids: [],
      },
      {
        character_id: 'char-bad-legacy',
        desire: '缺少 start_state 的畸形项',
      },
    ];
    writeFileSync(outlineShardPath, YAML.stringify(outlineObj), 'utf8');

    const res = await handleScreenwritingBlueprintCommit(
      dir,
      {
        characterBones: [
          {
            characterId: 'char-hero',
            dramaticBone: {
              surfaceDesire: '查明旧案',
            },
          },
        ],
      },
      { allowAdultOverride: true },
    );

    expect(res.ok).toBe(true);
    expect(res.saveCallCount).toBe(1);
    expect(res.warnings.some((w) => w.includes('growth_curve'))).toBe(true);

    const saved = loadProject(dir);
    const curves = Array.isArray(saved?.growth_curve) ? saved.growth_curve : [];
    expect(curves).toHaveLength(1);
    expect(curves[0]?.character_id).toBe('char-hero');
    expect(curves[0]?.start_state).toBe('被保留的合法成长起点');
  });
});
