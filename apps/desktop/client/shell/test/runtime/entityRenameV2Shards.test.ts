import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EntityRenameError,
  executeEntityRename,
  previewEntityRename,
  undoEntityRename,
} from '@closure/desktop-agent';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('entityRenameEngine Option A+ v2 canon shards', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createShardedProject(options?: {
    omitDeclaredShards?: Array<'outline' | 'scenes' | 'cards' | 'promises'>;
    omitDiskShards?: Array<'outline' | 'scenes' | 'cards' | 'promises'>;
    overrideShardContent?: Partial<Record<'outline' | 'scenes' | 'cards' | 'promises', string>>;
  }): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-rename-v2-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'canon'), { recursive: true });
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });

    const shardContents: Record<'outline' | 'scenes' | 'cards' | 'promises', string> = {
      cards: [
        '# cards shard comment',
        'asset_cards:',
        '  - id: char-hero',
        '    type: character',
        '    name: 林渊',
        '    summary: 林渊在寒江边执剑而立。',
        '  - id: char-adult',
        '    type: character',
        '    name: 绯夜',
        '    rating_scope: adult_only',
        '    summary: 绯夜与林渊的成人支线。',
        'relationship_graph:',
        '  nodes:',
        '    - id: node-hero',
        '      assetCardId: char-hero',
        '      label: 林渊',
        '  edges:',
        '    - id: edge-1',
        '      source: node-hero',
        '      target: node-other',
        '      label: 林渊护卫',
        '',
      ].join('\n'),
      outline: [
        '# outline shard comment',
        'novel:',
        '  chapters:',
        '    - id: ch01',
        '      title: 初遇',
        '    - id: ch02_adult',
        '      title: 隐秘番外',
        '      rating_scope: adult_only',
        'outline_v2:',
        '  premise: 林渊踏入寒江。',
        'episode_outlines:',
        '  - id: ep-1',
        '    title: 林渊启程',
        '    summary: 林渊离开北境。',
        '  - id: ep-2-adult',
        '    title: 林渊密会',
        '    summary: 成人支线中林渊独行。',
        '    rating_scope: adult_only',
        '',
      ].join('\n'),
      scenes: [
        'scene_graph:',
        '  nodes:',
        '    - id: sc-1',
        '      title: 林渊入城',
        '      summary: 林渊穿过城门。',
        '',
      ].join('\n'),
      promises: [
        'promise_registry:',
        '  promises:',
        '    - id: pr-1',
        '      title: 林渊誓言',
        '      description: 林渊许下归期。',
        '',
      ].join('\n'),
      ...options?.overrideShardContent,
    };

    const omitDeclared = new Set(options?.omitDeclaredShards ?? []);
    const omitDisk = new Set(options?.omitDiskShards ?? []);
    const canonShards: Record<string, string> = {};
    for (const name of ['outline', 'scenes', 'cards', 'promises'] as const) {
      const content = shardContents[name];
      if (!omitDisk.has(name)) {
        writeFileSync(path.join(dir, 'canon', `${name}.yaml`), content, 'utf8');
      }
      if (!omitDeclared.has(name)) {
        canonShards[name] = sha256(content);
      }
    }

    const rootYaml = yaml.stringify({
      meta: {
        id: 'proj-v2',
        name: 'v2 分片测试',
        type: 'novel',
        version: 1,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
      canon_layout_version: 2,
      canon_shards: canonShards,
      storyboard: {},
    });
    writeFileSync(path.join(dir, 'project.yaml'), rootYaml, 'utf8');
    writeFileSync(
      path.join(dir, 'chapters', 'ch01.md'),
      '---\nid: ch01\n---\n林渊站在渡口望向雪夜。\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', 'ch02_adult.md'),
      '林渊与绯夜在成人番外密室中对话。\n',
      'utf8',
    );
    return dir;
  }

  it('previews, executes, syncs canon_shards SHA-256 without polluting shards, preserves dual-track isolation, and supports CAS/LIFO undo', async () => {
    const dir = createShardedProject();
    const initialRoot = readFileSync(path.join(dir, 'project.yaml'), 'utf8');
    const initialCards = readFileSync(path.join(dir, 'canon', 'cards.yaml'), 'utf8');
    const initialOutline = readFileSync(path.join(dir, 'canon', 'outline.yaml'), 'utf8');
    const initialCh01 = readFileSync(path.join(dir, 'chapters', 'ch01.md'), 'utf8');
    const initialCh02 = readFileSync(path.join(dir, 'chapters', 'ch02_adult.md'), 'utf8');

    // Dual-track isolation: targeting adult card in canon/cards.yaml fails oracle-free under allowAdult=false
    await expect(
      previewEntityRename({
        projectPath: dir,
        target: { entityId: 'char-adult' },
        requestedName: '绯月',
        allowAdult: false,
      }),
    ).rejects.toMatchObject({ code: 'entity-not-found' });

    const preview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-hero' },
      requestedName: '沈渊',
      allowAdult: false,
    });
    expect(preview.blockers).toEqual([]);
    expect(preview.chapterReplacementCount).toBe(1);
    expect(preview.chapterMatches.map((m) => m.chapterId)).toEqual(['ch01']);

    const executed = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-hero' },
      newName: '沈渊',
      expectedBaselineHash: preview.baselineHash,
      permissionMode: 'execution',
      allowAdult: false,
    });
    expect(executed.ok).toBe(true);
    expect(readFileSync(path.join(dir, 'chapters', 'ch02_adult.md'), 'utf8')).toBe(initialCh02);
    expect(readFileSync(path.join(dir, 'chapters', 'ch01.md'), 'utf8')).toContain('沈渊站在渡口');

    const rootAfter = yaml.parse(readFileSync(path.join(dir, 'project.yaml'), 'utf8')) as {
      canon_shards: Record<string, string>;
    };
    for (const shardName of ['cards', 'outline', 'scenes', 'promises'] as const) {
      const shardText = readFileSync(path.join(dir, 'canon', `${shardName}.yaml`), 'utf8');
      const shardParsed = yaml.parse(shardText) as Record<string, unknown>;
      expect(shardParsed.meta).toBeUndefined();
      expect(shardParsed.field_metadata).toBeUndefined();
      expect(rootAfter.canon_shards[shardName]).toBe(sha256(shardText));
    }

    const outlineAfter = yaml.parse(
      readFileSync(path.join(dir, 'canon', 'outline.yaml'), 'utf8'),
    ) as { episode_outlines: Array<{ title: string }> };
    expect(outlineAfter.episode_outlines.map((e) => e.title)).toEqual(['沈渊启程', '林渊密会']);

    const cardsPath = path.join(dir, 'canon', 'cards.yaml');
    const committedCards = readFileSync(cardsPath, 'utf8');
    writeFileSync(cardsPath, `${committedCards}# concurrent edit\n`, 'utf8');
    const casConflict = await undoEntityRename({
      patch: executed.undoPatch,
      permissionMode: 'execution',
      allowAdult: false,
    });
    expect(casConflict.ok).toBe(false);
    expect(casConflict.skippedFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ filePath: 'canon/cards.yaml', reason: 'modified-after-rename' }),
      ]),
    );

    writeFileSync(cardsPath, committedCards, 'utf8');
    const undone = await undoEntityRename({
      patch: executed.undoPatch,
      permissionMode: 'execution',
      allowAdult: false,
    });
    expect(undone.ok).toBe(true);
    expect(readFileSync(path.join(dir, 'project.yaml'), 'utf8')).toBe(initialRoot);
    expect(readFileSync(path.join(dir, 'canon', 'cards.yaml'), 'utf8')).toBe(initialCards);
    expect(readFileSync(path.join(dir, 'canon', 'outline.yaml'), 'utf8')).toBe(initialOutline);
    expect(readFileSync(path.join(dir, 'chapters', 'ch01.md'), 'utf8')).toBe(initialCh01);
  });

  it('fails closed on missing declared shards, malformed shard YAML, and non-object shards while skipping undeclared missing shards', async () => {
    const isInvalidYamlErr = (err: unknown) =>
      err instanceof EntityRenameError && err.code === 'invalid-project-yaml';
    const previewOpts = (projectPath: string) => ({
      projectPath,
      target: { entityId: 'char-hero' },
      requestedName: '沈渊',
      allowAdult: false,
    });

    await expect(
      previewEntityRename(previewOpts(createShardedProject({ omitDiskShards: ['outline'] }))),
    ).rejects.toSatisfy(isInvalidYamlErr);
    await expect(
      previewEntityRename(
        previewOpts(
          createShardedProject({
            overrideShardContent: { outline: 'novel:\n  chapters: [\n    - broken: : :\n' },
          }),
        ),
      ),
    ).rejects.toSatisfy(isInvalidYamlErr);
    await expect(
      previewEntityRename(
        previewOpts(
          createShardedProject({ overrideShardContent: { promises: '- stray-list-item\n' } }),
        ),
      ),
    ).rejects.toSatisfy(isInvalidYamlErr);

    const preview = await previewEntityRename(
      previewOpts(
        createShardedProject({ omitDeclaredShards: ['promises'], omitDiskShards: ['promises'] }),
      ),
    );
    expect(preview.blockers).toEqual([]);
  });

  it('fails closed in undoEntityRename under allowAdult=false when project.yaml or declared canon/cards.yaml is missing or malformed', async () => {
    const dir = createShardedProject();
    const preview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-hero' },
      requestedName: '沈渊',
      allowAdult: false,
    });
    const executed = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-hero' },
      newName: '沈渊',
      expectedBaselineHash: preview.baselineHash,
      permissionMode: 'execution',
      allowAdult: false,
    });
    const cardsPath = path.join(dir, 'canon', 'cards.yaml');
    const rootPath = path.join(dir, 'project.yaml');
    const committedCards = readFileSync(cardsPath, 'utf8');
    const committedRoot = readFileSync(rootPath, 'utf8');
    const runUndo = () =>
      undoEntityRename({
        patch: executed.undoPatch,
        permissionMode: 'execution',
        allowAdult: false,
      });

    writeFileSync(cardsPath, 'asset_cards: [\n  - bad: : :\n', 'utf8');
    await expect(runUndo()).rejects.toMatchObject({ code: 'rating-track-blocked' });
    unlinkSync(cardsPath);
    await expect(runUndo()).rejects.toMatchObject({ code: 'rating-track-blocked' });
    writeFileSync(cardsPath, committedCards, 'utf8');
    writeFileSync(rootPath, 'meta: [\n  - broken: :\n', 'utf8');
    await expect(runUndo()).rejects.toMatchObject({ code: 'rating-track-blocked' });
    unlinkSync(rootPath);
    await expect(runUndo()).rejects.toMatchObject({ code: 'rating-track-blocked' });
    writeFileSync(rootPath, committedRoot, 'utf8');
    expect((await runUndo()).ok).toBe(true);
  });
});
