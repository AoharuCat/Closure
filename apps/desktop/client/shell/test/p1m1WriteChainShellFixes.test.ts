import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DrawVariantsScheduler,
  ProposalOverlayManager,
  TurnWriteJournal,
} from '@closure/desktop-agent';
import { countManuscriptWords } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject, loadProject } from '../main/sync';
import { closeProjectSqliteDatabase } from '../main/db/projectDatabase';
import { createCocreationKernelService } from '../main/runtime/cocreationKernelService';
import {
  installStyleRevisionPairsChainArtifactInjector,
  resolveVerifiedContextWindowTokens,
} from '../main/runtime/cocreationRuntimeHooks';
import { recordStyleDiffOp } from '../main/runtime/cocreationKernelLedgerService';
import { resolveProjectEffectiveRatingTrack } from '../main/core/showcaseExecutionPolicy';
import type { ResolvedSecurityScope } from '../main/security/securityAndScopeMiddleware';
import { isAuthorizedDirectWriteMode } from '@closure/desktop-agent';

function makeScope(projectPath: string, targetChapterId?: string): ResolvedSecurityScope {
  const ratingTrack = resolveProjectEffectiveRatingTrack(
    projectPath,
    targetChapterId ? { targetChapterId } : undefined,
  );
  return {
    projectPath,
    effectivePermissionMode: 'execution',
    executionPolicy: { mode: 'normal', reason: 'test' },
    ratingTrack,
  } as unknown as ResolvedSecurityScope;
}

function writeBookProfile(
  projectDir: string,
  profile: 'public_serialized' | 'adult_native_r18' | 'dual_track_hybrid',
): void {
  const closureDir = path.join(projectDir, '.closure');
  mkdirSync(closureDir, { recursive: true });
  writeFileSync(
    path.join(closureDir, 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }, null, 2),
    'utf8',
  );
}

describe('P1M1 Write-Chain Shell Regression Tests (Items 1, 3, 4, 5, 6, 7)', () => {
  const tempDirs: string[] = [];

  function makeProject(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    const doc = createEmptyProjectDocument('测试书', 'novel') as Record<string, any>;
    doc.novel = {
      chapters: [
        {
          id: 'ch01',
          title: '第一章 旧标题',
          sort_order: 0,
          status: 'draft',
          episodeRefs: ['ep-1'],
          sections: [
            { id: 'ch01_main', sort_order: 0, content_file: 'chapters/ch01.md', word_count: 5 },
          ],
        },
        {
          id: 'ch_bonus',
          title: '番外',
          sort_order: 1,
          status: 'draft',
          chapter_kind: 'interlude_bonus',
          display_number: '1.5',
          distribution_mode: 'internal_unlocked',
          episodeRefs: ['ep-bonus'],
          sections: [
            {
              id: 'ch_bonus_main',
              sort_order: 0,
              content_file: 'chapters/ch_bonus.md',
              word_count: 4,
            },
          ],
        },
      ],
    };
    saveProject(dir, doc as never);
    writeBookProfile(dir, 'public_serialized');
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        closeProjectSqliteDatabase(dir);
      } catch {
        // ignore
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('Item 1: selectDrawVariant preserves YAML frontmatter, writes atomically, and syncs project.yaml chapter meta', async () => {
    const projectPath = makeProject('closure-p1m1-draw-');
    writeBookProfile(projectPath, 'adult_native_r18');
    const originalFile = [
      '---',
      'order: 1',
      'chapter_kind: interlude_bonus',
      'display_number: "1.5"',
      'distribution_mode: internal_unlocked',
      'canon_memory_policy: facts_only_sanitized',
      'source_mainline_chapter_id: ch01',
      '---',
      '# 第一章 旧标题',
      '',
      '旧正文五字',
    ].join('\n');
    const chPath = path.join(projectPath, 'chapters', 'ch01.md');
    writeFileSync(chPath, originalFile, 'utf8');

    const derivedPublish = vi.fn();
    const service = createCocreationKernelService({
      drawScheduler: new DrawVariantsScheduler(),
      derivedIndexBus: { publish: derivedPublish },
      assertWritablePath: () => {},
      drawGenerator: async ({ direction }) =>
        direction.id === 'a' ? '# 第一章 新标题\n\n抽卡替换后的全新正文。' : '备选正文。',
    });

    const scope = makeScope(projectPath);
    const drawSession = await service.runDrawVariants(
      {
        projectPath,
        targetChapterId: 'ch01',
        basePrompt: '重写第一章',
        baselineText: originalFile,
        directions: [
          { id: 'a', label: 'A', stylePrompt: '紧绷' },
          { id: 'b', label: 'B', stylePrompt: '舒缓' },
        ],
      },
      scope,
    );

    const committed = await service.selectDrawVariant(
      {
        projectPath,
        drawSessionId: drawSession.drawSessionId,
        winnerVariantId: 'a',
        targetRelativePath: 'chapters/ch01.md',
      },
      scope,
    );
    expect(committed.ok).toBe(true);

    const onDisk = readFileSync(chPath, 'utf8');
    expect(onDisk).toContain('order: 1');
    expect(onDisk).toContain('chapter_kind: interlude_bonus');
    expect(onDisk).toContain('distribution_mode: internal_unlocked');
    expect(onDisk).toContain('source_mainline_chapter_id: ch01');
    expect(onDisk).toContain('抽卡替换后的全新正文。');

    // Verify project.yaml chapter title + word_count were synced by syncChapterMetaInProjectDocumentUnlocked
    const doc = loadProject(projectPath) as { novel?: { chapters?: Array<Record<string, any>> } };
    const ch01 = doc.novel?.chapters?.find((c) => c.id === 'ch01');
    expect(ch01?.title).toBe('第一章 新标题');
    expect(derivedPublish).toHaveBeenCalled();
  });

  it('Item 4: executeTurnReverseUndo allows controlled project.yaml undo when journaled and syncs restored chapter meta', async () => {
    const projectPath = makeProject('closure-p1m1-undo-');
    const yamlPath = path.join(projectPath, 'project.yaml');
    const chPath = path.join(projectPath, 'chapters', 'ch01.md');

    const beforeYaml = readFileSync(yamlPath, 'utf8');
    const afterYaml = `${beforeYaml}\n# turn-edit\n`;
    writeFileSync(yamlPath, afterYaml, 'utf8');

    const beforeCh = '# 第一章 原始标题\n\n原始正文。';
    const afterCh = '# 第一章 改后标题\n\n改后很长很长的正文内容。';
    writeFileSync(chPath, afterCh, 'utf8');

    const journal = new TurnWriteJournal();
    journal.recordWrite({
      sessionId: 'sess-undo',
      turnId: 'orig-req-99',
      aliasTurnIds: ['turn:sess-undo:orig-req-99'],
      projectPath,
      toolId: 'write_file',
      targetPath: 'project.yaml',
      targetKind: 'project_yaml',
      existedBefore: true,
      beforeSnapshot: beforeYaml,
      afterContent: afterYaml,
    });
    journal.recordWrite({
      sessionId: 'sess-undo',
      turnId: 'orig-req-99',
      projectPath,
      toolId: 'chapter_write',
      targetPath: 'chapters/ch01.md',
      targetKind: 'chapter',
      existedBefore: true,
      beforeSnapshot: beforeCh,
      afterContent: afterCh,
    });

    const service = createCocreationKernelService({
      turnJournal: journal,
      derivedIndexBus: { publish: vi.fn() },
      assertWritablePath: () => {},
    });

    // Query via alias works too
    const listed = service.listTurnWriteJournals({
      projectPath,
      sessionId: 'sess-undo',
      turnId: 'turn:sess-undo:orig-req-99',
    });
    expect(listed.entries).toHaveLength(2);

    const report = await service.executeTurnReverseUndo({
      projectPath,
      sessionId: 'sess-undo',
      turnId: 'orig-req-99',
    });
    expect(report.status).toBe('all_restored');
    expect(report.failed).toHaveLength(0);
    expect(readFileSync(chPath, 'utf8')).toBe(beforeCh);
    expect(readFileSync(yamlPath, 'utf8')).not.toContain('# turn-edit');
    // Chapter title synced back to restored H1
    const doc = loadProject(projectPath) as { novel?: { chapters?: Array<Record<string, any>> } };
    expect(doc.novel?.chapters?.find((c) => c.id === 'ch01')?.title).toBe('第一章 原始标题');
  });

  it('Item 5: ProposalOverlay preserves cas-hash-drift after decisions and unlinks new files on rollback', async () => {
    const projectPath = makeProject('closure-p1m1-overlay-');
    const chPath = path.join(projectPath, 'chapters', 'ch01.md');
    writeFileSync(chPath, '基线内容', 'utf8');

    const overlay = new ProposalOverlayManager();
    const p1 = overlay.stageProposal('turn-drift', {
      projectPath,
      toolId: 'rewrite_passage',
      targetPath: 'chapters/ch01.md',
      targetKind: 'chapter',
      summary: '改写第一章',
      beforeContent: '基线内容',
      afterContent: '新内容',
      existedBefore: true,
      selected: true,
    });

    // Simulate external disk edit -> causes cas-hash-drift
    writeFileSync(chPath, '外部已修改的内容', 'utf8');

    const service = createCocreationKernelService({
      overlay,
      derivedIndexBus: { publish: vi.fn() },
      assertWritablePath: () => {},
    });

    const toggled = await service.decideProposalOverlay({
      projectPath,
      turnKey: 'turn-drift',
      action: 'accept_all',
    });
    expect(toggled.ok).toBe(true);
    expect(toggled.preview.hasBlockingConflicts).toBe(true);
    expect(toggled.preview.conflicts[0]?.kind).toBe('cas-hash-drift');

    // Toggle off conflicting item clears blocking conflict
    const unselected = await service.decideProposalOverlay({
      projectPath,
      turnKey: 'turn-drift',
      action: 'toggle',
      proposalId: p1.proposalId,
      selected: false,
    });
    expect(unselected.ok).toBe(true);
    expect(unselected.preview.hasBlockingConflicts).toBe(false);

    // Rollback of a newly created file must unlink it (no 0-byte ghost file left on disk)
    const ghostRel = 'chapters/new_ghost_check.md';
    const failRel = 'chapters/fail_second.md';
    writeFileSync(path.join(projectPath, failRel), 'existing', 'utf8');
    const rollbackService = createCocreationKernelService({
      overlay,
      derivedIndexBus: { publish: vi.fn() },
      assertWritablePath: (abs) => {
        if (
          abs.replace(/\\/g, '/').endsWith('/fail_second.md') &&
          existsSync(path.join(projectPath, ghostRel))
        ) {
          // Trigger write I/O error only after ghostRel has been created -> forces rollback!
          throw new Error('simulated-write-io-error');
        }
      },
    });
    overlay.stageProposal('turn-ghost', {
      projectPath,
      toolId: 'write_file',
      targetPath: ghostRel,
      targetKind: 'chapter',
      summary: 'Create new file',
      beforeContent: '',
      afterContent: 'temporary content',
      existedBefore: false,
      selected: true,
    });
    overlay.stageProposal('turn-ghost', {
      projectPath,
      toolId: 'write_file',
      targetPath: failRel,
      targetKind: 'chapter',
      summary: 'Second write fails mid-batch',
      beforeContent: 'existing',
      afterContent: 'updated',
      existedBefore: true,
      selected: true,
    });
    const commitFail = await rollbackService.decideProposalOverlay({
      projectPath,
      turnKey: 'turn-ghost',
      action: 'commit',
    });
    expect(commitFail.ok).toBe(false);
    expect(commitFail.rolledBackIds).toHaveLength(1);
    expect(existsSync(path.join(projectPath, ghostRel))).toBe(false);
  });

  it('Item 6: StyleLearning resolves targetChapterId from native_enhanced_chapter_target / episodeId on dual_track_hybrid, and resolveVerifiedContextWindowTokens ignores synthetic gateway 200K', async () => {
    // 6a: resolveVerifiedContextWindowTokens
    expect(
      resolveVerifiedContextWindowTokens({
        gatewayModel: { api: 'closure-gateway', contextWindow: 200_000 },
        modelId: 'unknown-custom-local-model',
      }),
    ).toBeUndefined();
    expect(
      resolveVerifiedContextWindowTokens({
        gatewayModel: {
          api: 'closure-gateway',
          contextWindow: 200_000,
          verifiedContextWindow: 65_536,
        },
        modelId: 'unknown-custom-local-model',
      }),
    ).toBe(65_536);

    // 6b: dual_track_hybrid book + internal_unlocked chapter (`ch_bonus`, episode `ep-bonus`)
    const projectPath = makeProject('closure-p1m1-style-');
    writeBookProfile(projectPath, 'dual_track_hybrid');
    await recordStyleDiffOp(
      {
        projectPath,
        sourceChapterId: 'ch_bonus',
        chapterTitle: '番外成人示范',
        ratingScope: 'adult_only',
        beforeText: '原句一二三四五六七八九十',
        afterText: 'DUAL_TRACK_ADULT_SAMPLE_VERIFIED 精修后句子',
        status: 'approved',
      },
      makeScope(projectPath, 'ch_bonus'),
    );

    const captured: Array<Record<string, unknown>> = [];
    const stubRuntime = {
      getSession: () => ({ id: 's1', projectPath }),
      runChapterChain: async (_sid: string, initialArtifacts: Record<string, unknown>) => {
        captured.push(initialArtifacts);
        return { content: '{}' };
      },
    };
    installStyleRevisionPairsChainArtifactInjector(stubRuntime as never);

    // Case 1: native_enhanced_chapter_target.chapterId
    await stubRuntime.runChapterChain('s1', {
      native_enhanced_chapter_target: { chapterId: 'ch_bonus' },
    });
    expect(JSON.stringify(captured[0]?.style_revision_pairs)).toContain(
      'DUAL_TRACK_ADULT_SAMPLE_VERIFIED',
    );

    // Case 2: chapter_brief_input.episodeId -> resolves to ch_bonus via project.yaml episode_refs
    await stubRuntime.runChapterChain('s1', {
      chapter_brief_input: { episodeId: 'ep-bonus' },
    });
    expect(JSON.stringify(captured[1]?.style_revision_pairs)).toContain(
      'DUAL_TRACK_ADULT_SAMPLE_VERIFIED',
    );

    // Case 3: mainline public chapter (`ch01`) must NOT receive adult_only style samples
    await stubRuntime.runChapterChain('s1', {
      native_enhanced_chapter_target: { chapterId: 'ch01' },
    });
    expect(JSON.stringify(captured[2]?.style_revision_pairs ?? [])).not.toContain(
      'DUAL_TRACK_ADULT_SAMPLE_VERIFIED',
    );
  });

  it('Item 3 & Item 7 sanity: execution equals auto for direct write parity, and unified wordCount ignores frontmatter and preserves web-novel angle brackets', () => {
    expect(isAuthorizedDirectWriteMode('execution')).toBe(true);
    expect(isAuthorizedDirectWriteMode('auto')).toBe(true);
    expect(isAuthorizedDirectWriteMode('suggest')).toBe(false);
    expect(isAuthorizedDirectWriteMode('discussion')).toBe(false);

    const md =
      '---\norder: 1\ntitle: "hidden"\n---\n# 标题\n\n他看见<系统提示：等级+1> and Hello world!';
    // 标题(2) + 他看见系统提示等级(9) + 1(1) + and(1) + Hello(1) + world(1) = 15
    expect(countManuscriptWords(md)).toBe(15);
  });
});
