import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  qualifyWriterEntries,
  hasCurrentVectorProjection,
  vectorIntegrationAvailable,
  vectorIntegrationDescriptor,
  VECTOR_POLICIES,
} from '../db/vectorIntegration';
import {
  isEmbeddingSweepInflight,
  startBackgroundEmbeddingSweep,
} from '@closure/storage-engine/db/embeddingSweepGate';
import {
  resetAutoBackfillCooldown,
  schedulePendingIndexAutoBackfill,
} from '../db/embeddingAutoBackfill';
import { rebuildProjectVectorSources } from '../db/vectorRebuild';
/**
 * Closure KB index management IPC (Story 2.7 B段, design §3 B1). Mirrors
 * `closureCraftIpc.ts` (模式 A 错误处理) for the two story-2.7 management
 * channels consumed by the「知识库索引」settings page:
 *
 * - `closure:index-status`: read-only derived-index counters. craft (global) +
 *   the current project's story (project_assets `source_kind='asset_card'` +
 *   asset_cards `source_kind='setting_card'` + setting_md `source_kind='setting_md'`
 *   , Story 2.3 long-form prose + chapter `source_kind='chapter'` body chunks +
 *   chapter_summary `source_kind='chapter_summary'`, Story 8.3) counts, with
 *   pending_embed + model provenance. NEVER
 *   throws (mirror closureCraftIpc): a db error / missing table returns zero
 *   counts + a log so the settings page always renders.
 * - `closure:rebuild-story-index`: manual full rebuild of the current project's
 *   story derived index — `reindexAll(projectId)` (project_assets) +
 *   `reindexAssetCards(projectPath, {force:true})` (asset_cards) +
 *   `reindexAllSettingMd(projectPath, {force:true})` (long-form setting prose,
 *   Story 2.3) + `rebuildChapterChunks(projectId, projectPath, {force:true})`
 *   (chapter body chunks) + per-episode `reindexChapterSummaryEntry`
 *   (chapter_summary rows; Story 8.3 E1 — the entry_vec structure/dim DROP
 *   recovery surface now covers all five story source kinds). Complementary
 *   to the watcher + the model-swap sweep (reindexAllForChangedModel).
 *   Returns a typed `StoryRebuildResult`; the no-embedding-model /
 *   no-project-path states are expected user conditions reported as
 *   `{ ok:false, error }` rather than thrown IPC rejections (模式 A —
 *   ipc-handlers spec).
 *
 * 范式判据 (ADR-3): counting + rebuild orchestration = pure code (SQL / embed
 * call wiring), NOT semantic judgment. The craft rebuild IPC (`closure:rebuild-
 * craft-kb`, registered in closureCraftIpc) is the orphan 2.1 finally gets a UI
 * button for — the page calls `rebuildCraftKb()` directly via preload, no new
 * handler here.
 */
import type { IndexStatus, StoryRebuildResult } from '@closure/shared-contracts';
import { isVectorArmDegraded } from '@closure/shared-contracts/server';
import { createDomainActionRegistrar } from '../security/domainAction';
import {
  assertNotShowcaseSandboxBilling,
  assertSenderBoundToProject,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

import { ASSET_CARD_SOURCE_KIND } from '../db/assetCardsIndexer';
import { SETTING_MD_SOURCE_KIND } from '../db/settingMdIndexer';
import { CHAPTER_SOURCE_KIND } from '../db/chapterChunkIndexer';
import { CHAPTER_SUMMARY_SOURCE_KIND } from '../db/chapterSummaryIndexer';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { getDb } from '@closure/storage-engine/db';
import { getLogger } from '@closure/shell-core/logger';

/**
 * `source_kind` for OrisonSpace file assets (project_assets rows). This is the
 * `closure_entry.source_kind` schema DEFAULT (db/index.ts `CREATE TABLE`), kept
 * as a named const here so the index-status `projectAssets` vs `assetCards` split
 * reads as data, not magic strings. The asset_cards counterpart
 * (`'setting_card'`) is imported from assetCardsIndexer (single source of truth).
 */
const PROJECT_ASSET_SOURCE_KIND = 'asset_card';

/** Count + pending + model-provenance for one derived-index face. Mirror the
 *  craft / story three-tuple. pending = rows with `content_hash IS NULL` (FTS
 *  indexed, vector pending — offline / no-model / failed-embed degradation). */
type FaceStatus = { count: number; pending: number; model: string | null };

/**
 * Best-effort row counter. `whereBody` is the WHERE clause body (without the
 * keyword); pass `'1=1'` for an unfiltered face (craft). `params` bind the
 * body's placeholders. Any db error (table missing on a fresh install, db
 * unavailable) → zero counts + log so the settings page always renders (never
 * throws — mirror closureCraftIpc).
 */
async function readFaceStatus(
  table: string,
  whereBody: string,
  params: unknown[],
): Promise<FaceStatus> {
  try {
    const db = getDb();
    const countRow = db
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${whereBody}`)
      .get(...params) as { n: number } | undefined;
    const lane = table === 'closure_entry' ? 'entry' : 'craft';
    const idColumn = lane === 'entry' ? 'entry_id' : 'craft_id';
    const entries = db
      .prepare(
        `SELECT ${idColumn} AS id,source_kind,content_hash,${lane === 'entry' ? 'entry_type' : 'NULL AS entry_type'} FROM ${table} WHERE ${whereBody}`,
      )
      .all(...params) as Array<{
      id: string;
      source_kind: string;
      content_hash: string | null;
      entry_type: string | null;
    }>;
    const current = new Set(
      await qualifyWriterEntries(
        lane,
        entries.map((row) => row.id),
      ),
    );
    const policies: Record<string, (typeof VECTOR_POLICIES)[keyof typeof VECTOR_POLICIES]> = {
      asset_card: VECTOR_POLICIES.assets,
      setting_card: VECTOR_POLICIES.cards,
      setting_md: VECTOR_POLICIES.settings,
      chapter: VECTOR_POLICIES.chapters,
      chapter_summary: VECTOR_POLICIES.summaries,
      material: VECTOR_POLICIES.materials,
      material_chunk: VECTOR_POLICIES.materials,
      craft_card: VECTOR_POLICIES.claims,
      bundled: VECTOR_POLICIES.craft,
      user: VECTOR_POLICIES.craft,
    };
    let pending = 0;
    let checked = 0;
    for (const row of entries) {
      if (checked > 0 && checked % 4 === 0) {
        await yieldToEventLoop();
      }
      checked += 1;
      const policy =
        row.source_kind === PROJECT_ASSET_SOURCE_KIND && row.entry_type === 'image'
          ? VECTOR_POLICIES.images
          : policies[row.source_kind];
      if (
        row.content_hash === null ||
        !current.has(row.id) ||
        !policy ||
        !(await hasCurrentVectorProjection(lane, row.id, policy))
      )
        pending++;
    }
    const modelRow = db
      .prepare(`SELECT model FROM ${table} WHERE ${whereBody} AND model IS NOT NULL LIMIT 1`)
      .get(...params) as { model: string } | undefined;
    return {
      count: Number(countRow?.n ?? 0),
      pending,
      model: modelRow?.model ?? null,
    };
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), table },
      'closure index-status: read failed — returning zero counts',
    );
    return { count: 0, pending: 0, model: null };
  }
}

/**
 * DISTINCT 存量 provenance 模型列表（dogfood #39 T2 C2）。`readFaceStatus` 的 `model` 只取
 * LIMIT 1 的首个——五源回退链可能掩盖混合态（某源已迁新模型、某源仍是旧模型）；degraded
 * 判定须看全量 DISTINCT。任何 db 错（表缺失）→ 空数组（无存量 = 无 mismatch 信号）。
 */
function readDistinctModels(table: string, whereBody: string, params: unknown[]): string[] {
  try {
    const rows = getDb()
      .prepare(`SELECT DISTINCT model FROM ${table} WHERE ${whereBody} AND model IS NOT NULL`)
      .all(...params) as Array<{ model: string }>;
    return rows.map((r) => r.model);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), table },
      'closure index-status: distinct-model read failed — treating as none',
    );
    return [];
  }
}

export interface RegisterClosureIndexIpcOptions {
  /** When true, `closure:index-status` gently wakes background auto-backfill when pending items exist and a vector model is ready. */
  autoBackfillOnStatus?: boolean;
  /** Cooperative abort signal wired from app quit drain. */
  signal?: AbortSignal;
}

export function registerClosureIndexIpc(options: RegisterClosureIndexIpcOptions = {}): void {
  const reg = createDomainActionRegistrar({ frame: 'main', auth: 'optional-project-bound' });
  const resolveProjectIdTarget = (input: { projectId?: string } | undefined) => {
    const pid = typeof input?.projectId === 'string' ? input.projectId : undefined;
    const resolvedPath = pid ? getProjectById(pid)?.path : undefined;
    return pid ? { projectId: pid, projectPath: resolvedPath } : undefined;
  };
  reg.action({
    channel: 'closure:index-status',
    sandboxWrite: 'allow',
    resolveProjectTarget: resolveProjectIdTarget,
    handler: async (
      { event },
      input: { projectId?: string; triggerAutoBackfill?: boolean },
    ): Promise<IndexStatus> => {
      const projectId = input?.projectId?.trim() || null;
      if (projectId) {
        assertSenderBoundToProject(event, { projectId, channel: 'closure:index-status' });
      }
      // dogfood #39（T2 C2）：配置面模型 + 各 scope 的 DISTINCT 存量模型 + pending →
      // isVectorArmDegraded 判 degraded（与启动 reconcile db/embeddingIndexReconcile.ts
      // 同一谓词同一语义——自动触发与 UI 信号判定单源，UI 只渲染不推导）。
      // resolveEmbeddingModel 读本地小文件，status 轮询（重建中 2s）频率下成本可忽略。
      //
      // CR-T2-004（2026-08-25）：NEVER-throws 契约两处防御——
      // ① resolveEmbeddingModel 的「NEVER throws」承诺不覆盖 readModelConfigFromDisk 的
      //   fs 异常（readdirSync EACCES/锁）——包 try/catch，解析失败按未配置上报（页面恒渲染）；
      // ② sqlite-vec 不可用（打包回归/扩展加载失败）= 结构性无向量臂——pending 是常态且
      //   重建不可治，degraded 恒 false（否则永久降级横幅指引用户去点修不好的重建；
      //   mirror embeddingIndexReconcile 的同款前置判断）。
      let configuredModelId: string | null = null;
      try {
        configuredModelId = vectorIntegrationDescriptor()?.model ?? null;
      } catch (err) {
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err) },
          'closure index-status: embedding model resolve failed - reporting as unconfigured',
        );
      }
      const vecArmAvailable = vectorIntegrationAvailable();
      // CR-T2-006：DISTINCT 存量模型随状态面 additive 透出（UI 不再用 LIMIT 1 回退链本地
      // 重算 mismatch——混合态「存量含多模型版本」有因可陈）。CR-T2-014：sweepInflight 并入
      // 状态面（UI 并进「重建中」防横幅闪）。
      const craftFace = await readFaceStatus('closure_craft_entry', '1=1', []);
      const craftStoredModels = readDistinctModels('closure_craft_entry', '1=1', []);
      const craft = {
        ...craftFace,
        degraded:
          vecArmAvailable &&
          isVectorArmDegraded({
            configuredModelId,
            pending: craftFace.pending,
            storedModels: craftStoredModels,
          }),
        storedModels: craftStoredModels,
      };
      const projectPath = projectId ? getProjectById(projectId)?.path : undefined;
      const isSandbox = isShowcaseSandboxTarget({ projectId, projectPath, event });
      const allowAutoBackfill =
        !isSandbox &&
        (options.autoBackfillOnStatus === true || input?.triggerAutoBackfill === true) &&
        vecArmAvailable &&
        configuredModelId !== null &&
        !isEmbeddingSweepInflight();
      if (!projectId) {
        if (allowAutoBackfill && (craft.pending > 0 || craft.degraded)) {
          schedulePendingIndexAutoBackfill({
            reason: 'index-status',
            configuredModelId,
            craftPending: craft.pending,
            craftDegraded: craft.degraded,
            projectId: null,
            storyPending: 0,
            storyDegraded: false,
            signal: options.signal,
          });
        }
        return {
          embeddingConfiguredModelId: configuredModelId,
          sweepInflight: isEmbeddingSweepInflight(),
          craft,
          story: {
            projectId: null,
            projectAssets: 0,
            assetCards: 0,
            settingMd: 0,
            chapterChunks: 0,
            chapterSummaries: 0,
            pending: 0,
            model: null,
            degraded: false,
            storedModels: [],
          },
        };
      }
      // project_assets (`'asset_card'`) vs asset_cards (`'setting_card'`) vs setting_md
      // (`'setting_md'`, Story 2.3 long-form prose) vs chapter (`'chapter'`, Story 8.3
      // body chunks) vs chapter_summary (`'chapter_summary'`, Story 8.3) counts are
      // scoped by project_id + source_kind; source_kind is bound as a param (the
      // literals are trusted internal constants, but param-binding keeps the SQL
      // uniform). readFaceStatus appends the pending/model predicates.
      const pa = await readFaceStatus('closure_entry', 'project_id=? AND source_kind=?', [
        projectId,
        PROJECT_ASSET_SOURCE_KIND,
      ]);
      const ac = await readFaceStatus('closure_entry', 'project_id=? AND source_kind=?', [
        projectId,
        ASSET_CARD_SOURCE_KIND,
      ]);
      const sm = await readFaceStatus('closure_entry', 'project_id=? AND source_kind=?', [
        projectId,
        SETTING_MD_SOURCE_KIND,
      ]);
      const ch = await readFaceStatus('closure_entry', 'project_id=? AND source_kind=?', [
        projectId,
        CHAPTER_SOURCE_KIND,
      ]);
      const cs = await readFaceStatus('closure_entry', 'project_id=? AND source_kind=?', [
        projectId,
        CHAPTER_SUMMARY_SOURCE_KIND,
      ]);
      const storyPending = pa.pending + ac.pending + sm.pending + ch.pending + cs.pending;
      const storyStoredModels = readDistinctModels('closure_entry', 'project_id=?', [projectId]);
      const storyDegraded =
        vecArmAvailable &&
        isVectorArmDegraded({
          configuredModelId,
          pending: storyPending,
          storedModels: storyStoredModels,
        });
      if (
        allowAutoBackfill &&
        (craft.pending > 0 || craft.degraded || storyPending > 0 || storyDegraded)
      ) {
        schedulePendingIndexAutoBackfill({
          reason: 'index-status',
          configuredModelId,
          craftPending: craft.pending,
          craftDegraded: craft.degraded,
          projectId,
          storyPending,
          storyDegraded,
          signal: options.signal,
        });
      }
      return {
        embeddingConfiguredModelId: configuredModelId,
        sweepInflight: isEmbeddingSweepInflight(),
        craft,
        story: {
          projectId,
          projectAssets: pa.count,
          assetCards: ac.count,
          settingMd: sm.count,
          chapterChunks: ch.count,
          chapterSummaries: cs.count,
          // pending across ALL FIVE story source kinds (a story-level pending total).
          pending: storyPending,
          // model provenance: project_assets rows are the canonical story face, so
          // prefer its model; fall back down the chain when only later faces are
          // indexed (a pure-setting-prose project has no project_assets rows).
          model: pa.model ?? ac.model ?? sm.model ?? ch.model ?? cs.model,
          degraded: storyDegraded,
          storedModels: storyStoredModels,
        },
      };
    },
  });

  reg.action({
    channel: 'closure:rebuild-story-index',
    sandboxWrite: 'billing',
    resolveProjectTarget: resolveProjectIdTarget,
    handler: async ({ event }, input: { projectId: string }): Promise<StoryRebuildResult> => {
      const projectId = input?.projectId;
      const projectPath = projectId ? getProjectById(projectId)?.path : undefined;
      if (projectId) {
        assertSenderBoundToProject(event, {
          projectId,
          projectDir: projectPath,
          channel: 'closure:rebuild-story-index',
        });
      }
      // CR-T2-005：与在途 embedding 重建扫互斥（启动 reconcile / 自动补建 / 手动重建）。
      if (isEmbeddingSweepInflight()) {
        getLogger().warn('closure rebuild-story-index: rejected - embedding sweep in flight');
        return { ok: false, error: 'sweep-in-progress' };
      }
      if (!projectPath) {
        getLogger().warn(
          { projectId },
          'closure rebuild-story-index: no project path for projectId',
        );
        return { ok: false, error: 'no-project-path' };
      }
      if (!vectorIntegrationAvailable()) {
        return { ok: false, error: 'no-embedding-model' };
      }
      resetAutoBackfillCooldown();
      const started = startBackgroundEmbeddingSweep(
        async () => {
          if (options.signal?.aborted) return;
          const report = await rebuildProjectVectorSources(projectId, {
            force: true,
            signal: options.signal,
          });
          if (report.gaps.length) {
            getLogger().warn(
              { projectId, gaps: report.gaps },
              'closure rebuild-story-index: background rebuild finished with gaps',
            );
          } else {
            getLogger().info(
              { projectId, payloads: report.payloads, originalUnits: report.originalUnits },
              'closure rebuild-story-index: background rebuild completed',
            );
          }
        },
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          getLogger().warn(
            { err: msg, projectId },
            'closure rebuild-story-index: background rebuild failed',
          );
        },
      );
      if (!started) {
        getLogger().warn('closure rebuild-story-index: rejected - embedding sweep in flight');
        return { ok: false, error: 'sweep-in-progress' };
      }
      // 立即非阻塞返回：扫闸已同步置 true，后台分批异步推进，UI 通过 closure:index-status 节流轮询观察实时进度。
      return { ok: false, error: 'verification-pending' };
    },
  });
}
