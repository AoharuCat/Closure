import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeAllDbs, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
} from '@closure/storage-engine/db/projectDatabase';
import { closeAllHindsightDbs } from '@closure/storage-engine/runtime/hindsight/store';
import { cleanChapterDerivedStateInProjectSqlite } from '../../main/ipc/safeDeleteSqliteCleanup';
import { DerivedIndexBus } from '../../main/db/derivedIndexBus';
import { createDepictionExposurePortImpl } from '../../main/runtime/depictionExposurePortImpl';
import {
  buildOpeningArenaAuthorialGuardrailBlock,
  retainOpeningArenaTasteFeedbackBestEffort,
} from '../../main/runtime/openingArenaAuthorialHelper';
import {
  INLINE_AI_AUTHORIAL_MAX_CHARS,
  formatInlineAiAuthorialBudgetBlock,
} from '../../../ui/src/features/editor/inlineAiAuthorialBudget';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

describe.skipIf(!sqliteUsable)(
  'Wave 2 shell entries: exposure port, cleanup, arena & inline AI budget',
  () => {
    let tmpRoot: string;
    let projectDir: string;

    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w2-shell-'));
      projectDir = path.join(tmpRoot, 'novel-042');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      writeFileSync(
        path.join(projectDir, 'project.yaml'),
        [
          'meta:',
          '  id: "00042"',
          '  name: "Authorial Test"',
          '  type: novel',
          '  version: 1',
          '  created_at: "2026-01-01T00:00:00.000Z"',
          '  updated_at: "2026-01-01T00:00:00.000Z"',
          'novel:',
          '  chapters:',
          '    - id: ch-001',
          '      title: "第一章"',
          '      sort_order: 0',
          '    - id: ch-002',
          '      title: "第二章"',
          '      sort_order: 1',
          'storyboard: {}',
          'creative_brief:',
          '  rawRequirement: "Test"',
          '  taboos:',
          '    - "强行降智原谅"',
          '  author_taste_profile:',
          '    writingOrientation: living_human_default',
          '    originDrive: "冷峻反差与真实代价"',
          '    obsessions:',
          '      - id: obs-coat',
          '        kind: sensory_object_gaze',
          '        title: "雨夜黑大衣"',
          '        motive: "克制情绪"',
          '        cadence: signature_constant',
          '        confidence: author_confirmed',
          '        ratingScope: general',
          '        anchorKeywords: ["黑色大衣"]',
          '      - id: obs-adult',
          '        kind: relationship_afterglow',
          '        title: "成人私密锚点"',
          '        motive: "仅成人轨可见"',
          '        cadence: opportunistic_treat',
          '        confidence: author_confirmed',
          '        ratingScope: adult_only',
          'asset_cards:',
          '  - id: char-lin',
          '    type: character',
          '    name: 林砚',
          '    characterTier: C',
          '    basics:',
          '      aliases: ["阿砚"]',
          '    appearance:',
          '      visualSignature: 黑色大衣',
          '  - id: prop-ring',
          '    type: prop',
          '    name: 青铜戒',
          '    summary: 不该被当作外貌词的摘要',
          '    appearance: 裂纹青铜环',
          '',
        ].join('\n'),
        'utf8',
      );
    });

    afterEach(() => {
      closeAllHindsightDbs();
      closeAllDbs();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('deletes chapter exposures and marks spanning macro reviews stale while preserving highlights', () => {
      const db = openProjectSqliteDatabase(projectDir);
      db.prepare(
        `INSERT INTO project_depiction_exposure (
         project_id, chapter_id, entity_id, facet_id, facet_kind, excerpt, source_content_hash, rating_scope, updated_at_ms
       ) VALUES ('00042', 'ch-001', 'char-lin', 'f1', 'visualSignature', '林砚穿着黑色大衣', 'h1', 'general', 1)`,
      ).run();
      db.prepare(
        `INSERT INTO project_macro_reviews (
         review_id, project_id, scope_level, target_id, milestone_included, start_chapter_order,
         end_chapter_order, chapter_set_sha256, rating_scope, status, stale, author_highlights_json,
         approved_mandates_json, created_at_ms, updated_at_ms
       ) VALUES ('mr-1', '00042', 'volume', 'vol-1', 0, 1, 10, 'sha', 'general', 'completed', 0, '["keep-hl"]', '["keep-m"]', 1, 1)`,
      ).run();

      cleanChapterDerivedStateInProjectSqlite(projectDir, 'ch-001', []);

      const remaining = db
        .prepare('SELECT COUNT(*) AS n FROM project_depiction_exposure WHERE chapter_id = ?')
        .get('ch-001') as { n: number };
      expect(remaining.n).toBe(0);

      const review = db
        .prepare(
          'SELECT stale, stale_reason, author_highlights_json, approved_mandates_json FROM project_macro_reviews WHERE review_id = ?',
        )
        .get('mr-1') as {
        stale: number;
        stale_reason: string;
        author_highlights_json: string;
        approved_mandates_json: string;
      };
      expect(review.stale).toBe(1);
      expect(review.stale_reason).toBe('chapter_deleted');
      expect(review.author_highlights_json).toBe('["keep-hl"]');
      expect(review.approved_mandates_json).toBe('["keep-m"]');
    });

    it('enforces 00000 sandbox zero-write on DepictionExposurePort and local-only/degraded fallback on scan', async () => {
      const port = createDepictionExposurePortImpl();
      const sandboxDir = path.join(tmpRoot, '00000');
      mkdirSync(sandboxDir, { recursive: true });
      await port.recordChapterExposures?.({
        projectDir: sandboxDir,
        chapterId: 'ch-001',
        content: '林砚穿着黑色大衣。',
        ratingScope: 'general',
      });
      expect(existsSync(path.join(sandboxDir, '.closure'))).toBe(false);

      await port.recordChapterExposures?.({
        projectDir,
        chapterId: 'ch-001',
        content: '林砚穿着黑色大衣走进雨夜。',
        ratingScope: 'general',
      });
      const ctx = await port.queryChapterExposureContext({
        projectDir,
        chapterId: 'ch-002',
        onStageEntityIds: ['char-lin'],
        ratingScope: 'general',
        povKind: 'author',
      });
      expect(
        ctx.entries.some(
          (e: { entityId: string; state: string }) =>
            e.entityId === 'char-lin' && e.state === 'fresh',
        ),
      ).toBe(true);
      expect(ctx.indulgenceRecentHits['obs-coat']).toEqual([1]);

      // Non-'author' POV strips indulgenceRecentHits
      const readerCtx = await port.queryChapterExposureContext({
        projectDir,
        chapterId: 'ch-002',
        onStageEntityIds: ['char-lin'],
        ratingScope: 'general',
        povKind: 'reader',
      });
      expect(readerCtx.indulgenceRecentHits).toEqual({});

      // No published local-free embedding owner => degrades cleanly to n-gram (no remote paid call)
      const scan = await port.scanPostWriteSimilarity({
        projectDir,
        chapterId: 'ch-002',
        draftText: '林砚穿着黑色大衣走进雨夜。',
        onStageEntityIds: ['char-lin'],
        ratingScope: 'general',
      });
      expect(scan.semanticChannelDegraded).toBe(true);
      expect(scan.topPairs.length).toBeGreaterThan(0);

      // Verify card schema paths: basics.aliases, characterTier:'C' -> minor, prop.appearance (never summary)
      const { loadProjectEntitiesAndIndulgencesForExposure } = await import(
        '../../main/db/derivedIndexExposureHelper'
      );
      const loaded = loadProjectEntitiesAndIndulgencesForExposure(projectDir, false);
      const lin = loaded.entities.find((e) => e.entityId === 'char-lin');
      const ring = loaded.entities.find((e) => e.entityId === 'prop-ring');
      expect(lin?.aliases).toEqual(['阿砚']);
      expect(loaded.minorEntityIds).toContain('char-lin');
      expect(ring?.propAppearance).toBe('裂纹青铜环');

      closeProjectSqliteDatabase(projectDir);
    });

    it('filters OpeningArena guardrails and inlineAiAuthorialBudget by rating track, POV, and <=350-char cap', () => {
      const generalArena = buildOpeningArenaAuthorialGuardrailBlock({
        projectPath: projectDir,
        effectiveRatingTrack: 'all_ages',
      });
      expect(generalArena).toContain('雨夜黑大衣');
      expect(generalArena).toContain('强行降智原谅');
      expect(generalArena).not.toContain('成人私密锚点');

      const sandboxDir = path.join(tmpRoot, '00000');
      mkdirSync(sandboxDir, { recursive: true });
      retainOpeningArenaTasteFeedbackBestEffort({
        projectPath: sandboxDir,
        drawSessionId: 'draw_sandbox_1',
        mode: 'opening',
        critique: '更克制一点',
        effectiveRatingTrack: 'all_ages',
      });
      expect(existsSync(path.join(sandboxDir, '.closure'))).toBe(false);

      const longProfile = {
        writingOrientation: 'expressive' as const,
        obsessions: Array.from({ length: 10 }, (_, i) => ({
          id: `o${i}`,
          kind: 'custom',
          title: `非常长的核心偏爱标签${i}_ABCDEFGHIJKLMN`,
          motive: 'x',
          cadence: 'signature_constant' as const,
          confidence: 'author_confirmed' as const,
          ratingScope: i === 0 ? ('adult_only' as const) : ('general' as const),
        })),
        structuredTaboos: [
          {
            id: 't1',
            title: '成人雷区不可泄漏',
            description: 'secret',
            ratingScope: 'adult_only' as const,
            enforcement: 'hard_on_endorsement' as const,
          },
          {
            id: 't2',
            title: '强行洗白',
            description: 'desc',
            ratingScope: 'general' as const,
            enforcement: 'hard_on_endorsement' as const,
          },
        ],
      };
      const inlineBlock = formatInlineAiAuthorialBudgetBlock({
        authorTasteProfile: longProfile,
        legacyTaboos: ['绝不圣母'],
        authorPulse: 'obsessed',
        authorImpulseNote: '慢镜头雨夜停留，把光影写到极致不要赶剧情',
        allowAdult: false,
        povKind: 'author',
      });
      expect(inlineBlock.length).toBeLessThanOrEqual(INLINE_AI_AUTHORIAL_MAX_CHARS);
      expect(inlineBlock).not.toContain('成人雷区不可泄漏');
      expect(inlineBlock).not.toContain('非常长的核心偏爱标签0');
      expect(inlineBlock).toContain('核心偏爱发狠写');
      expect(
        formatInlineAiAuthorialBudgetBlock({
          authorTasteProfile: longProfile,
          authorPulse: 'obsessed',
          allowAdult: true,
          povKind: 'reader',
        }),
      ).toBe('');
    });

    it('refreshes depiction exposure on chapter/canon-cards changes, lazily backfills legacy chapters, and flags spanning macro reviews stale', async () => {
      writeFileSync(
        path.join(projectDir, 'project.yaml'),
        [
          'meta:',
          '  id: "00042"',
          '  name: "Test Novel"',
          '  type: novel',
          '  version: 1',
          '  created_at: "2026-01-01T00:00:00.000Z"',
          '  updated_at: "2026-01-01T00:00:00.000Z"',
          'novel:',
          '  chapters:',
          '    - id: ch-001',
          '      title: "第一章"',
          '      sort_order: 0',
          '    - id: ch-002',
          '      title: "第二章"',
          '      sort_order: 1',
          'storyboard: {}',
          'asset_cards:',
          '  - id: char-lin',
          '    type: character',
          '    name: 林砚',
          '    appearance:',
          '      visualSignature: 黑色大衣',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch-001.md'),
        '# 第一章\n\n林砚穿着黑色大衣推门而入。\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch-002.md'),
        '# 第二章\n\n林砚的黑色大衣在雨里滴水。\n',
        'utf8',
      );

      const db = openProjectSqliteDatabase(projectDir);
      db.prepare(
        `INSERT INTO project_macro_reviews (
           review_id, project_id, scope_level, target_id, milestone_included, start_chapter_order,
           end_chapter_order, chapter_set_sha256, rating_scope, status, stale, author_highlights_json,
           created_at_ms, updated_at_ms
         ) VALUES
           ('mr-1', '00042', 'unit', 'u-1', 0, 1, 10, 'sha1', 'general', 'completed', 0, '["hl-1"]', 1, 1),
           ('mr-2', '00042', 'unit', 'u-2', 0, 11, 20, 'sha2', 'general', 'completed', 0, '["hl-2"]', 1, 1)`,
      ).run();

      const bus = new DerivedIndexBus({ batchWindowMs: 20 });
      try {
        bus.publish({
          projectDir,
          projectId: '00042',
          scope: 'chapters',
          targets: ['fts5', 'derived-chunks'],
          chapterIds: ['ch-001'],
          fileRelPaths: ['chapters/ch-001.md', 'canon/cards.yaml'],
          revision: 'exp-1',
        });
        await bus.waitForIdle(projectDir);

        const expRows = db
          .prepare(
            'SELECT chapter_id, entity_id FROM project_depiction_exposure ORDER BY chapter_id ASC',
          )
          .all() as Array<{ chapter_id: string; entity_id: string }>;
        expect(expRows).toEqual([
          { chapter_id: 'ch-001', entity_id: 'char-lin' },
          { chapter_id: 'ch-002', entity_id: 'char-lin' },
        ]);

        const mr = db
          .prepare(
            'SELECT stale, stale_reason, author_highlights_json FROM project_macro_reviews WHERE review_id = ?',
          )
          .get('mr-1') as { stale: number; stale_reason: string; author_highlights_json: string };
        expect(mr.stale).toBe(1);
        expect(mr.stale_reason).toBe('canon_cards_updated');
        expect(mr.author_highlights_json).toBe('["hl-1"]');
        const mr2 = db
          .prepare('SELECT stale FROM project_macro_reviews WHERE review_id = ?')
          .get('mr-2') as { stale: number };
        expect(mr2.stale).toBe(0);
      } finally {
        await bus.dispose();
      }
    });

    it('converges lazy exposure backfill to 0 on >20 pure-dialogue chapters via __scanned__ sentinel rows', async () => {
      const chYaml = Array.from({ length: 24 }, (_, i) => {
        const id = `ch-${String(i + 1).padStart(2, '0')}`;
        writeFileSync(
          path.join(projectDir, 'chapters', `${id}.md`),
          `# 第${i + 1}章\n\n「你来了。」「嗯。」\n`,
          'utf8',
        );
        return `    - id: ${id}\n      title: "第${i + 1}章"\n      sort_order: ${i + 1}`;
      }).join('\n');
      writeFileSync(
        path.join(projectDir, 'project.yaml'),
        `meta:\n  id: "00042"\n  name: "Dialogue Only"\n  type: novel\n  version: 1\n  created_at: "2026-01-01T00:00:00.000Z"\n  updated_at: "2026-01-01T00:00:00.000Z"\nnovel:\n  chapters:\n${chYaml}\nstoryboard: {}\nasset_cards: []\n`,
        'utf8',
      );
      const db = openProjectSqliteDatabase(projectDir);
      const bus = new DerivedIndexBus({ batchWindowMs: 15 });
      try {
        bus.publish({
          projectDir,
          projectId: '00042',
          scope: 'chapters',
          targets: ['fts5', 'derived-chunks'],
          chapterIds: ['ch-01'],
          revision: 'dlg-1',
        });
        await bus.waitForIdle(projectDir);
        // Second cycle finishes remaining 4 chapters instead of looping forever.
        await new Promise((r) => setTimeout(r, 80));
        await bus.waitForIdle(projectDir);

        const scanned = db
          .prepare(
            "SELECT COUNT(DISTINCT chapter_id) AS n FROM project_depiction_exposure WHERE project_id = '00042' AND entity_id = '__scanned__'",
          )
          .get() as { n: number };
        expect(scanned.n).toBe(24);
        expect(bus.getCoalescingMetrics(projectDir).executedBatches).toBeLessThanOrEqual(4);
      } finally {
        await bus.dispose();
      }
    });
  },
);
