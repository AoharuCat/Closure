import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { buildNativeReadContext } from '@closure/shared-contracts';
import { initSdkNwmGenerationSchema } from '@closure/storage-engine/graphRag/generationRepository';
import { SdkNwmGenerations } from '../main/graphRag/generation';

const hashJson = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

describe('SDK-NWM superset dual-track fail-closed isolation', () => {
  it('refuses adult-track and legacy superset generations for public-track scope and only acquires matching track', async () => {
    const metaDb = new Database(':memory:');
    try {
      initSdkNwmGenerationSchema(metaDb);
      const episodes = [
        { id: 'ep-1', index: 1 },
        { id: 'ep-2', index: 2 },
      ];
      const chapters = [
        { id: 'ch-1', sort_order: 0 },
        { id: 'ch-2', sort_order: 1 },
      ];
      const whole = buildNativeReadContext({
        selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
        projectPath: 'C:/tmp/dual-book',
        workId: 'work-dual',
        sessionId: 's-w',
        originalRequestId: 'r-w',
        targetEpisodeId: 'ep-1',
        episodeOutlines: episodes,
        novelChapters: chapters,
        characterCardIds: [],
        storyTimeEndByEpisode: [],
        provenance: { source: 'manual-chapter', manualActionId: 'plan' },
        hash: hashJson,
      });
      const target = buildNativeReadContext({
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
        projectPath: 'C:/tmp/dual-book',
        workId: 'work-dual',
        sessionId: 's-t',
        originalRequestId: 'r-t',
        targetEpisodeId: 'ep-1',
        episodeOutlines: episodes,
        novelChapters: chapters,
        characterCardIds: [],
        storyTimeEndByEpisode: [],
        provenance: { source: 'manual-chapter', manualActionId: 'ch1' },
        hash: hashJson,
      });
      if (!whole.ok || !target.ok) throw new Error('expected valid read contexts');

      const src = {
        work: { namespace: 'project' as const, registryId: '00042', workId: 'work-dual' },
        domain: 'chapter-file' as const,
        sourceId: 'ch-1',
        clock: 'chapter-file-sha' as const,
        revision: 'a'.repeat(64),
        contentHash: 'a'.repeat(64),
      };
      const seedActive = (id: string, scopeCh: string, extraCtx: Record<string, unknown>) => {
        const sk = scopeCh.repeat(64);
        const vk = 'b'.repeat(64);
        const payload = {
          version: 1,
          projectId: '00042',
          workId: 'work-dual',
          branchId: 'branch-1',
          scopeKey: sk,
          viewKey: vk,
          basis: {
            qualification: {
              context: {
                projectPath: whole.context.projectPath,
                workId: whole.context.workId,
                target: whole.context.target,
                presentationOrder: whole.context.presentationOrder,
                h: whole.context.h,
                t: whole.context.t,
                pov: whole.context.pov,
                ...extraCtx,
              },
            },
          },
          sources: [src],
          recipes: { extraction: 'ex-1', embedding: 'em-1' },
          projection: {
            chunks: [{ id: 'ch-1', text: '正文章节', source: src, span: { start: 0, end: 4 } }],
            entities: [],
            relations: [],
          },
          projectionSha256: 'd'.repeat(64),
          binding: {
            projectId: '00042',
            viewId: vk,
            generationId: id,
            sourceSetSha256: 'e'.repeat(64),
            extractionRecipeId: 'ex-1',
            embeddingRecipeId: 'em-1',
          },
        };
        metaDb
          .prepare(
            "INSERT INTO closure_sdk_nwm_generation (id,project_id,work_id,branch_id,scope_key,view_key,operation_id,epoch,revision,state,effect,payload_json,graph_name,created_at,updated_at) VALUES (?,?,?,?,?,?,?,1,1,'active','built',?,?,100,100)",
          )
          .run(
            id,
            '00042',
            'work-dual',
            'branch-1',
            sk,
            vk,
            `op-${id}`,
            JSON.stringify(payload),
            `sdk_nwm_${id}`,
          );
        metaDb
          .prepare(
            'INSERT INTO closure_sdk_nwm_scope (project_id,work_id,branch_id,scope_key,epoch,active_id,desired_id) VALUES (?,?,?,?,1,?,NULL)',
          )
          .run('00042', 'work-dual', 'branch-1', sk, id);
      };

      seedActive('adult_sup', '1', { ratingTrack: 'dual_track_adult', allowAdult: true });
      seedActive('legacy_sup', '2', {});

      const gens = new SdkNwmGenerations({
        db: metaDb,
        runtime: { execute: vi.fn() },
        leaseOwnerId: 'owner-dual',
        projectId: '00042',
      });
      const publicScope = {
        projectId: '00042',
        context: target.context,
        effectiveRatingTrack: { track: 'dual_track_public', allowAdult: false, reason: 'test' },
        proofs: new Map([['ch-1', { entryId: 'ch-1', sourceRef: src, charStart: 0, charEnd: 4 }]]),
        revalidate: vi.fn(async () => undefined),
        assertSourcesCurrent: vi.fn(),
        host: { abort: new AbortController().signal },
      } as never;
      const preparedCapture = {
        projectId: '00042',
        workId: 'work-dual',
        branchId: 'branch-1',
        scopeKey: '9'.repeat(64),
        sourceSetSha256: 'e'.repeat(64),
        basis: {},
        sources: [src],
        chunks: [],
        gaps: [],
        assertCurrent: vi.fn(),
      };

      // Public-track scope MUST refuse both adult_sup and legacy_sup (fail-closed).
      const refused = await gens.acquireCompatibleSuperset({
        scope: publicScope,
        branchId: 'branch-1',
        recipes: { extraction: 'ex-1', embedding: 'em-1' },
        preparedCapture,
      });
      expect(refused.state).toBe('index-required');

      // Explicit public-track superset is accepted cleanly.
      seedActive('public_sup', '3', { ratingTrack: 'dual_track_public', allowAdult: false });
      const accepted = await gens.acquireCompatibleSuperset({
        scope: publicScope,
        branchId: 'branch-1',
        recipes: { extraction: 'ex-1', embedding: 'em-1' },
        preparedCapture,
      });
      expect(accepted.state).toBe('ready');
      if (accepted.state === 'ready') {
        expect(accepted.lease.generationId).toBe('public_sup');
        accepted.lease.release();
      }
    } finally {
      metaDb.close();
    }
  });
});
