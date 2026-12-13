import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeAllDbs, openManagedSqliteDatabase } from '../main/db';
import {
  PROJECT_SQLITE_SCHEMA_VERSION,
  openProjectSqliteDatabase,
  resetProjectDerivedTables,
} from '../main/db/projectDatabase';
import {
  getChapterArchive,
  proposeChapterArchiveByAi,
  replayChapterArchivesFromEvents,
  replayLedgerEvents,
  upsertChapterArchiveByAuthor,
} from '../main/db/projectLedgerEvents';
import {
  confirmTemporalFact,
  proposeTemporalFactCandidate,
  queryTemporalFactsAtChapter,
  rejectTemporalFact,
  setTemporalFactLock,
  verifyTemporalFactSourceQuoteStale,
} from '../main/db/projectLedgerTemporal';
import {
  POV_KNOWLEDGE_VERBS,
  auditPovOmniscientLeaks,
  confirmPovKnowledgeEvent,
  projectCharacterKnowledgeAtHorizon,
  recordPovKnowledgeEvent,
  rejectPovKnowledgeEvent,
} from '../main/db/projectLedgerPovAudit';
import {
  listForeshadowItems,
  projectFooterForeshadowReminder,
  projectForeshadowGanttRows,
  resolveForeshadowItem,
  upsertForeshadowItem,
} from '../main/foreshadow/foreshadowLedgerService';
import {
  buildVolumeRetrospective,
  loadNextVolumeOpeningContext,
} from '../main/foreshadow/volumeRetrospectiveEngine';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

describe.skipIf(!sqliteUsable)(
  'W3A Phase 1: Event Replay Ledger, Temporal Supersede, 4-Verb POV Audit, info_gap & Volume Retrospective',
  () => {
    let tmpRoot: string;
    let projectDir: string;
    const projectId = 'proj_w3a_01';

    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w3a-p1-'));
      projectDir = path.join(tmpRoot, 'novel-w3a');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    });

    afterEach(() => {
      closeAllDbs();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('initializes schema v2, enforces author-locked chapter archives, and replays deterministically from events', () => {
      const db = openProjectSqliteDatabase(projectDir);
      const meta = db
        .prepare('SELECT schema_version FROM project_meta WHERE singleton = 1')
        .get() as {
        schema_version: number;
      };
      expect(meta.schema_version).toBe(PROJECT_SQLITE_SCHEMA_VERSION);

      // Author writes chapter 1 and locks title & summaryText
      const ch1 = upsertChapterArchiveByAuthor(db, {
        projectId,
        chapterId: 'ch-001',
        chapterOrder: 1,
        volumeId: 'vol-1',
        title: '风起青萍',
        summaryText: '主角在旧码头拾到青铜残片。',
        authorNotes: '伏笔已埋',
        wordCount: 3200,
        lockFields: ['title', 'summaryText'],
      });
      expect(ch1.lockedFields).toEqual(['summaryText', 'title']);

      // AI attempts to overwrite locked summaryText + unlocked authorNotes
      const aiRes = proposeChapterArchiveByAi(db, {
        projectId,
        chapterId: 'ch-001',
        patch: {
          summaryText: 'AI试图覆盖的摘要',
          authorNotes: 'AI建议补充码头天气细节',
        },
        rationale: 'enrich atmosphere',
      });

      expect(aiRes.blockedLockedFields).toEqual(['summaryText']);
      expect(aiRes.acceptedSuggestionFields).toEqual(['authorNotes']);
      // Author fields remain untouched; unlocked AI proposal stays strictly in aiSuggestions
      expect(aiRes.archive.summaryText).toBe('主角在旧码头拾到青铜残片。');
      expect(aiRes.archive.authorNotes).toBe('伏笔已埋');
      expect(aiRes.archive.aiSuggestions.authorNotes?.value).toBe('AI建议补充码头天气细节');
      expect(aiRes.archive.aiSuggestions.summaryText).toBeUndefined();

      // Dual-track & horizon replay check
      upsertChapterArchiveByAuthor(db, {
        projectId,
        chapterId: 'ch-002-r18',
        chapterOrder: 2,
        title: '暗室私语',
        ratingScope: 'adult_only',
      });

      const generalEvents = replayLedgerEvents(db, {
        projectId,
        chapterTimeHorizon: 5,
        targetTrack: 'all_ages',
      });
      expect(generalEvents.every((e) => e.ratingScope === 'general')).toBe(true);

      const replayed = replayChapterArchivesFromEvents(db, {
        projectId,
        chapterTimeHorizon: 1,
        targetTrack: 'all_ages',
      });
      expect(replayed.size).toBe(1);
      expect(replayed.get('ch-001')?.summaryText).toBe('主角在旧码头拾到青铜残片。');
      expect(replayed.get('ch-001')?.aiSuggestions.authorNotes?.value).toBe(
        'AI建议补充码头天气细节',
      );

      const reset = resetProjectDerivedTables(db);
      expect(reset.clearedTables).toContain('project_ledger_events');
      expect(reset.clearedTables).toContain('project_chapter_archives');
    });

    it('handles out-of-order chapter insertion temporal interval Supersede by narrative order, locked conflicts, and dual-track isolation', () => {
      const db = openProjectSqliteDatabase(projectDir);
      const order = ['ch-1', 'ch-2', 'ch-3', 'ch-4'];

      // Write ch-1 and ch-3 FIRST (before ch-2 exists in draft order)
      const f1 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:lin',
        subjectName: '林晚',
        predicate: 'location',
        factKind: 'state',
        value: '青石镇',
        sourceChapterId: 'ch-1',
        nowMs: 1000,
      });
      expect(
        confirmTemporalFact(db, { factId: f1.factId, chapterOrder: order, nowMs: 1001 }).confirmed,
      ).toBe(true);

      const f3 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:lin',
        subjectName: '林晚',
        predicate: 'location',
        factKind: 'state',
        value: '王都',
        sourceChapterId: 'ch-3',
        nowMs: 2000,
      });
      const c3 = confirmTemporalFact(db, { factId: f3.factId, chapterOrder: order, nowMs: 2001 });
      expect(c3.confirmed).toBe(true);
      expect(c3.supersededFactIds).toEqual([f1.factId]);

      // NOW insert ch-2 out-of-order (wall-clock timestamp 3000 > 2000, but narrative order is between ch-1 and ch-3!)
      const f2 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:lin',
        subjectName: '林晚',
        predicate: 'location',
        factKind: 'state',
        value: '雾林驿站',
        sourceChapterId: 'ch-2',
        nowMs: 3000,
      });
      const c2 = confirmTemporalFact(db, { factId: f2.factId, chapterOrder: order, nowMs: 3001 });
      expect(c2.confirmed).toBe(true);
      expect(c2.status).toBe('superseded'); // Bounded historical Canon [ch-2, ch-3)
      expect(c2.validToChapterId).toBe('ch-3');
      expect(c2.supersededFactIds).toEqual([f1.factId]); // Shortens ch-1 from [ch-1, ch-3) -> [ch-1, ch-2)

      // Verify exact active value at every chapter horizon
      expect(
        queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: order,
          atChapterId: 'ch-1',
        }).map((f) => f.value),
      ).toEqual(['青石镇']);
      expect(
        queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: order,
          atChapterId: 'ch-2',
        }).map((f) => f.value),
      ).toEqual(['雾林驿站']);
      expect(
        queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: order,
          atChapterId: 'ch-3',
        }).map((f) => f.value),
      ).toEqual(['王都']);

      // Locked prior blocks supersede
      setTemporalFactLock(db, f3.factId, true);
      const f4 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:lin',
        subjectName: '林晚',
        predicate: 'location',
        factKind: 'state',
        value: '北境',
        sourceChapterId: 'ch-4',
        nowMs: 4000,
      });
      const c4 = confirmTemporalFact(db, { factId: f4.factId, chapterOrder: order, nowMs: 4001 });
      expect(c4.confirmed).toBe(false);
      expect(c4.reason).toBe('locked-conflict');

      // Adult-only fact is invisible on general track
      const fAdult = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:lin',
        subjectName: '林晚',
        predicate: 'secret_bond',
        factKind: 'event',
        value: '私密契约',
        sourceChapterId: 'ch-2',
        ratingScope: 'adult_only',
      });
      expect(
        confirmTemporalFact(db, { factId: fAdult.factId, chapterOrder: order }).confirmed,
      ).toBe(true);
      expect(
        queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: order,
          atChapterId: 'ch-3',
          targetTrack: 'all_ages',
        }).some((f) => f.predicate === 'secret_bond'),
      ).toBe(false);
      expect(
        queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: order,
          atChapterId: 'ch-3',
          targetTrack: 'adult_only',
        }).some((f) => f.predicate === 'secret_bond'),
      ).toBe(true);
    });

    it('enforces 4-verb closed-set POV ledger and catches omniscient spoiler leaks & mistaken-belief violations', () => {
      const db = openProjectSqliteDatabase(projectDir);
      const order = ['ch-1', 'ch-2', 'ch-3'];
      expect([...POV_KNOWLEDGE_VERBS]).toEqual(['witnessed', 'told', 'inferred', 'discovered']);

      // Rejects non-closed-set verb
      expect(() =>
        recordPovKnowledgeEvent(db, {
          projectId,
          characterId: 'c1',
          characterName: '沈砚',
          knowledgeKey: 'murderer_identity',
          statement: '真凶是管家',
          verb: 'guessed' as unknown as 'inferred',
        }),
      ).toThrow(/pov-ledger\/invalid-verb/);

      // Character c1 witnessed 'vault_code' in ch-1 (confirmed)
      const e1 = recordPovKnowledgeEvent(db, {
        projectId,
        characterId: 'c1',
        characterName: '沈砚',
        knowledgeKey: 'vault_code',
        statement: '密室密码是3141',
        verb: 'witnessed',
        sourceChapterId: 'ch-1',
        status: 'candidate',
      });
      expect(confirmPovKnowledgeEvent(db, e1.eventId)).toBe(true);

      // Character c1 only discovered 'traitor_name' in ch-3 (future relative to ch-2!)
      recordPovKnowledgeEvent(db, {
        projectId,
        characterId: 'c1',
        characterName: '沈砚',
        knowledgeKey: 'traitor_name',
        statement: '叛徒是副会长',
        verb: 'discovered',
        sourceChapterId: 'ch-3',
        status: 'confirmed',
      });

      // Character c2 was told a mistaken belief in ch-1
      recordPovKnowledgeEvent(db, {
        projectId,
        characterId: 'c2',
        characterName: '陆青',
        knowledgeKey: 'heir_alive',
        statement: '继承人还活着',
        verb: 'told',
        belief: '继承人已死于火灾',
        sourceChapterId: 'ch-1',
        status: 'confirmed',
      });

      // Project strictly BEFORE ch-2
      const projectedAtCh2 = projectCharacterKnowledgeAtHorizon(db, {
        projectId,
        chapterOrder: order,
        atChapterId: 'ch-2',
        targetTrack: 'all_ages',
      });
      expect(
        projectedAtCh2.map((p) => `${p.characterId}:${p.knowledgeKey}:${p.state}`).sort(),
      ).toEqual(['c1:vault_code:known', 'c2:heir_alive:mistaken']);

      const draftCh2 =
        '沈砚默念密码3141打开石门。随后他冷笑道：“副会长才是叛徒！”一旁的陆青点头称早就知道继承人还活着。';
      const audit = auditPovOmniscientLeaks(
        draftCh2,
        [
          {
            characterId: 'c1',
            characterName: '沈砚',
            knowledgeKey: 'vault_code',
            quote: '默念密码3141',
          },
          {
            characterId: 'c1',
            characterName: '沈砚',
            knowledgeKey: 'traitor_name',
            quote: '副会长才是叛徒',
          },
          {
            characterId: 'c2',
            characterName: '陆青',
            knowledgeKey: 'heir_alive',
            quote: '早就知道继承人还活着',
          },
          {
            characterId: 'c1',
            characterName: '沈砚',
            knowledgeKey: 'traitor_name',
            quote: '正文中不存在的幻觉引文',
          },
        ],
        projectedAtCh2,
      );

      expect(audit.ok).toBe(false);
      expect(audit.skippedUnverifiedQuotes).toBe(1);
      expect(audit.checkedClaims).toBe(3);
      expect(audit.findings).toHaveLength(2);
      expect(audit.findings.map((f) => f.leakType)).toEqual([
        'unacquired-knowledge',
        'mistaken-belief-violation',
      ]);
    });

    it('supports first-class info_gap foreshadows, 1-line footer reminder, CSS Gantt rows, and #4 volume retrospective carry-over', () => {
      const db = openProjectSqliteDatabase(projectDir);
      const order = ['ch-1', 'ch-2', 'ch-3', 'ch-4', 'ch-5'];

      // Chapter archives for pacing review
      upsertChapterArchiveByAuthor(db, {
        projectId,
        chapterId: 'ch-1',
        chapterOrder: 1,
        volumeId: 'vol-1',
        wordCount: 3000,
      });
      upsertChapterArchiveByAuthor(db, {
        projectId,
        chapterId: 'ch-2',
        chapterOrder: 2,
        volumeId: 'vol-1',
        wordCount: 3400,
      });
      upsertChapterArchiveByAuthor(db, {
        projectId,
        chapterId: 'ch-3',
        chapterOrder: 3,
        volumeId: 'vol-1',
        wordCount: 3200,
      });

      // Character growth temporal facts in vol-1
      const g0 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:lin',
        subjectName: '林晚',
        predicate: 'rank',
        factKind: 'state',
        value: '见习密探',
        sourceChapterId: 'ch-1',
      });
      confirmTemporalFact(db, { factId: g0.factId, chapterOrder: order });
      const g1 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:lin',
        subjectName: '林晚',
        predicate: 'rank',
        factKind: 'state',
        value: '暗影执事',
        sourceChapterId: 'ch-3',
      });
      confirmTemporalFact(db, { factId: g1.factId, chapterOrder: order });

      // First-class info_gap + locked holderCharacter
      const gap = upsertForeshadowItem(db, {
        projectId,
        itemId: 'fs-gap-1',
        kind: 'info_gap',
        title: '密信真伪',
        summary: '只有林晚知道密信是伪造的',
        plantedChapter: 'ch-1',
        plantedChapterOrder: 1,
        deadlineChapterOrder: 3,
        holderCharacter: '林晚',
        secretFromCharacters: ['沈砚', '陆青'],
        status: 'planted',
        importance: 90,
        volumeId: 'vol-1',
        lockedFields: ['holderCharacter'],
      });
      expect(gap.record.kind).toBe('info_gap');
      expect(gap.record.holderCharacter).toBe('林晚');

      // AI cannot override locked holderCharacter
      const aiTry = upsertForeshadowItem(db, {
        projectId,
        itemId: 'fs-gap-1',
        kind: 'info_gap',
        title: '密信真伪',
        plantedChapterOrder: 1,
        holderCharacter: '反派',
        actor: 'ai',
      });
      expect(aiTry.blockedLockedFields).toEqual(['holderCharacter']);
      expect(aiTry.record.holderCharacter).toBe('林晚');

      // A second foreshadow resolved in ch-4 (future relative to ch-3 horizon!)
      upsertForeshadowItem(db, {
        projectId,
        itemId: 'fs-promise-1',
        kind: 'promise',
        title: '码头之约',
        plantedChapter: 'ch-1',
        plantedChapterOrder: 1,
        deadlineChapterOrder: 4,
        status: 'planted',
        volumeId: 'vol-1',
      });
      resolveForeshadowItem(db, {
        itemId: 'fs-promise-1',
        resolvedChapter: 'ch-4',
        resolvedChapterOrder: 4,
      });

      // At ch-3 horizon, fs-promise-1 must be anti-spoiler masked as still open!
      const atCh3 = listForeshadowItems(db, { projectId, chapterTimeHorizon: 3 });
      expect(atCh3.find((i) => i.itemId === 'fs-promise-1')?.status).toBe('planted');

      // Writing footer 1-line reminder at ch-4 (fs-gap-1 is overdue!)
      const footer = projectFooterForeshadowReminder(db, {
        projectId,
        currentChapterOrder: 4,
        lookaheadChapters: 2,
      });
      expect(footer.overdueCount).toBe(1);
      expect(footer.activeInfoGapCount).toBe(1);
      expect(footer.messageKey).toBe('foreshadow.footer.reminder');
      expect(footer.messageParams.topItemTitle).toBe('密信真伪');
      expect(footer.messageParams.holderCharacter).toBe('林晚');
      expect(footer.line).toContain('密信真伪');
      expect(footer.line).toContain('林晚');
      expect(footer.line.includes('\n')).toBe(false);

      // Pure-data CSS Gantt projection
      const gantt = projectForeshadowGanttRows(db, {
        projectId,
        currentChapterOrder: 4,
        totalChapters: 5,
      });
      expect(gantt.rows).toHaveLength(2);
      expect(gantt.rows.find((r) => r.itemId === 'fs-gap-1')?.isOverdue).toBe(true);
      expect(gantt.rows.every((r) => r.widthPercent > 0 && r.startPercent >= 0)).toBe(true);

      // #4 Volume Retrospective & Next-Volume Carry-Over
      const retro = buildVolumeRetrospective(db, {
        projectId,
        volumeId: 'vol-1',
        volumeIndex: 1,
        volumeTitle: '第一卷·青石暗涌',
        startChapterOrder: 1,
        endChapterOrder: 3,
        chapterOrder: order,
        nextVolumeMandates: ['第2卷开篇3章内兑现密信真伪信息差'],
      });
      expect(retro.payload.unresolvedInfoGaps.map((i) => i.itemId)).toEqual(['fs-gap-1']);
      expect(
        retro.payload.characterGrowth.some(
          (g) => g.predicate === 'rank' && g.toValue === '暗影执事',
        ),
      ).toBe(true);
      expect(retro.payload.pacing.chapterCount).toBe(3);
      expect(retro.payload.pacing.avgWordCountPerChapter).toBe(3200);
      expect(retro.payload.pacing.pacingCode).toBe('volume.retrospective.pacing.summary');

      const nextVolCtx = loadNextVolumeOpeningContext(db, {
        projectId,
        nextVolumeIndex: 2,
        targetTrack: 'all_ages',
      });
      expect(nextVolCtx).not.toBeNull();
      expect(nextVolCtx!.carryOverInfoGapIds).toEqual(['fs-gap-1']);
      expect(nextVolCtx!.handoffPrompt).toContain('第一卷·青石暗涌');
      expect(nextVolCtx!.handoffPrompt).toContain('第2卷开篇3章内兑现密信真伪信息差');
    });

    it('R1 regressions: project_id scoping, clearedFields replay, zero-width & deleted-chapter supersede, quote stale check, extended foreshadow locks, status-after-masking, persistScope & corrupt JSON guard', () => {
      const db = openProjectSqliteDatabase(projectDir);
      const otherProj = 'proj_other';
      const order = ['ch-1', 'ch-2', 'ch-3'];

      // 1. clearedFields preserves untouched AI suggestions on replay + project_id scoping on getChapterArchive
      upsertChapterArchiveByAuthor(db, {
        projectId,
        chapterId: 'ch-1',
        chapterOrder: 1,
        title: '原题',
        authorNotes: '原注',
      });
      proposeChapterArchiveByAi(db, {
        projectId,
        chapterId: 'ch-1',
        patch: { title: 'AI新题', authorNotes: 'AI新注' },
      });
      upsertChapterArchiveByAuthor(db, {
        projectId,
        chapterId: 'ch-1',
        chapterOrder: 1,
        title: '作者定题',
      });
      expect(getChapterArchive(db, 'ch-1', { projectId: otherProj })).toBeNull();
      const replayed = replayChapterArchivesFromEvents(db, { projectId });
      expect(replayed.get('ch-1')?.title).toBe('作者定题');
      expect(replayed.get('ch-1')?.aiSuggestions.title).toBeUndefined();
      expect(replayed.get('ch-1')?.aiSuggestions.authorNotes?.value).toBe('AI新注');

      // 2. Zero-width interval rejected, deleted chapter on historical superseded row does NOT jam new confirm, quote stale check, reject event & projectId scoping
      const zeroWidth = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:a',
        subjectName: '甲',
        predicate: 'state',
        factKind: 'state',
        value: 'v0',
        validFromChapterId: 'ch-2',
        validToChapterId: 'ch-2',
        chapterOrder: order,
      });
      expect(
        confirmTemporalFact(db, {
          factId: zeroWidth.factId,
          projectId: otherProj,
          chapterOrder: order,
        }).reason,
      ).toBe('missing');
      expect(
        confirmTemporalFact(db, { factId: zeroWidth.factId, projectId, chapterOrder: order })
          .reason,
      ).toBe('invalid-range');
      expect(rejectTemporalFact(db, zeroWidth.factId, Date.now(), { projectId: otherProj })).toBe(
        false,
      );
      expect(
        rejectTemporalFact(db, zeroWidth.factId, Date.now(), { projectId, chapterOrdinal: 1 }),
      ).toBe(true);

      // Historical superseded row pointing to deleted 'ch-deleted' must not jam confirming new fact in ['ch-1','ch-2','ch-3']
      const oldDel = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:b',
        subjectName: '乙',
        predicate: 'city',
        factKind: 'state',
        value: '旧城',
        validFromChapterId: 'ch-deleted',
        chapterOrder: ['ch-deleted', ...order],
      });
      confirmTemporalFact(db, {
        factId: oldDel.factId,
        projectId,
        chapterOrder: ['ch-deleted', ...order],
      });
      const mid = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:b',
        subjectName: '乙',
        predicate: 'city',
        factKind: 'state',
        value: '新城',
        validFromChapterId: 'ch-1',
        chapterOrder: ['ch-deleted', ...order],
      });
      confirmTemporalFact(db, {
        factId: mid.factId,
        projectId,
        chapterOrder: ['ch-deleted', ...order],
      });
      // Now 'ch-deleted' is removed from chapterOrder; confirming ch-2 must still succeed!
      const nextF = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:b',
        subjectName: '乙',
        predicate: 'city',
        factKind: 'state',
        value: '都城',
        validFromChapterId: 'ch-2',
        sourceQuote: '乙踏入都城北门',
        chapterOrder: order,
      });
      expect(
        confirmTemporalFact(db, { factId: nextF.factId, projectId, chapterOrder: order }).confirmed,
      ).toBe(true);
      expect(
        setTemporalFactLock(db, nextF.factId, true, Date.now(), { projectId: otherProj }),
      ).toBe(false);
      expect(verifyTemporalFactSourceQuoteStale(nextF, '雨夜里，乙踏入都城北门。').stale).toBe(
        false,
      );
      expect(verifyTemporalFactSourceQuoteStale(nextF, '这一段被作者重写了。')).toEqual({
        stale: true,
        reason: 'quote-not-found',
      });

      // 3. POV ledger chapterOrder stamping, confirm/reject events + projectId scoping + claim .trim()
      const ke = recordPovKnowledgeEvent(db, {
        projectId,
        characterId: 'c_trim',
        characterName: '测试角色',
        knowledgeKey: 'secret_k',
        statement: '秘密内容',
        verb: 'discovered',
        sourceChapterId: 'ch-1',
        chapterOrder: order,
      });
      expect(confirmPovKnowledgeEvent(db, ke.eventId, Date.now(), { projectId: otherProj })).toBe(
        false,
      );
      expect(
        confirmPovKnowledgeEvent(db, ke.eventId, Date.now(), { projectId, chapterOrder: order }),
      ).toBe(true);
      const keRej = recordPovKnowledgeEvent(db, {
        projectId,
        characterId: 'c_trim',
        characterName: '测试角色',
        knowledgeKey: 'secret_rej',
        statement: '废弃认知',
        verb: 'inferred',
        sourceChapterId: 'ch-1',
        chapterOrder: order,
      });
      expect(
        rejectPovKnowledgeEvent(db, keRej.eventId, Date.now(), { projectId, chapterOrder: order }),
      ).toBe(true);
      const povEvents = replayLedgerEvents(db, { projectId, entityKind: 'knowledge_event' });
      expect(
        povEvents.some((e) => e.opType === 'knowledge_event.confirm' && e.chapterOrder === 0),
      ).toBe(true);
      expect(povEvents.some((e) => e.opType === 'knowledge_event.reject')).toBe(true);

      const projected = projectCharacterKnowledgeAtHorizon(db, {
        projectId,
        chapterOrder: order,
        atChapterId: 'ch-2',
      });
      const trimAudit = auditPovOmniscientLeaks(
        '正文包含关键句。',
        [
          {
            characterId: ' c_trim ',
            characterName: '测试角色',
            knowledgeKey: ' secret_k ',
            quote: '关键句',
          },
        ],
        projected,
      );
      expect(trimAudit.ok).toBe(true);

      // 4. Foreshadow extended lockedFields & anti-spoiler masking BEFORE statuses filter
      upsertForeshadowItem(db, {
        projectId,
        itemId: 'fs_lock_ext',
        kind: 'info_gap',
        title: '扩展锁测试',
        plantedChapter: 'ch-1',
        plantedChapterOrder: 1,
        holderCharacter: '林晚',
        secretFromCharacters: ['沈砚'],
        volumeId: 'vol-1',
        ratingScope: 'general',
        lockedFields: ['plantedChapter', 'holderCharacter', 'kind', 'volumeId', 'ratingScope'],
      });
      const aiExt = upsertForeshadowItem(db, {
        projectId,
        itemId: 'fs_lock_ext',
        kind: 'mystery',
        title: '扩展锁测试',
        plantedChapterOrder: 9,
        secretFromCharacters: ['路人'],
        volumeId: 'vol-9',
        ratingScope: 'adult_only',
        actor: 'ai',
      });
      expect(aiExt.blockedLockedFields.sort()).toEqual([
        'kind',
        'plantedChapterOrder',
        'ratingScope',
        'secretFromCharacters',
        'volumeId',
      ]);
      expect(aiExt.record.plantedChapterOrder).toBe(1);
      expect(aiExt.record.ratingScope).toBe('general');

      expect(
        resolveForeshadowItem(db, {
          itemId: 'fs_lock_ext',
          projectId: otherProj,
          resolvedChapter: 'ch-3',
          resolvedChapterOrder: 3,
        }),
      ).toBeNull();
      resolveForeshadowItem(db, {
        itemId: 'fs_lock_ext',
        projectId,
        resolvedChapter: 'ch-3',
        resolvedChapterOrder: 3,
      });
      // At horizon=2 with statuses=['planted'], future-resolved item MUST still appear after masking!
      const openAt2 = listForeshadowItems(db, {
        projectId,
        chapterTimeHorizon: 2,
        statuses: ['planted'],
      });
      expect(openAt2.some((i) => i.itemId === 'fs_lock_ext' && i.status === 'planted')).toBe(true);

      // 5. volumeRetrospective persistScope fail-closed + 1-based alignment + corrupt JSON guard
      const genRetroOnAdultTrack = buildVolumeRetrospective(db, {
        projectId,
        volumeId: 'vol-general-on-adult',
        volumeIndex: 1,
        startChapterOrder: 1,
        endChapterOrder: 2,
        chapterOrder: order,
        targetTrack: 'dual_track_adult',
        ratingScope: 'general',
      });
      expect(genRetroOnAdultTrack.ratingScope).toBe('general');

      const failClosedGeneral = buildVolumeRetrospective(db, {
        projectId,
        volumeId: 'vol-fail-closed',
        volumeIndex: 2,
        startChapterOrder: 1,
        endChapterOrder: 2,
        chapterOrder: order,
        targetTrack: 'all_ages',
        ratingScope: 'adult_only',
      });
      expect(failClosedGeneral.ratingScope).toBe('general');

      // Corrupt payload_json must safely return null instead of throwing
      db.prepare(
        'UPDATE project_volume_retrospectives SET payload_json = ? WHERE retro_id = ?',
      ).run('{broken json', failClosedGeneral.retroId);
      expect(
        loadNextVolumeOpeningContext(db, {
          projectId,
          nextVolumeIndex: 3,
          targetTrack: 'all_ages',
        }),
      ).toBeNull();
    });

    it('Micro P1-4: confirming a baseline temporal fact (validFromChapterId=null) retires prior baseline without resurrecting [-1, Infinity), while preserving chapter truncation of baseline history', () => {
      const db = openProjectSqliteDatabase(projectDir);
      const order = ['ch-1', 'ch-2', 'ch-3'];

      // 1. Confirm initial baseline fact b1 (validFrom=null -> [-1, Infinity))
      const b1 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:hero',
        subjectName: '主角',
        predicate: 'faction',
        factKind: 'state',
        value: '无门派',
        validFromChapterId: null,
        nowMs: 1000,
      });
      expect(
        confirmTemporalFact(db, { factId: b1.factId, projectId, chapterOrder: order, nowMs: 1001 })
          .confirmed,
      ).toBe(true);

      // 2. Replace with new baseline fact b2 (validFrom=null): b1 MUST be retired ('rejected'), NOT left 'superseded' with valid_to=NULL
      const b2 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:hero',
        subjectName: '主角',
        predicate: 'faction',
        factKind: 'state',
        value: '青云宗外门',
        validFromChapterId: null,
        nowMs: 2000,
      });
      const c2 = confirmTemporalFact(db, {
        factId: b2.factId,
        projectId,
        chapterOrder: order,
        nowMs: 2001,
      });
      expect(c2.confirmed).toBe(true);
      expect(c2.status).toBe('confirmed');
      expect(c2.supersededFactIds).toEqual([b1.factId]);

      const b1Row = db
        .prepare('SELECT status, valid_to_chapter_id FROM project_temporal_facts WHERE fact_id = ?')
        .get(b1.factId) as {
        status: string;
        valid_to_chapter_id: string | null;
      };
      expect(b1Row.status).toBe('rejected');
      for (const ch of order) {
        expect(
          queryTemporalFactsAtChapter(db, {
            projectId,
            chapterOrder: order,
            atChapterId: ch,
            subjectKey: 'char:hero',
            predicate: 'faction',
          }).map((f) => f.value),
        ).toEqual(['青云宗外门']);
      }

      // 3. Ordinary chapter fact at ch-2 truncates baseline b2 to [-1, ch-2) ('superseded'), preserving historical query at ch-1
      const fCh2 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:hero',
        subjectName: '主角',
        predicate: 'faction',
        factKind: 'state',
        value: '青云宗内门',
        validFromChapterId: 'ch-2',
        nowMs: 3000,
      });
      const cCh2 = confirmTemporalFact(db, {
        factId: fCh2.factId,
        projectId,
        chapterOrder: order,
        nowMs: 3001,
      });
      expect(cCh2.confirmed).toBe(true);
      expect(cCh2.supersededFactIds).toEqual([b2.factId]);

      const b2RowAfterCh2 = db
        .prepare('SELECT status, valid_to_chapter_id FROM project_temporal_facts WHERE fact_id = ?')
        .get(b2.factId) as {
        status: string;
        valid_to_chapter_id: string | null;
      };
      expect(b2RowAfterCh2).toEqual({ status: 'superseded', valid_to_chapter_id: 'ch-2' });
      expect(
        queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: order,
          atChapterId: 'ch-1',
          subjectKey: 'char:hero',
          predicate: 'faction',
        }).map((f) => f.value),
      ).toEqual(['青云宗外门']);
      expect(
        queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: order,
          atChapterId: 'ch-2',
          subjectKey: 'char:hero',
          predicate: 'faction',
        }).map((f) => f.value),
      ).toEqual(['青云宗内门']);

      // 4. Confirming another baseline b3 (validFrom=null) bounds b3 to [null, ch-2) and retires bounded b2 ('rejected') without resurrecting b2
      const b3 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:hero',
        subjectName: '主角',
        predicate: 'faction',
        factKind: 'state',
        value: '散修出身',
        validFromChapterId: null,
        nowMs: 4000,
      });
      const c3 = confirmTemporalFact(db, {
        factId: b3.factId,
        projectId,
        chapterOrder: order,
        nowMs: 4001,
      });
      expect(c3.confirmed).toBe(true);
      expect(c3.status).toBe('superseded');
      expect(c3.validToChapterId).toBe('ch-2');
      expect(c3.supersededFactIds).toEqual([b2.factId]);

      expect(
        queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: order,
          atChapterId: 'ch-1',
          subjectKey: 'char:hero',
          predicate: 'faction',
        }).map((f) => f.value),
      ).toEqual(['散修出身']);
      expect(
        queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: order,
          atChapterId: 'ch-2',
          subjectKey: 'char:hero',
          predicate: 'faction',
        }).map((f) => f.value),
      ).toEqual(['青云宗内门']);
      expect(
        queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: order,
          atChapterId: 'ch-3',
          subjectKey: 'char:hero',
          predicate: 'faction',
        }).map((f) => f.value),
      ).toEqual(['青云宗内门']);

      // 5. Locked baseline still blocks replacement with locked-conflict
      setTemporalFactLock(db, b3.factId, true, 4002, { projectId });
      const b4 = proposeTemporalFactCandidate(db, {
        projectId,
        subjectKey: 'char:hero',
        subjectName: '主角',
        predicate: 'faction',
        factKind: 'state',
        value: '被锁覆盖',
        validFromChapterId: null,
        nowMs: 5000,
      });
      const c4 = confirmTemporalFact(db, {
        factId: b4.factId,
        projectId,
        chapterOrder: order,
        nowMs: 5001,
      });
      expect(c4.confirmed).toBe(false);
      expect(c4.reason).toBe('locked-conflict');
    });
  },
);
