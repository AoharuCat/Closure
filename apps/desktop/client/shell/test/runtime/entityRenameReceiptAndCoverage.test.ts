import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { executeEntityRename, previewEntityRename } from '@closure/desktop-agent';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocumentWithSha,
} from '../../main/runtime/nativeChapterSourceReceipt';
import {
  captureEntityRenameSourceSnapshot,
  diffEntityRenameSourceSnapshot,
  runEntityRenameWithNativeReceipt,
} from '../../main/runtime/entityRenameSourceReceipt';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { captureNativeSettingSources } from '@closure/storage-engine/db/settingMdConsumedSources';
import { rmBestEffort } from '../piDurable/piDurableFixture';

const mocked = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../../main/runtime/piDurable/nativeOperationTool', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../main/runtime/piDurable/nativeOperationTool')>()),
  currentNativeToolOccurrence: () => mocked.current,
}));

const cleanup: Array<() => void> = [];

afterEach(() => {
  mocked.current = undefined;
  while (cleanup.length) cleanup.pop()!();
});

function createNarrativeProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-rename-cov-'));
  allowPath(dir);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  cleanup.push(() => {
    revokePath(dir);
    rmBestEffort(dir);
  });

  writeFileSync(
    path.join(dir, 'chapters', 'ch01.md'),
    '# 第一章\n\n沈墨白站在城楼上俯瞰长街。\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'settings', 'world.md'),
    '# 世界补充\n\n沈墨白的佩剑铸于北境。\n',
    'utf8',
  );

  const doc = createEmptyProjectDocument('实体改名覆盖测试');
  doc.meta.synopsis = '少年沈墨白踏入北境迷局。';
  doc.meta.logline = '沈墨白以孤剑破开百年阴谋。';
  doc.creative_brief = {
    rawRequirement: '围绕沈墨白展开悬疑武侠长篇。',
    core_selling_point: '沈墨白智斗朝堂权贵。',
    taboos: ['不让沈墨白轻易原谅叛徒'],
    userConstraints: ['沈墨白全程保持冷静'],
    genre_tags: ['武侠'],
    commitments: [{ type: 'core', content: '沈墨白必须查明真相' }],
    shuangdian_preferences: [],
  } as never;
  doc.creative_preferences = {
    outline_depth: 'chapter',
    note: '写沈墨白对话时保持克制留白。',
  };
  doc.world_setting = {
    premise: '沈墨白所在的北境常年飞雪。',
    locations: [],
    rules: [],
    power_structures: [],
    taboos: [],
    visual_language: [],
    tone_rules: [],
    open_questions: [],
  } as never;
  doc.novel = {
    chapters: [
      {
        id: 'ch01',
        title: '第一章',
        sort_order: 0,
        status: 'draft',
        sections: [{ id: 'ch01-s0', sort_order: 0, content_file: 'chapters/ch01.md' }],
      },
    ],
  };
  doc.asset_cards = [
    {
      id: 'char-hero',
      type: 'character',
      name: '沈墨白',
      summary: '沈墨白出身北境寒门。',
      identity: { aliases: ['沈墨白旧名'] },
      namingProfile: {
        etymology: '沈墨白之名取自墨雪双色。',
        deprecatedNames: ['沈墨白'],
      },
      details: { 考据说明: '沈墨白名号考据自北境碑铭。' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
    {
      id: 'loc-beijing',
      type: 'location',
      name: '北境孤城',
      summary: '寒冷边塞要地。',
      worldAndCanon: { canonAnchors: ['沈墨白幼年曾驻守北境孤城。'] },
      details: { 考据说明: '据地方志记载，沈墨白在此立誓。' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
    {
      id: 'char-locked',
      type: 'character',
      name: '锁卡配角',
      locked: true,
      summary: '锁卡中提到的沈墨白不应被改写。',
      details: { 考据说明: '锁卡考据中的沈墨白保持原样。' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'locked',
    },
    {
      id: 'char-locked-naming',
      type: 'character',
      name: '锁卡命名考据',
      locked: true,
      summary: '不直接提及目标名。',
      namingProfile: { etymology: '命名取自沈墨白旧典。' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'locked',
    },
    {
      id: 'char-adult',
      type: 'character',
      name: '成人支线卡',
      tags: ['R18'],
      summary: '成人支线里关于沈墨白的设定。',
      details: { 考据说明: '成人考据中的沈墨白。' },
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
  ] as never;
  saveProject(dir, doc);
  return dir;
}

describe('safe_entity_rename narrative coverage and native source receipt', () => {
  it('covers project overview, creative_brief, creative_preferences.note, world_setting, and card research notes while preserving schema enums, aliases, locks, and dual-track isolation', async () => {
    const projectDir = createNarrativeProject();
    const preview = await previewEntityRename({
      projectPath: projectDir,
      target: { entityId: 'char-hero', kind: 'character' },
      requestedName: '沈砚青',
      actor: 'agent_tool',
      allowAdult: false,
    });
    expect(preview.blockers).toEqual([]);
    expect(
      preview.manualReview.some(
        (m) => m.detail === 'entity_rename.manual_review.historical_alias_preserved',
      ),
    ).toBe(true);
    expect(
      preview.manualReview.some(
        (m) =>
          m.label === '锁卡配角' && m.detail === 'entity_rename.manual_review.sibling_card_mention',
      ),
    ).toBe(true);
    expect(
      preview.manualReview.some(
        (m) =>
          m.label === '锁卡命名考据' &&
          m.detail === 'entity_rename.manual_review.sibling_card_mention',
      ),
    ).toBe(true);
    // Sibling card whose ONLY mentions were in research notes needs no redundant manual review.
    expect(preview.manualReview.some((m) => m.label === '北境孤城')).toBe(false);

    const executed = await executeEntityRename({
      projectPath: projectDir,
      target: { entityId: 'char-hero', kind: 'character' },
      newName: '沈砚青',
      expectedBaselineHash: preview.baselineHash,
      actor: 'agent_tool',
      permissionMode: 'execution',
      allowAdult: false,
    });
    expect(executed.ok).toBe(true);

    const updated = loadProject(projectDir) as unknown as Record<string, any>;
    expect(updated.meta.id).toBeTruthy();
    expect(updated.meta.synopsis).toBe('少年沈砚青踏入北境迷局。');
    expect(updated.meta.logline).toBe('沈砚青以孤剑破开百年阴谋。');
    expect(updated.creative_brief.rawRequirement).toBe('围绕沈砚青展开悬疑武侠长篇。');
    expect(updated.creative_brief.core_selling_point).toBe('沈砚青智斗朝堂权贵。');
    expect(updated.creative_brief.commitments[0].content).toBe('沈砚青必须查明真相');
    expect(updated.creative_preferences.outline_depth).toBe('chapter');
    expect(updated.creative_preferences.note).toBe('写沈砚青对话时保持克制留白。');
    expect(updated.world_setting.premise).toBe('沈砚青所在的北境常年飞雪。');

    const cards = updated.asset_cards as Array<Record<string, any>>;
    const hero = cards.find((c) => c.id === 'char-hero')!;
    expect(hero.name).toBe('沈砚青');
    expect(hero.details['考据说明']).toBe('沈砚青名号考据自北境碑铭。');
    expect(hero.namingProfile.etymology).toBe('沈砚青之名取自墨雪双色。');
    // Historical aliases and deprecatedNames remain preserved.
    expect(hero.identity.aliases).toEqual(['沈墨白旧名']);
    expect(hero.namingProfile.deprecatedNames).toEqual(['沈墨白']);

    const sibling = cards.find((c) => c.id === 'loc-beijing')!;
    expect(sibling.worldAndCanon.canonAnchors).toEqual(['沈砚青幼年曾驻守北境孤城。']);
    expect(sibling.details['考据说明']).toBe('据地方志记载，沈砚青在此立誓。');

    const lockedCard = cards.find((c) => c.id === 'char-locked')!;
    expect(lockedCard.summary).toContain('沈墨白');
    expect(lockedCard.details['考据说明']).toContain('沈墨白');
    const lockedNaming = cards.find((c) => c.id === 'char-locked-naming')!;
    expect(lockedNaming.namingProfile.etymology).toContain('沈墨白');

    const adultCard = cards.find((c) => c.id === 'char-adult')!;
    expect(adultCard.summary).toContain('沈墨白');
    expect(adultCard.details['考据说明']).toContain('沈墨白');
  });

  it('emits complete native source receipt for safe_entity_rename so follow-up model turns pass validateSource while external tampering still fails closed', async () => {
    const projectDir = createNarrativeProject();
    const initialDoc = readNativeChapterProjectDocumentWithSha(projectDir);
    const ch01Path = path.join(projectDir, 'chapters', 'ch01.md');
    const initialCh01 = readNativeConsumedFile(ch01Path, projectDir);
    const initialSettings = captureNativeSettingSources(projectDir);

    const recordedReceipts: Array<Record<string, unknown>> = [];
    const op = { projectPath: projectDir, sessionId: 'sess-rename', originalRequestId: 'req-1' };
    const validator = await createNativeChapterSourceValidator({
      projectPath: projectDir,
      basis: {
        version: 1,
        project: initialDoc.doc,
        style: { state: 'absent' },
        world: { state: 'absent' },
        priorChapters: [
          {
            chapterId: 'ch01',
            relativePath: 'chapters/ch01.md',
            sha256: initialCh01.source.sha256!,
            fileSource: initialCh01.source,
          },
        ],
        document: initialDoc.source,
        settings: initialSettings,
      },
      readReceipts: async () => recordedReceipts as never,
    });
    validator.bindOperation(op);

    const preview = await previewEntityRename({
      projectPath: projectDir,
      target: { entityId: 'char-hero', kind: 'character' },
      requestedName: '沈砚青',
      actor: 'agent_tool',
      allowAdult: false,
    });

    const paramsHash = 'a'.repeat(64);
    mocked.current = {
      operation: op,
      occurrenceKey: 'occ-rename-1',
      toolId: 'safe_entity_rename',
      paramsHash,
      manifestRevision: 'rev-1',
      assertCurrent: async () => {
        await validator.validateSource();
      },
      markEffectStarted: () => undefined,
      recordSourceMutation: async (mutation: unknown) => {
        recordedReceipts.push({
          kind: 'native-chapter-source-mutation',
          version: 1,
          operation: op,
          occurrenceKey: 'occ-rename-1',
          toolId: 'safe_entity_rename',
          paramsHash,
          manifestRevision: 'rev-1',
          mutation,
        });
      },
    };

    const { receipt } = await runEntityRenameWithNativeReceipt(projectDir, () =>
      executeEntityRename({
        projectPath: projectDir,
        target: { entityId: 'char-hero', kind: 'character' },
        newName: '沈砚青',
        expectedBaselineHash: preview.baselineHash,
        actor: 'agent_tool',
        permissionMode: 'execution',
        allowAdult: false,
      }),
    );

    expect(receipt.uncertain).toBe(false);
    expect(receipt.mutation).toBeDefined();
    expect(receipt.mutation!.targets.map((t) => t.kind)).toEqual(
      expect.arrayContaining([
        'project-meta',
        'creative-field',
        'project-document',
        'setting-file',
        'chapter-source',
      ]),
    );
    // Subsequent model turn source validation MUST pass without model-admission-denied!
    await expect(validator.validateSource()).resolves.toBeUndefined();

    // External concurrent tampering after safe_entity_rename MUST still fail closed!
    writeFileSync(ch01Path, '# 第一章\n\n外部未经收据的篡改内容。\n', 'utf8');
    await expect(validator.validateSource()).rejects.toThrow();

    // Verify snapshot helper returns undefined mutation when no files changed.
    const snap = captureEntityRenameSourceSnapshot(projectDir);
    expect(diffEntityRenameSourceSnapshot(projectDir, snap).mutation).toBeUndefined();
  });
});
