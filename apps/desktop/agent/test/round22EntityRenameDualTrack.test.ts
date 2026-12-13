import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as yaml from 'yaml';
import type { CardSchemaSpec } from '@closure/shared-contracts';
import {
  EntityRenameError,
  executeEntityRename,
  previewEntityRename,
  undoEntityRename,
} from '../src/runtime/entityRenameEngine';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows
    }
  }
});

function createDualTrackFixture(): { dir: string; cardSchema: CardSchemaSpec } {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-r22-rename-dt-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'settings', 'characters'), { recursive: true });
  mkdirSync(path.join(dir, 'settings', 'r18'), { recursive: true });

  const cardSchema: CardSchemaSpec = {
    schemaVersion: 1,
    appliedPresetIds: [],
    customCategories: [
      { id: 'custom_secret_r18', label: '里番设定', baseType: 'character', adultOnly: true },
    ],
    customFields: [
      {
        key: 'secretIntimateNote',
        label: '私密批注',
        control: 'text',
        appliesTo: ['character'],
        promptTier: 'scene_brief',
        lockPolicy: 'unlocked',
        secretScope: 'public',
        adultOnly: true,
      },
    ],
  };

  writeFileSync(
    path.join(dir, 'project.yaml'),
    [
      'meta:',
      '  version: 1',
      'novel:',
      '  chapters:',
      '    - id: ch01',
      '      title: 第一章',
      '      distribution_mode: public_platform',
      '      episodeRefs: [ep-pub]',
      '      sections:',
      '        - id: s1',
      '          content_file: chapters/ch01.md',
      '    - id: ch12_5',
      '      title: 第十二点五章',
      '      distribution_mode: internal_unlocked',
      '      episodeRefs: [ep-adult]',
      '      sections:',
      '        - id: s2',
      '          content_file: chapters/ch12_5.md',
      'asset_cards:',
      '  - id: char-pub',
      '    type: character',
      '    name: 林渊',
      '    summary: 林渊是北境守夜人。',
      '    details:',
      '      publicBio: 林渊生于霜城。',
      '      secretIntimateNote: SECRET_ADULT_FIELD_林渊_PRIVATE',
      '  - id: char-pub-sibling',
      '    type: character',
      '    name: 隐秘旁观者',
      '    summary: 普通公开简介不含目标名。',
      '    details:',
      '      secretIntimateNote: 林渊仅出现在成人自定义字段中',
      '      hiddenSub:',
      '        adultOnly: true',
      '        note: 林渊仅出现在成人子对象中',
      '  - id: char-adult-flag',
      '    type: character',
      '    name: 暗影魅魔',
      '    adultOnly: true',
      '    rating_scope: adult_only',
      '    summary: SECRET_ADULT_CARD_林渊_MENTION',
      '  - id: char-adult-cat',
      '    type: character',
      '    customCategory: custom_secret_r18',
      '    name: 隐藏里角',
      '    summary: SECRET_ADULT_SCHEMA_CAT_林渊',
      'episode_outlines:',
      '  - id: ep-pub',
      '    title: 林渊初入雾都',
      '    summary: 林渊查案。',
      '  - id: ep-adult',
      '    title: 林渊里线事件',
      '    summary: SECRET_ADULT_EPISODE_林渊',
      'promise_registry:',
      '  promises:',
      '    - id: p-pub',
      '      title: 林渊的约定',
      '      chapterId: ch01',
      '    - id: p-adult',
      '      title: SECRET_ADULT_PROMISE_林渊',
      '      chapterId: ch12_5',
      'scene_graph:',
      '  nodes:',
      '    - id: sc-pub',
      '      episodeId: ep-pub',
      '      title: 林渊登船',
      '    - id: sc-adult',
      '      episodeId: ep-adult',
      '      title: SECRET_ADULT_SCENE_林渊',
      'relationship_graph:',
      '  nodes:',
      '    - id: n-pub',
      '      assetCardId: char-pub',
      '      label: 林渊',
      '    - id: n-adult',
      '      assetCardId: char-adult-flag',
      '      label: 暗影魅魔',
      '  edges:',
      '    - id: e-adult',
      '      source: n-pub',
      '      target: n-adult',
      '      label: 林渊的秘密羁绊',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(dir, 'chapters', 'ch01.md'),
    [
      '---',
      'id: ch01',
      'distribution_mode: public_platform',
      '---',
      '林渊推开木门。',
      '<!-- adult_only_start -->',
      'SECRET_INLINE_ADULT_BLOCK 林渊不可泄露',
      '<!-- adult_only_end -->',
      '<adult_only>',
      'SECRET_XML_ADULT_BLOCK 林渊不可改写',
      '</adult_only>',
      '[ADULT_ONLY]',
      'SECRET_BRACKET_ADULT_BLOCK 林渊不可改写',
      '[/ADULT_ONLY]',
      '林渊转身离去。',
      '林渊 [adult_only] SECRET_LINE_MARKER_TAIL',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'chapters', 'ch12_5.md'),
    '林渊在成人间章中的秘密片段 SECRET_ADULT_CHAPTER_BODY。\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'settings', 'characters', 'public.md'),
    '---\nid: set-pub\n---\n林渊的公开设定笔记。\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'settings', 'r18', 'secret.md'),
    '---\nid: set-r18\n---\n林渊在 r18 目录的秘密设定 SECRET_R18_DIR。\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'settings', 'characters', 'restricted-fm.md'),
    '---\nid: set-fm\nrating_scope: adult_only\n---\n林渊的受限 frontmatter 设定 SECRET_FM_SETTING。\n',
    'utf8',
  );

  return { dir, cardSchema };
}

describe('Round 22 · P0-1 entityRenameEngine dual-track isolation', () => {
  it('fails closed with oracle-free entity-not-found when targeting adult cards under allowAdult=false', async () => {
    const { dir, cardSchema } = createDualTrackFixture();

    const captureErr = async (entityId: string) => {
      try {
        await previewEntityRename({
          projectPath: dir,
          target: { entityId },
          requestedName: '沈砚',
          allowAdult: false,
          cardSchema,
        });
        throw new Error('expected throw');
      } catch (err) {
        return err as EntityRenameError;
      }
    };

    const missingErr = await captureErr('char-does-not-exist');
    const adultFlagErr = await captureErr('char-adult-flag');
    const adultCatErr = await captureErr('char-adult-cat');

    expect(missingErr).toBeInstanceOf(EntityRenameError);
    expect(missingErr.code).toBe('entity-not-found');
    expect(adultFlagErr.code).toBe('entity-not-found');
    expect(adultCatErr.code).toBe('entity-not-found');
    // Message shape is identical across missing and hidden adult cards (no existence oracle)
    expect(adultFlagErr.message).toBe('entity-rename: target entity "char-adult-flag" not found');
    expect(adultCatErr.message).toBe('entity-rename: target entity "char-adult-cat" not found');
  });

  it('skips adult chapters, settings/r18/*, restricted frontmatter, inline adult fences, and adult YAML sections when allowAdult=false', async () => {
    const { dir, cardSchema } = createDualTrackFixture();

    // Even trying to rename to the name of a hidden adult card does NOT leak its existence via collision!
    const preview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-pub' },
      requestedName: '暗影魅魔',
      allowAdult: false,
      cardSchema,
    });
    expect(preview.blockers).toEqual([]);
    expect(preview.manualReview).toEqual([]);

    const realPreview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-pub' },
      requestedName: '沈砚',
      allowAdult: false,
      cardSchema,
    });
    expect(realPreview.blockers).toEqual([]);
    expect(realPreview.chapterMatches.map((m) => m.filePath)).toEqual(['chapters/ch01.md']);
    // Only 3 occurrences outside HTML/XML/bracket adult fences in ch01.md; snippets redact line markers!
    expect(realPreview.chapterReplacementCount).toBe(3);
    const serializedMatches = JSON.stringify(realPreview.chapterMatches);
    expect(serializedMatches).not.toContain('SECRET_INLINE_ADULT_BLOCK');
    expect(serializedMatches).not.toContain('SECRET_XML_ADULT_BLOCK');
    expect(serializedMatches).not.toContain('SECRET_BRACKET_ADULT_BLOCK');
    expect(serializedMatches).not.toContain('SECRET_LINE_MARKER_TAIL');
    expect(realPreview.fileChanges.map((f) => f.filePath)).toEqual([
      'chapters/ch01.md',
      'project.yaml',
      'settings/characters/public.md',
    ]);
    // Non-adult sibling card with mention ONLY in adultCustomField / adultOnly sub-record MUST NOT appear in manualReview!
    expect(realPreview.manualReview).toEqual([]);

    const execRes = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-pub' },
      newName: '沈砚',
      expectedBaselineHash: realPreview.baselineHash,
      permissionMode: 'execution',
      allowAdult: false,
      cardSchema,
    });
    expect(execRes.ok).toBe(true);

    // Public files updated, inline adult fence preserved untouched
    const ch01 = readFileSync(path.join(dir, 'chapters', 'ch01.md'), 'utf8');
    expect(ch01).toContain('沈砚推开木门。');
    expect(ch01).toContain('沈砚转身离去。');
    expect(ch01).toContain('SECRET_INLINE_ADULT_BLOCK 林渊不可泄露');
    expect(ch01).toContain('SECRET_XML_ADULT_BLOCK 林渊不可改写');
    expect(ch01).toContain('SECRET_BRACKET_ADULT_BLOCK 林渊不可改写');
    expect(readFileSync(path.join(dir, 'settings', 'characters', 'public.md'), 'utf8')).toContain(
      '沈砚的公开设定笔记',
    );

    // Adult files completely untouched
    expect(readFileSync(path.join(dir, 'chapters', 'ch12_5.md'), 'utf8')).toContain(
      '林渊在成人间章中的秘密片段',
    );
    expect(readFileSync(path.join(dir, 'settings', 'r18', 'secret.md'), 'utf8')).toContain(
      '林渊在 r18 目录的秘密设定',
    );
    expect(
      readFileSync(path.join(dir, 'settings', 'characters', 'restricted-fm.md'), 'utf8'),
    ).toContain('林渊的受限 frontmatter 设定');

    // project.yaml: non-adult sections updated; adult custom field / adult cards / adult episode / promise / scene / edge untouched!
    const parsedYaml = yaml.parse(readFileSync(path.join(dir, 'project.yaml'), 'utf8')) as Record<
      string,
      any
    >;
    const pubCard = parsedYaml.asset_cards.find((c: any) => c.id === 'char-pub');
    expect(pubCard.name).toBe('沈砚');
    expect(pubCard.summary).toBe('沈砚是北境守夜人。');
    expect(pubCard.details.publicBio).toBe('沈砚生于霜城。');
    expect(pubCard.details.secretIntimateNote).toBe('SECRET_ADULT_FIELD_林渊_PRIVATE');
    expect(parsedYaml.asset_cards.find((c: any) => c.id === 'char-adult-flag').summary).toBe(
      'SECRET_ADULT_CARD_林渊_MENTION',
    );
    expect(parsedYaml.episode_outlines.find((e: any) => e.id === 'ep-pub').title).toBe(
      '沈砚初入雾都',
    );
    expect(parsedYaml.episode_outlines.find((e: any) => e.id === 'ep-adult').summary).toBe(
      'SECRET_ADULT_EPISODE_林渊',
    );
    expect(parsedYaml.promise_registry.promises.find((p: any) => p.id === 'p-pub').title).toBe(
      '沈砚的约定',
    );
    expect(parsedYaml.promise_registry.promises.find((p: any) => p.id === 'p-adult').title).toBe(
      'SECRET_ADULT_PROMISE_林渊',
    );
    expect(parsedYaml.scene_graph.nodes.find((n: any) => n.id === 'sc-pub').title).toBe('沈砚登船');
    expect(parsedYaml.scene_graph.nodes.find((n: any) => n.id === 'sc-adult').title).toBe(
      'SECRET_ADULT_SCENE_林渊',
    );
    expect(parsedYaml.relationship_graph.nodes.find((n: any) => n.id === 'n-pub').label).toBe(
      '沈砚',
    );
    expect(parsedYaml.relationship_graph.edges.find((e: any) => e.id === 'e-adult').label).toBe(
      '林渊的秘密羁绊',
    );

    // Undo under allowAdult=false succeeds cleanly for non-adult patch
    const undoRes = await undoEntityRename({
      patch: execRes.undoPatch,
      permissionMode: 'execution',
      allowAdult: false,
      cardSchema,
    });
    expect(undoRes.ok).toBe(true);
    expect(readFileSync(path.join(dir, 'chapters', 'ch01.md'), 'utf8')).toContain('林渊推开木门。');
  });

  it('blocks undoEntityRename under allowAdult=false when patch originated on adult track or touches adult entity/files', async () => {
    const { dir, cardSchema } = createDualTrackFixture();

    // Execute rename of adult entity under allowAdult=true
    const adultPreview = await previewEntityRename({
      projectPath: dir,
      target: { entityId: 'char-adult-flag' },
      requestedName: '深渊魅影',
      allowAdult: true,
      cardSchema,
    });
    const adultExec = await executeEntityRename({
      projectPath: dir,
      target: { entityId: 'char-adult-flag' },
      newName: '深渊魅影',
      expectedBaselineHash: adultPreview.baselineHash,
      permissionMode: 'execution',
      allowAdult: true,
      cardSchema,
    });
    expect(adultExec.undoPatch.requiresAdultTrack).toBe(true);

    // Attempting undo under allowAdult=false MUST Fail-Closed with rating-track-blocked!
    await expect(
      undoEntityRename({
        patch: adultExec.undoPatch,
        permissionMode: 'execution',
        allowAdult: false,
        cardSchema,
      }),
    ).rejects.toMatchObject({ code: 'rating-track-blocked' });

    // Even if requiresAdultTrack flag were stripped, adult entity & restricted files still block undo!
    const strippedPatch = { ...adultExec.undoPatch, requiresAdultTrack: undefined };
    await expect(
      undoEntityRename({
        patch: strippedPatch,
        permissionMode: 'execution',
        allowAdult: false,
        cardSchema,
      }),
    ).rejects.toMatchObject({ code: 'rating-track-blocked' });

    // Under allowAdult=true, undo succeeds normally
    const okUndo = await undoEntityRename({
      patch: adultExec.undoPatch,
      permissionMode: 'execution',
      allowAdult: true,
      cardSchema,
    });
    expect(okUndo.ok).toBe(true);
  });
});
