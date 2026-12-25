/**
 * Craft KB, approved terms, decon canon, and bundled skill-reference read handlers
 * (`query_craft`, `craft_terms_read`, `decon_canon_read`, `craft_catalog_read`, `craft_doc_read`).
 * Enforces Fail-Closed `EffectiveRatingTrack`, `pathGuard`, and author-POV isolation.
 */
import {
  craftCatalogReadInputSchema,
  craftDocReadInputSchema,
  detectConservativeRatingScope,
  foldPathForDenyOrKey,
  type CraftCard,
  type CraftHit,
  type MaterialChunkSpan,
  type SourceRef,
} from '@closure/shared-contracts';
import { closureCraftQuerySchema } from '@closure/shared-contracts/server';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { searchCraft } from '../../db/closureCraftRetrieval';
import { resolveProjectAllowAdult } from '../../db/craftRatingScope';
import {
  getActiveCraftKbLocale,
  getBundledCraftRatingScopes,
  getCraftKbBundledDir,
  getCraftKbUserDir,
  isBundledSkillsDirOverriddenForTest,
  isCraftKbBundledDirOverriddenForTest,
  listBundledSkillReferenceDocs,
  listCraftMdFiles,
  normalizeCraftKbLocale,
} from '../../db/craftKbPaths';
import { normalizeCraftRatingScope, parseCraftMd } from '../../db/craftMd';
import {
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
} from '../../core/showcaseExecutionPolicy';
import { isSafePath } from '../../core/pathGuard';
import { stripRestrictedTextBlocks } from '../../core/restrictedBlockSanitizer';
import { retrievalEvidenceWindow } from '../../db/retrievalEvidenceWindow';
// Task4（2026-10-21）：craft 全局车道的材料 chunk 证据资格。纯静态引入（模块全纯，无 db 链）。
import { ABSENT_CONTRACT_BY_KIND } from '../../db/retrievalSourceQualification';
import { getLogger } from '../../logger';
import type { ToolHandler } from './types';
import path from 'node:path';
import { researchArchiveRead } from './researchArchiveRead';
import type { MaterialExtractionEvidence } from '../../db/retrievalMaterialEvidence';
import {
  craftTermsReadInputSchema,
  deconCanonReadInputSchema,
  normalizeDeconReportKinds,
} from '@closure/shared-contracts';
import { queryApprovedCraftTerms } from '../../db/closureCraftTermRepository';
import { queryDeconCanonEntries } from '../../db/closure-canon';
import { queryDeconReportSummaries } from '../../db/closure-decon';

/** Max body_text chars rendered per hit (keeps the LLM context bounded). */
const BODY_CAP = 800;

/** Max quote chars rendered per teaching（讲法引文片段截断——W4.1）. */
const TEACHING_QUOTE_CAP = 120;

/** 全局车道材料 chunk 行的 craft_id 前缀（F-02 命中渲染器识别锚，编码侧 materialIndexer.materialChunkCraftId）。 */
const MATERIAL_CRAFT_ID_PREFIX = 'mat:';

/** 手艺卡 entry 行的 craft_id 前缀（W4.1 命中渲染器识别锚，编码侧 closureCraftCardRepository.cardCraftId）。 */
const CARD_CRAFT_ID_PREFIX = 'card:';

function truncate(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

/** Best-effort lazy lookup of `mat:` chunk spans for source-anchor footnotes. */
async function collectMaterialSpanNotes(
  hits: CraftHit[],
): Promise<Map<string, MaterialChunkSpan> | undefined> {
  if (!hits.some((h) => h.craftId.startsWith(MATERIAL_CRAFT_ID_PREFIX))) return undefined;
  try {
    const { lookupMaterialChunkSpans } = await import('../../db/materialIndexer');
    return lookupMaterialChunkSpans(hits.map((h) => h.craftId));
  } catch {
    return undefined; // 回查缝 best-effort（db 不可用/坏行）——脚注缺席非失败
  }
}

export type MaterialChunkEvidenceStatus =
  'current' | 'stale' | 'unverified' | 'unavailable' | 'partial';

export interface MaterialChunkHitEvidence {
  status: MaterialChunkEvidenceStatus;
  reason: string;
  sourceRevision?: string;
  bodyContentHash?: string;
  sourceRef?: SourceRef;
  extraction?: MaterialExtractionEvidence;
  span?: MaterialChunkSpan;
  detail?: string;
}

interface MaterialChunkEvidence {
  hits: ReadonlyMap<string, MaterialChunkHitEvidence>;
  assertCurrent?: () => void;
}

type CurrentMaterialProof = { craftIds: readonly string[]; assertCurrent: () => void };

/** Binds current normalized derived body read, native source qualification, and stored craft row. */
async function collectMaterialChunkEvidence(
  hits: CraftHit[],
  projectDir: string,
  signal: AbortSignal,
): Promise<MaterialChunkEvidence | undefined> {
  const materialHits = hits.filter((hit) => hit.craftId.startsWith(MATERIAL_CRAFT_ID_PREFIX));
  if (materialHits.length === 0) return undefined;

  const evidence = new Map<string, MaterialChunkHitEvidence>();
  const markAll = (status: MaterialChunkEvidenceStatus, reason: string, detail?: string): void => {
    for (const hit of materialHits) {
      if (!evidence.has(hit.craftId))
        evidence.set(hit.craftId, { status, reason, ...(detail ? { detail } : {}) });
    }
  };

  try {
    const materialIndexer = await import('../../db/materialIndexer');
    if (
      typeof materialIndexer.lookupMaterialChunkSpans !== 'function' ||
      typeof materialIndexer.getMaterialRow !== 'function' ||
      typeof materialIndexer.resolveMaterialLane !== 'function' ||
      typeof materialIndexer.derivedRelPathForMaterial !== 'function' ||
      typeof materialIndexer.currentGlobalMaterialOwnerBinding !== 'function' ||
      typeof materialIndexer.decodeMaterialChunkCraftId !== 'function'
    ) {
      markAll('unverified', 'material-evidence-dependencies-unavailable');
      return { hits: evidence };
    }

    signal.throwIfAborted();
    const spanSnapshot = materialIndexer.lookupMaterialChunkSpans(
      materialHits.map((hit) => hit.craftId),
    );
    const { getDb } = await import('../../db/index');
    const { readMaterialEvidence } = await import('../../db/retrievalMaterialEvidence');
    signal.throwIfAborted();

    const craftIds = materialHits.map((hit) => hit.craftId);
    const readCraftRows = (): ReadonlyMap<string, string> => {
      if (craftIds.length === 0) return new Map();
      const placeholders = craftIds.map(() => '?').join(',');
      const rows = getDb()
        .prepare(
          `SELECT * FROM closure_craft_entry WHERE craft_id IN (${placeholders}) ORDER BY craft_id`,
        )
        .all(...craftIds) as Array<Record<string, unknown>>;
      return new Map(rows.map((row) => [String(row.craft_id), JSON.stringify(row)]));
    };
    const craftRowSnapshot = readCraftRows();

    const groups = new Map<string, CraftHit[]>();
    for (const hit of materialHits) {
      const decoded = materialIndexer.decodeMaterialChunkCraftId(hit.craftId);
      if (decoded === null) {
        evidence.set(hit.craftId, {
          status: 'unverified',
          reason: 'material-chunk-identity-invalid',
        });
        continue;
      }
      const group = groups.get(decoded.materialId) ?? [];
      group.push(hit);
      groups.set(decoded.materialId, group);
    }

    const proofs: CurrentMaterialProof[] = [];
    const markCurrentProofStale = (proof: CurrentMaterialProof, reason: string): void => {
      for (const hit of hits.filter((candidate) => proof.craftIds.includes(candidate.craftId))) {
        if (evidence.get(hit.craftId)?.status === 'current') {
          evidence.set(hit.craftId, { ...evidence.get(hit.craftId)!, status: 'stale', reason });
        }
      }
    };
    const proofIsCurrent = (proof: CurrentMaterialProof): boolean => {
      signal.throwIfAborted();
      proof.assertCurrent();
      return JSON.stringify([...readCraftRows()]) === JSON.stringify([...craftRowSnapshot]);
    };

    for (const [materialId, group] of groups) {
      signal.throwIfAborted();
      const material = materialIndexer.getMaterialRow(materialId);
      if (material === null) {
        for (const hit of group)
          evidence.set(hit.craftId, { status: 'unavailable', reason: 'material-row-unavailable' });
        continue;
      }
      if (material.scope !== 'global' || material.projectId !== null) {
        for (const hit of group)
          evidence.set(hit.craftId, { status: 'unverified', reason: 'material-identity-mismatch' });
        continue;
      }
      if (material.status !== 'ready' && material.status !== 'low-confidence') {
        for (const hit of group)
          evidence.set(hit.craftId, {
            status: 'unavailable',
            reason: `material-state-${material.status}`,
          });
        continue;
      }

      const read = await readMaterialEvidence(materialId, projectDir, null, signal);
      signal.throwIfAborted();
      const { body, assertCurrent, ...sourceEvidence } = read;

      const groupCraftIds = group.map((hit) => hit.craftId);
      const currentSpans = materialIndexer.lookupMaterialChunkSpans(groupCraftIds);
      const rowSnapshot = JSON.stringify(materialIndexer.getMaterialRow(materialId));
      const entryRowsCurrent =
        JSON.stringify([...readCraftRows()]) === JSON.stringify([...craftRowSnapshot]);
      for (const hit of group) {
        const span = spanSnapshot.get(hit.craftId);
        if (read.status !== 'current' || body === undefined) {
          evidence.set(hit.craftId, sourceEvidence);
          continue;
        }
        if (rowSnapshot !== JSON.stringify(material) || !entryRowsCurrent) {
          evidence.set(hit.craftId, {
            ...sourceEvidence,
            status: 'stale',
            reason: 'material-index-row-changed',
          });
          continue;
        }
        if (
          span === undefined ||
          JSON.stringify(currentSpans.get(hit.craftId)) !== JSON.stringify(span)
        ) {
          evidence.set(hit.craftId, {
            ...sourceEvidence,
            status: 'unverified',
            reason: 'material-span-unavailable',
          });
          continue;
        }
        if (span.charStart < 0 || span.charEnd <= span.charStart || span.charEnd > body.length) {
          evidence.set(hit.craftId, {
            ...sourceEvidence,
            status: 'stale',
            reason: 'material-span-outside-current-derived-body',
            span,
          });
          continue;
        }
        if (body.slice(span.charStart, span.charEnd) !== hit.bodyText) {
          evidence.set(hit.craftId, {
            ...sourceEvidence,
            status: 'stale',
            reason: 'indexed-chunk-does-not-match-current-derived-body',
            span,
          });
          continue;
        }
        evidence.set(hit.craftId, {
          ...sourceEvidence,
          status: 'current',
          reason: 'current-derived-body-and-span-matched',
          span,
        });
      }

      if (assertCurrent && group.some((hit) => evidence.get(hit.craftId)?.status === 'current')) {
        const spanSnapshots = new Map(
          groupCraftIds.map((id) => [id, JSON.stringify(spanSnapshot.get(id))]),
        );
        proofs.push({
          craftIds: groupCraftIds,
          assertCurrent: () => {
            assertCurrent();
            const current = materialIndexer.lookupMaterialChunkSpans(groupCraftIds);
            for (const [id, snapshot] of spanSnapshots) {
              if (JSON.stringify(current.get(id)) !== snapshot)
                throw new Error('query-craft-material-span-changed');
            }
          },
        });
      }
    }

    for (const proof of proofs) {
      if (!proofIsCurrent(proof))
        markCurrentProofStale(proof, 'material-source-index-or-entry-changed');
    }
    const currentProofs = proofs.filter((proof) =>
      proof.craftIds.some((craftId) => evidence.get(craftId)?.status === 'current'),
    );
    return {
      hits: evidence,
      ...(currentProofs.length === 0
        ? {}
        : {
            assertCurrent: () => {
              signal.throwIfAborted();
              for (const proof of currentProofs) {
                if (!proofIsCurrent(proof))
                  throw new Error('query-craft-material-evidence-changed');
              }
            },
          }),
    };
  } catch (error) {
    signal.throwIfAborted();
    const detail = error instanceof Error ? error.message : String(error);
    for (const hit of materialHits) {
      evidence.set(hit.craftId, {
        status: 'unverified',
        reason: 'material-evidence-check-failed',
        detail,
      });
    }
    return { hits: evidence };
  }
}

function materialChunkEvidenceMetadata(evidence: MaterialChunkEvidence): Record<string, unknown> {
  const items = [...evidence.hits.values()];
  const status: MaterialChunkEvidenceStatus = items.every((item) => item.status === 'current')
    ? 'current'
    : items.some((item) => item.status === 'unavailable')
      ? 'unavailable'
      : items.some((item) => item.status === 'partial')
        ? 'partial'
        : items.some((item) => item.status === 'stale')
          ? 'stale'
          : 'unverified';
  return {
    status,
    hits: Object.fromEntries(evidence.hits),
  };
}

// ── E10.2b W4.1：卡命中渲染上下文（lazy 回查产物，纯函数 formatCraftHitsForLlm 消费）──

/** 单张卡命中渲染所需的回查产物（craft_id → note）。 */
export interface CraftCardRenderNote {
  card: CraftCard;
  /** 词目名（closure_craft_term.name；词目行缺失防御性 null——头部省略词目段）。 */
  termName: string | null;
  /** 大类 gloss 短标签（closureCraftCardRepository.craftCategoryGlossLabel——单源截断口径）。 */
  categoryGloss: string;
}

/** 卡命中渲染上下文：notes（craft_id 键）+ materialNames（讲法锚点材料名，缺失 null）。 */
export interface CardRenderContext {
  notes: ReadonlyMap<string, CraftCardRenderNote>;
  materialNames: ReadonlyMap<string, string | null>;
  archiveAssertCurrent?: () => void;
  archiveBasis?: unknown;
}

/**
 * W4.1 卡回查缝（mirror F-02 collectMaterialSpanNotes 的 lazy 动态引入 + best-effort
 * 形态）：命中含 `card:` 前缀行 → decodeCardCraftId → getCraftCard + 词目名 + 讲法材料名。
 *
 * - **状态漂移 belt**：entry 行只应在 verified 时存在（F-06），但命中在回查时卡可能已被
 *   删/降级——非 verified / 缺行 → 该命中降级跳过（warn 留痕），绝不炸（never-throws）。
 * - **整缝失败**（动态引入/首查抛错）→ 返回 undefined：卡命中走 entry body 兜底渲染
 *   （doc 形态——rank 过滤缺席但内容可见，好于静默丢块）。
 */
async function collectCardRenderContext(
  hits: CraftHit[],
  projectDir: string,
  signal: AbortSignal,
): Promise<CardRenderContext | undefined> {
  if (!hits.some((h) => h.craftId.startsWith(CARD_CRAFT_ID_PREFIX))) return undefined;
  try {
    const [cardRepo, termRepo, materialIndexer] = await Promise.all([
      import('../../db/closureCraftCardRepository'),
      import('../../db/closureCraftTermRepository'),
      import('../../db/materialIndexer'),
    ]);
    const notes = new Map<string, CraftCardRenderNote>();
    const materialNames = new Map<string, string | null>();
    const termNames = new Map<string, string | null>();
    const materialProofs: Array<{ basis: unknown; assertCurrent: () => void }> = [];
    let complete = true;
    const { readMaterialEvidence } = await import('../../db/retrievalMaterialEvidence');
    for (const h of hits) {
      if (!h.craftId.startsWith(CARD_CRAFT_ID_PREFIX)) continue;
      const cardId = cardRepo.decodeCardCraftId(h.craftId);
      if (cardId === null) continue;
      const card = cardRepo.getCraftCard(cardId);
      if (card === null || card.status !== 'verified') {
        getLogger().warn(
          { craftId: h.craftId, status: card?.status ?? null },
          'query_craft: card hit skipped (card missing or no longer verified)',
        );
        continue;
      }
      let termName = termNames.get(card.termId);
      if (termName === undefined) {
        termName = termRepo.getCraftTerm(card.termId)?.name ?? null;
        termNames.set(card.termId, termName);
      }
      const approved = card.teachings.filter((t) => t.rank === 'approved');
      for (const t of approved.length
        ? approved
        : card.teachings.filter((t) => t.rank === 'normal')) {
        if (!materialNames.has(t.materialId)) {
          materialNames.set(
            t.materialId,
            materialIndexer.getMaterialRow(t.materialId)?.name ?? null,
          );
        }
        if (t.evidenceKind === 'media') {
          const material = materialIndexer.getMaterialRow(t.materialId);
          if (material?.scope === 'project') {
            const { getProjectById } = await import('../../db/projectRepository');
            const ownerRoot = material.projectId
              ? getProjectById(material.projectId)?.path
              : undefined;
            if (!ownerRoot || path.resolve(ownerRoot) !== path.resolve(projectDir)) {
              complete = false;
              t.stale = true;
              continue;
            }
          }
          const root =
            material?.scope === 'global' ? materialIndexer.getGlobalMaterialsRoot() : projectDir;
          const { assertCraftMediaEvidenceCurrent } = await import('./craftMediaEvidence');
          const assertCurrent = () => {
            signal.throwIfAborted();
            if (
              t.stale ||
              !material ||
              JSON.stringify(materialIndexer.getMaterialRow(t.materialId)) !==
                JSON.stringify(material) ||
              material.contentHash !== t.materialContentHash
            )
              throw new Error('craft-media/source-changed');
            assertCraftMediaEvidenceCurrent(t.mediaEvidence, material, root);
          };
          try {
            assertCurrent();
            materialProofs.push({
              basis: { teachingId: t.teachingId, mediaEvidence: t.mediaEvidence },
              assertCurrent,
            });
          } catch {
            complete = false;
            t.stale = true;
          }
          continue;
        }
        const read = await readMaterialEvidence(t.materialId, projectDir, null, signal);
        const anchors = [t.anchor, ...(t.evidence?.anchors ?? [])];
        if (
          t.stale ||
          read.status !== 'current' ||
          !read.assertCurrent ||
          read.body === undefined ||
          read.sourceRevision !== t.materialContentHash ||
          (t.evidence && t.evidence.derivedHash !== read.bodyContentHash) ||
          anchors.some(
            (anchor) =>
              anchor.charStart < 0 ||
              anchor.charEnd <= anchor.charStart ||
              anchor.charEnd > read.body!.length,
          ) ||
          read.body.slice(t.anchor.charStart, t.anchor.charEnd) !== t.quote
        )
          complete = false;
        else {
          const { body: _body, assertCurrent, ...basis } = read;
          materialProofs.push({ basis: { teachingId: t.teachingId, ...basis }, assertCurrent });
        }
      }
      notes.set(h.craftId, {
        card,
        termName,
        categoryGloss: cardRepo.craftCategoryGlossLabel(card.category),
      });
    }
    const snapshot = JSON.stringify({ notes: [...notes], materialNames: [...materialNames] });
    return {
      notes,
      materialNames,
      ...(complete
        ? {
            archiveBasis: materialProofs.map((read) => read.basis),
            archiveAssertCurrent: () => {
              const currentNotes = [...notes].map(([id, note]) => [
                id,
                {
                  ...note,
                  card: cardRepo.getCraftCard(note.card.cardId),
                  termName: termRepo.getCraftTerm(note.card.termId)?.name ?? null,
                },
              ]);
              const currentNames = [...materialNames].map(([id]) => [
                id,
                materialIndexer.getMaterialRow(id)?.name ?? null,
              ]);
              if (JSON.stringify({ notes: currentNotes, materialNames: currentNames }) !== snapshot)
                throw new Error('archive-craft-render-input-changed');
              for (const read of materialProofs) read.assertCurrent();
              signal.throwIfAborted();
            },
          }
        : {}),
    };
  } catch {
    return undefined; // 回查缝 best-effort——entry body 兜底渲染（卡行内容仍在 body_text）
  }
}

/** 讲法锚点脚注（mirror 材料 chunk span 脚注格式——AC6 引文回看定位取数面）。 */
function teachingAnchorNote(
  anchor: Extract<CraftCard['teachings'][number], { evidenceKind?: 'text' }>['anchor'],
  materialName: string | null,
): string {
  const base = materialName !== null ? `材料「${materialName}」派生 .md 基面` : '材料派生 .md 基面';
  return `_原文定位: 段落 ${anchor.paraStart}–${anchor.paraEnd} · 字符 ${anchor.charStart}–${anchor.charEnd}（${base}，可回原文）_`;
}

/**
 * Render ONE craft-card hit block（W4.1，design §2.4）：
 * `## {title}（{大类 gloss}·{词目名}）` + condensed 四件套（精简格式，mirror
 * buildCardEntryBody 段式）+ `标签: #a #b` 行（R10 标签发现机制即此）+ 讲法列表
 * （**rank 过滤**：有 approved 只注 approved；全 normal 并排；rejected 不注——
 * mirror Wikidata preferred/normal/deprecated 注入语义）+ 相关性脚注。每讲法带
 * author + 引文片段截断 + 锚点脚注（讲法 anchor 自带段落/字符区间，材料名经
 * materialNames 补充——材料删除后脚注退基面形态）。
 */
function renderCraftCardBlock(
  h: CraftHit,
  note: CraftCardRenderNote,
  materialNames: ReadonlyMap<string, string | null>,
): string {
  const { card, termName, categoryGloss } = note;
  const header = `## ${card.title}（${categoryGloss}${termName === null ? '' : `·${termName}`}）`;
  const claimLines: string[] = [`主张：${truncate(card.claim.condensed, BODY_CAP)}`];
  const section = (label: string, items: readonly string[]): void => {
    if (items.length > 0) claimLines.push(`${label}：\n${items.map((x) => `- ${x}`).join('\n')}`);
  };
  section('操作要点', card.claim.points);
  section('适用场景', card.claim.scenarios);
  section('反例', card.claim.counterexamples);
  const lines = [header, claimLines.join('\n\n')];
  if (card.tags.length > 0) {
    lines.push(`标签: ${card.tags.map((t) => `#${t}`).join(' ')}`);
  }
  const approved = card.teachings.filter((t) => t.rank === 'approved');
  const shownTeachings = (
    approved.length > 0 ? approved : card.teachings.filter((t) => t.rank === 'normal')
  ).filter((t) => t.evidenceKind !== 'media' || !t.stale);
  if (shownTeachings.length > 0) {
    const teachingLines = shownTeachings.map((t, i) => {
      if (t.evidenceKind === 'media')
        return `${i + 1}. ${JSON.stringify({
          evidenceKind: t.evidenceKind,
          observation: t.observation,
          mediaEvidence: t.mediaEvidence,
          stale: t.stale,
        })}`;
      const author = t.author === null ? '' : `（${t.author}）`;
      return `${i + 1}. 「${truncate(t.quote, TEACHING_QUOTE_CAP)}」${author} ${teachingAnchorNote(
        t.anchor,
        materialNames.get(t.materialId) ?? null,
      )}`;
    });
    lines.push(`讲法：\n${teachingLines.join('\n')}`);
  }
  const segments = [`_相关性: ${h.score.toFixed(4)}`];
  if (h.vecDistance != null) segments.push(`vec=${h.vecDistance.toFixed(3)}`);
  if (h.rerankScore != null) segments.push(`rerank=${h.rerankScore.toFixed(3)}`);
  lines.push(segments.join(' ') + '_');
  return lines.join('\n');
}

/**
 * Task4（2026-10-21）材料 chunk 证据行（Q6/Q14）：craft 材料命中的段落/字符锚基于**索引时**
 * 派生 .md 基面；检索读路径无 material 源字节资格契约（owner: materialIndexer/材料生产者侧，
 * 补齐前不发明资格）。锚点呈现照旧（原始证据与 enclosing span 不改写），但如实声明未核验——
 * 源字节已变时旧锚失效，不得套用于当前材料。缺省参数（纯函数直调/旧测试面）零行为变化。
 */
export const MATERIAL_EVIDENCE_NOTE = `_证据: 未核验·${ABSENT_CONTRACT_BY_KIND.material}——锚点基于索引时基面，源已改时旧锚失效_`;

/**
 * Render craft retrieval hits (docs, `mat:` chunk spans/evidence, and `card:` craft cards) as Markdown for LLM consumption.
 */
export function formatCraftHitsForLlm(
  query: string,
  hits: CraftHit[],
  spanNotes?: ReadonlyMap<string, MaterialChunkSpan>,
  cardCtx?: CardRenderContext,
  tags?: readonly string[],
  materialEvidence?: boolean | ReadonlyMap<string, MaterialChunkHitEvidence>,
): string {
  if (hits.length === 0) {
    if (tags !== undefined && tags.length > 0 && !query.trim()) {
      return `未找到匹配标签 ${tags.map((t) => `#${t}`).join(' ')} 的 craft 条目。`;
    }
    return `未找到与 "${query}" 相关的 craft 文档。`;
  }
  const blocks: string[] = [];
  for (const h of hits) {
    if (!h.craftId.startsWith(CARD_CRAFT_ID_PREFIX)) {
      blocks.push(renderDocBlock(h, query, spanNotes, materialEvidence));
      continue;
    }
    if (cardCtx === undefined) {
      // 回查缝失败 → entry body 兜底（doc 形态渲染卡行——内容在，rank 过滤缺席）。
      blocks.push(renderDocBlock(h, query, spanNotes, materialEvidence));
      continue;
    }
    const note = cardCtx.notes.get(h.craftId);
    if (note === undefined) continue; // 卡被删/状态漂移 → 降级跳过（never-throws）
    blocks.push(renderCraftCardBlock(h, note, cardCtx.materialNames));
  }
  if (blocks.length === 0) {
    return '命中的手艺卡已删除或审阅状态已变化，本次无可注入的手艺内容。';
  }
  return blocks.join('\n\n');
}

function renderDocBlock(
  h: CraftHit,
  query: string,
  spanNotes?: ReadonlyMap<string, MaterialChunkSpan>,
  materialEvidence?: boolean | ReadonlyMap<string, MaterialChunkHitEvidence>,
): string {
  const body = retrievalEvidenceWindow(h.bodyText ?? '', query, BODY_CAP);
  const segments = [`_相关性: ${h.score.toFixed(4)}`];
  if (h.vecDistance != null) segments.push(`vec=${h.vecDistance.toFixed(3)}`);
  if (h.rerankScore != null) segments.push(`rerank=${h.rerankScore.toFixed(3)}`);
  const relevance = segments.join(' ') + '_';
  const materialHitEvidence =
    typeof materialEvidence === 'object' ? materialEvidence.get(h.craftId) : undefined;
  const span =
    materialHitEvidence?.status === 'current'
      ? materialHitEvidence.span
      : spanNotes?.get(h.craftId);
  const spanNote =
    span !== undefined
      ? materialHitEvidence === undefined
        ? `\n_原文定位: 段落 ${span.paraStart}–${span.paraEnd} · 字符 ${span.charStart}–${span.charEnd}（材料派生 .md 基面，可回原文）_`
        : materialHitEvidence.status === 'current'
          ? `\n_原文定位: 段落 ${span.paraStart}–${span.paraEnd} · 字符 ${span.charStart}–${span.charEnd}（已核验当前材料派生正文）_`
          : `\n_索引时锚点: 段落 ${span.paraStart}–${span.paraEnd} · 字符 ${span.charStart}–${span.charEnd}（不证明适用于当前材料）_`
      : '';
  // Task4：材料 chunk 的锚点主张附未核验证据行（非材料 doc 行不出——无外部源锚主张）。
  const evidenceNote = h.craftId.startsWith(MATERIAL_CRAFT_ID_PREFIX)
    ? materialHitEvidence !== undefined
      ? materialHitEvidence.reason === 'material-evidence-dependencies-unavailable'
        ? `\n${MATERIAL_EVIDENCE_NOTE}`
        : `\n_证据: ${materialHitEvidence.status}·${materialHitEvidence.reason}${
            materialHitEvidence.status === 'current'
              ? `（正文 ${materialHitEvidence.bodyContentHash?.slice(0, 19)}… · UTF-16 ${span?.charStart}–${span?.charEnd}）`
              : '——本次不主张当前性'
          }${materialHitEvidence.extraction ? `；提取:${materialHitEvidence.extraction.state}${materialHitEvidence.extraction.reason ? `·${materialHitEvidence.extraction.reason}` : ''}；解析坐标不作本材料字符锚` : ''}_`
      : materialEvidence === true
        ? `\n${MATERIAL_EVIDENCE_NOTE}`
        : ''
    : '';
  return `## ${h.name} (${h.craftType})\n${body}${spanNote}\n${relevance}${evidenceNote}`;
}

const resolveCraftQueryAllowAdult = resolveProjectAllowAdult;

function refuseNonAuthorCraftPov(
  toolId: string,
  readContext: Parameters<ToolHandler>[0]['readContext'],
  extraMeta?: Record<string, unknown>,
): Awaited<ReturnType<ToolHandler>> | null {
  const pov = readContext?.pov?.kind;
  if (pov !== 'character' && pov !== 'reader') return null;
  return {
    title: toolId,
    output: `当前视角为「${pov}」，无权读取作者维度的 ${toolId} 内容；请通过 ask_author 切换为作者视角后再查询。`,
    metadata: {
      ok: false,
      reason: 'author-plan-scope-required',
      readContextStatus: 'unavailable',
      pov,
      ...extraMeta,
    },
  };
}

export const queryCraftHandler: ToolHandler = async (ctx) => {
  const povRefusal = refuseNonAuthorCraftPov('query_craft', ctx.readContext, {
    count: 0,
    hits: [],
  });
  if (povRefusal) return povRefusal;
  const { params, abort } = ctx;
  // Validate + clamp params (k in [1, 50]); degrade malformed input without throwing.
  let parsed: { query: string; craft_type?: string; tags?: string[]; k: number };
  try {
    parsed = closureCraftQuerySchema.parse(params);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg }, 'query_craft: invalid params');
    return {
      title: 'query_craft',
      output: '检索参数无效，请提供查询文本。',
      metadata: { count: 0, hits: [] },
    };
  }
  const { query, craft_type, tags, k } = parsed;
  const hasTags = Array.isArray(tags) && tags.length > 0;

  // E10.2b W4.2：query 与 tags 至少其一非空（纯标签浏览合法——R10「agent 可自由组合
  // 标签检索」；两者皆空才拦，既有空 query 行为零改动）。
  if (!query.trim() && !hasTags) {
    return {
      title: 'query_craft',
      output: '请提供检索查询。',
      metadata: { count: 0, hits: [] },
    };
  }

  try {
    const allowAdult = resolveCraftQueryAllowAdult(ctx.projectDir, ctx.readContext);
    const nativeOriginal = ctx.nativeTurnReference;
    const originalBookend = nativeOriginal
      ? await (
          await import('../../runtime/piDurable/dialogueHostRegistry')
        ).captureNativeOriginalRequestBookendForProject({
          projectPath: ctx.projectDir,
          sessionId: nativeOriginal.sessionId ?? ctx.sessionId,
          originalRequestId: nativeOriginal.originalRequestId,
          toolOccurrence: nativeOriginal.toolOccurrence,
        })
      : undefined;
    let rerankIdentity = ctx.retrievalQuerySession?.rerankIdentity;
    if (!rerankIdentity && ctx.nativeTurnReference) {
      const { getProject } = await import('../../db/projectRepository');
      const project = getProject(path.resolve(ctx.projectDir));
      const native = ctx.nativeTurnReference;
      if (project) {
        rerankIdentity = {
          projectId: project.projectId,
          requestId: native.originalRequestId,
          logicalQueryId: native.toolOccurrence?.callId ?? native.originalRequestId,
          priority: 'foreground',
          signal: abort,
        };
      }
    }
    if (!rerankIdentity) {
      rerankIdentity = await createFallbackBackgroundRerankIdentity(
        ctx.projectDir,
        ctx.sessionId,
        abort,
      );
    }
    let archiveSelection: { basis: unknown; assertCurrent: () => void } | undefined;
    const hits = await searchCraft(query, {
      craftType: craft_type,
      tags,
      allowAdult,
      k,
      signal: abort,
      mediaProjectDir: ctx.projectDir,
      querySession: ctx.retrievalQuerySession,
      revalidate: ctx.validateReadContext,
      rerankIdentity,
      includeMaterialChunks: true,
      onArchiveSelection: (basis, assertCurrent) =>
        void (archiveSelection = { basis, assertCurrent }),
    });
    const spanNotes = await collectMaterialSpanNotes(hits);
    const cardCtx = await collectCardRenderContext(hits, ctx.projectDir, abort);
    const label = query.trim() !== '' ? query : (tags ?? []).map((t) => `#${t}`).join(' ');
    // Task4：材料 chunk 命中在场 → 渲染与 metadata 都如实报「未核验·契约缺失」（不发明资格）。
    const materialEvidence = await collectMaterialChunkEvidence(
      hits,
      path.resolve(ctx.projectDir),
      abort,
    );
    if (materialEvidence?.assertCurrent) {
      const previousAssertion = ctx.assertSourceOccurrenceDelivery;
      const assertCurrent = materialEvidence.assertCurrent;
      ctx.assertSourceOccurrenceDelivery = () => {
        assertCurrent();
        previousAssertion?.();
      };
    }
    if (originalBookend) {
      const assertSources = ctx.assertSourceOccurrenceDelivery;
      ctx.assertSourceOccurrenceDelivery = () => {
        assertSources?.();
        originalBookend.assertCurrent();
      };
    }
    ctx.assertSourceOccurrenceDelivery?.();
    const result = {
      title: `query_craft: ${label.slice(0, 40)}`,
      output: formatCraftHitsForLlm(query, hits, spanNotes, cardCtx, tags, materialEvidence?.hits),
      metadata: {
        count: hits.length,
        hits,
        ...(materialEvidence
          ? { sourceEvidence: { materialChunk: materialChunkEvidenceMetadata(materialEvidence) } }
          : {}),
      },
    };
    if (
      !archiveSelection ||
      (hits.some((hit) => hit.craftId.startsWith(CARD_CRAFT_ID_PREFIX)) &&
        !cardCtx?.archiveAssertCurrent) ||
      (materialEvidence &&
        [...materialEvidence.hits.values()].some((hit) => hit.status !== 'current'))
    )
      return result;
    const selection = archiveSelection;
    return researchArchiveRead(
      ctx,
      'query_craft',
      result,
      'craft-query-render:v1',
      {
        selection: selection.basis,
        material: materialEvidence ? materialChunkEvidenceMetadata(materialEvidence) : null,
        cards: cardCtx
          ? {
              notes: [...cardCtx.notes],
              materialNames: [...cardCtx.materialNames],
              sources: cardCtx.archiveBasis,
            }
          : null,
      },
      () => {
        // Live child authority is checked by assertSourceOccurrenceDelivery. The archive
        // retains source guards; its completed child/query set is qualified natively.
        selection.assertCurrent();
        materialEvidence?.assertCurrent?.();
        cardCtx?.archiveAssertCurrent?.();
        abort.throwIfAborted();
      },
    );
  } catch (err) {
    abort.throwIfAborted();
    // Never reject: the agent must see a friendly miss, not a thrown tool error.
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, query, tags }, 'query_craft: retrieval failed');
    return {
      title: 'query_craft',
      output: `检索失败: ${msg}`,
      metadata: { count: 0, hits: [], error: msg },
    };
  }
};

export const craftTermsReadHandler: ToolHandler = async (ctx) => {
  const povRefusal = refuseNonAuthorCraftPov('craft_terms_read', ctx.readContext, {
    count: 0,
    terms: [],
  });
  if (povRefusal) return povRefusal;
  const parsed = craftTermsReadInputSchema.safeParse(ctx.params ?? {});
  if (!parsed.success) {
    return {
      title: 'craft_terms_read',
      output: `参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, reason: 'invalid-params', count: 0, terms: [] },
    };
  }
  try {
    const allowAdult = resolveCraftQueryAllowAdult(ctx.projectDir, ctx.readContext);
    const result = queryApprovedCraftTerms({
      query: parsed.data.query,
      category: parsed.data.category,
      limit: parsed.data.limit,
      allowAdult,
    });
    return {
      title: `craft_terms_read (${result.terms.length}/${result.totalMatched})`,
      output:
        result.terms.length === 0
          ? '未找到符合条件的已核准技法术语。'
          : JSON.stringify(result, null, 2),
      metadata: {
        ok: true,
        count: result.terms.length,
        totalMatched: result.totalMatched,
        allowAdult: result.allowAdult,
        terms: result.terms,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg }, 'craft_terms_read failed');
    return {
      title: 'craft_terms_read',
      output: `技法术语查询失败：${msg}`,
      metadata: { ok: false, count: 0, terms: [], error: msg },
    };
  }
};

async function resolveAuthoritativeDeconProjectId(
  projectDir: string | undefined,
): Promise<string | null> {
  if (!projectDir || !projectDir.trim()) return null;
  const trimmed = projectDir.trim();
  const resolved = path.resolve(trimmed);
  if (resolveExecutionPolicy({ projectDir: resolved }).mode === 'showcase-readonly') return null;
  try {
    const { getProject, listProjects } = await import('../../db/projectRepository');
    const direct = [getProject(trimmed), getProject(resolved)].find((p) => p && !p.deletedAt);
    let projectId = direct?.projectId ?? null;
    if (!projectId && typeof listProjects === 'function') {
      const norm = (p: string) => {
        const s = foldPathForDenyOrKey(path.resolve(p.trim()));
        return /^[a-z]:/i.test(s) ? s.toLowerCase() : s;
      };
      const key = norm(resolved);
      projectId =
        listProjects().find((p) => !p.deletedAt && p.path && norm(p.path) === key)?.projectId ??
        null;
    }
    if (!projectId) return null;
    if (resolveExecutionPolicy({ projectId, projectDir: resolved }).mode === 'showcase-readonly')
      return null;
    return projectId;
  } catch {
    return null;
  }
}

/**
 * Wave 13 Slice 2 (Bonus D): Fallback `background` RerankRequestIdentity for `query_craft` calls
 * that execute outside an active `RetrievalQuerySession` and without a `nativeTurnReference`
 * (e.g., pre-turn `researchRecommendation.ts` kaogu coverage probes). Respects the `00000`
 * showcase sandbox guard via `resolveAuthoritativeDeconProjectId`.
 */
async function createFallbackBackgroundRerankIdentity(
  projectDir: string | undefined,
  sessionId: string | undefined,
  abort: AbortSignal,
): Promise<import('../../model/localReranker/types').RerankRequestIdentity | undefined> {
  const projectId = await resolveAuthoritativeDeconProjectId(projectDir);
  if (!projectId) return undefined;
  const normalizedSession =
    typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined;
  const key = normalizedSession
    ? `query-craft-bg:${projectId}:${normalizedSession}:${randomUUID()}`
    : `query-craft-bg:${projectId}:${randomUUID()}`;
  return {
    projectId,
    requestId: key,
    logicalQueryId: key,
    priority: 'background',
    signal: abort,
  };
}

export const deconCanonReadHandler: ToolHandler = async (ctx) => {
  const povRefusal = refuseNonAuthorCraftPov('decon_canon_read', ctx.readContext, {
    canonEntries: [],
    reports: [],
  });
  if (povRefusal) return povRefusal;
  const parsed = deconCanonReadInputSchema.safeParse(ctx.params ?? {});
  if (!parsed.success) {
    return {
      title: 'decon_canon_read',
      output: `参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, reason: 'invalid-params', canonEntries: [], reports: [] },
    };
  }
  try {
    const allowAdult = resolveCraftQueryAllowAdult(ctx.projectDir, ctx.readContext);
    const authoritativeProjectId = await resolveAuthoritativeDeconProjectId(ctx.projectDir);
    const requestedProjectId = parsed.data.projectId?.trim() || undefined;
    if (requestedProjectId !== undefined && requestedProjectId !== authoritativeProjectId) {
      return {
        title: 'decon_canon_read (denied)',
        output: '拒绝跨项目查询：仅允许读取当前作品与全局拆解设定或解读报告。',
        metadata: {
          ok: false,
          reason: 'cross-project-denied',
          canonEntries: [],
          totalCanonMatched: 0,
          reports: [],
          totalReportMatched: 0,
          allowAdult,
        },
      };
    }
    const reportKinds = normalizeDeconReportKinds(parsed.data.reportKinds);
    const canonResult = queryDeconCanonEntries({
      projectId: requestedProjectId,
      allowedProjectId: authoritativeProjectId,
      sourceId: parsed.data.sourceId,
      jobId: parsed.data.jobId,
      domain: parsed.data.domain,
      query: parsed.data.query,
      allowAdult,
      limit: parsed.data.limit,
    });
    const reportResult = queryDeconReportSummaries({
      projectId: requestedProjectId,
      allowedProjectId: authoritativeProjectId,
      sourceId: parsed.data.sourceId,
      jobId: parsed.data.jobId,
      kinds: reportKinds,
      query: parsed.data.query,
      includeContent: parsed.data.includeContent,
      allowAdult,
      limit: parsed.data.limit,
    });
    const payload = {
      canonEntries: canonResult.entries,
      totalCanonMatched: canonResult.totalMatched,
      reports: reportResult.reports,
      totalReportMatched: reportResult.totalMatched,
      allowAdult,
    };
    const totalCount = canonResult.entries.length + reportResult.reports.length;
    return {
      title: `decon_canon_read (${canonResult.entries.length} canon / ${reportResult.reports.length} reports)`,
      output:
        totalCount === 0
          ? '未找到符合条件的拆解设定条目或解读报告。'
          : JSON.stringify(payload, null, 2),
      metadata: { ok: true, ...payload },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg }, 'decon_canon_read failed');
    return {
      title: 'decon_canon_read',
      output: `拆解库查询失败：${msg}`,
      metadata: { ok: false, canonEntries: [], reports: [], error: msg },
    };
  }
};

function isFileWithinAllowedRootDir(filePath: string, root: string | null): boolean {
  if (!root || !existsSync(filePath)) return false;
  try {
    if (!isSafePath(root, filePath)) return false;
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const realRoot = realpathSync(root);
    const realFile = realpathSync(filePath);
    const normRoot = foldPathForDenyOrKey(realRoot);
    const normFile = foldPathForDenyOrKey(realFile);
    const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
    return normFile === normRoot || normFile.startsWith(prefix);
  } catch {
    return false;
  }
}

function isCraftFileWithinAllowedRoot(filePath: string, sourceKind: 'bundled' | 'user'): boolean {
  const root = sourceKind === 'bundled' ? getCraftKbBundledDir() : getCraftKbUserDir();
  return isFileWithinAllowedRootDir(filePath, root);
}

function computeCraftDocSlug(filePath: string, sourceKind: 'bundled' | 'user'): string {
  const root = sourceKind === 'bundled' ? getCraftKbBundledDir() : getCraftKbUserDir();
  if (!root) return path.basename(filePath, '.md');
  let rel = path.relative(root, filePath).replace(/\\/g, '/');
  if (sourceKind === 'bundled') {
    rel = rel.replace(/^locales\/[^/]+\//i, '');
  }
  return rel.replace(/\.md$/i, '');
}

function extractCraftDocTitle(
  body: string,
  frontmatter: Record<string, unknown>,
  fallbackId: string,
): string {
  const fmTitle =
    typeof frontmatter.title === 'string' && frontmatter.title.trim()
      ? frontmatter.title.trim()
      : typeof frontmatter.name === 'string' && frontmatter.name.trim()
        ? frontmatter.name.trim()
        : undefined;
  if (fmTitle) return fmTitle;
  const heading = /^\s{0,3}#\s+(.+?)\s*$/m.exec(body);
  return heading?.[1]?.trim() || fallbackId;
}

function isCraftDocAdultOnly(
  craftId: string,
  filePath: string,
  sourceKind: 'bundled' | 'user',
  frontmatter: Record<string, unknown>,
  rawContent: string,
  title: string,
  bundledScopes: ReadonlyMap<string, 'general' | 'adult_only'>,
): boolean {
  if (bundledScopes.get(craftId) === 'adult_only') return true;
  if (normalizeCraftRatingScope(frontmatter.rating_scope) === 'adult_only') return true;
  if (sourceKind === 'user') {
    const tags = Array.isArray(frontmatter.tags)
      ? frontmatter.tags.filter((t): t is string => typeof t === 'string')
      : undefined;
    if (
      detectConservativeRatingScope({
        explicitScope:
          typeof frontmatter.rating_scope === 'string' ? frontmatter.rating_scope : undefined,
        title,
        name: craftId,
        filePath,
        tags,
        text: rawContent,
      }) === 'adult_only'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Internal Shell read-only handler for `search_craft(mode: 'catalog')` (P1-8).
 * Enumerates 10-locale bundled + user `craft-kb` Markdown guides under strict
 * `pathGuard` + Fail-Closed `EffectiveRatingTrack` filtering. Never exposed to LLM top-level tools.
 */
export const craftCatalogReadHandler: ToolHandler = async (ctx) => {
  const povRefusal = refuseNonAuthorCraftPov('craft_catalog_read', ctx.readContext, {
    count: 0,
    docs: [],
  });
  if (povRefusal) return povRefusal;
  const parsed = craftCatalogReadInputSchema.safeParse(ctx.params ?? {});
  if (!parsed.success) {
    return {
      title: 'craft_catalog_read',
      output: `参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, reason: 'invalid-params', count: 0, docs: [] },
    };
  }
  try {
    const targetLocale = parsed.data.locale
      ? normalizeCraftKbLocale(parsed.data.locale)
      : getActiveCraftKbLocale();
    const ratingTrack = resolveProjectEffectiveRatingTrack(ctx.projectDir, {
      readContext: ctx.readContext,
    });
    const allowAdult = ratingTrack.allowAdult;
    const bundledScopes = getBundledCraftRatingScopes();
    const files = listCraftMdFiles(targetLocale);

    const queryLower = parsed.data.query?.trim().toLowerCase() ?? '';
    const craftTypeLower = parsed.data.craftType?.trim().toLowerCase() ?? '';
    const filterTags = (parsed.data.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
    const limit = parsed.data.limit ?? 30;

    const docs: Array<{
      docId: string;
      slug: string;
      title: string;
      locale: string;
      source: 'bundled' | 'user';
      craftType?: string;
      tags: string[];
    }> = [];

    for (const item of files) {
      if (!isCraftFileWithinAllowedRoot(item.filePath, item.sourceKind)) continue;
      let raw: string;
      try {
        raw = readFileSync(item.filePath, 'utf-8');
      } catch {
        continue;
      }
      const { frontmatter, body } = parseCraftMd(raw);
      const fmRec = frontmatter as Record<string, unknown>;
      const title = extractCraftDocTitle(body, fmRec, item.craftId);
      if (
        !allowAdult &&
        isCraftDocAdultOnly(
          item.craftId,
          item.filePath,
          item.sourceKind,
          fmRec,
          raw,
          title,
          bundledScopes,
        )
      ) {
        continue;
      }
      const slug = computeCraftDocSlug(item.filePath, item.sourceKind);
      const craftType =
        typeof fmRec.craft_type === 'string' && fmRec.craft_type.trim()
          ? fmRec.craft_type.trim()
          : slug.includes('/')
            ? slug.split('/')[0]
            : undefined;
      const tags = Array.isArray(fmRec.tags)
        ? fmRec.tags
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .map((t) => t.trim())
        : [];

      if (craftTypeLower && !(craftType ?? '').toLowerCase().includes(craftTypeLower)) continue;
      if (filterTags.length > 0 && !tags.some((t) => filterTags.includes(t.toLowerCase())))
        continue;
      if (queryLower) {
        const haystack =
          `${item.craftId} ${slug} ${title} ${craftType ?? ''} ${tags.join(' ')}`.toLowerCase();
        if (!haystack.includes(queryLower)) continue;
      }

      docs.push({
        docId: item.craftId,
        slug,
        title,
        locale: targetLocale,
        source: item.sourceKind,
        ...(craftType ? { craftType } : {}),
        tags,
      });
      if (docs.length >= limit) break;
    }

    if (
      docs.length < limit &&
      (!isCraftKbBundledDirOverriddenForTest() || isBundledSkillsDirOverriddenForTest())
    ) {
      for (const ref of listBundledSkillReferenceDocs()) {
        if (!isFileWithinAllowedRootDir(ref.filePath, ref.skillsRoot)) continue;
        if (
          craftTypeLower &&
          !ref.craftType.toLowerCase().includes(craftTypeLower) &&
          !ref.skillId.toLowerCase().includes(craftTypeLower)
        ) {
          continue;
        }
        if (filterTags.length > 0 && !ref.tags.some((t) => filterTags.includes(t.toLowerCase())))
          continue;
        if (queryLower) {
          const haystack =
            `${ref.craftId} ${ref.slug} ${ref.skillId} ${ref.title} ${ref.craftType} ${ref.tags.join(' ')} ${ref.summary}`.toLowerCase();
          if (!haystack.includes(queryLower)) continue;
        }
        docs.push({
          docId: ref.craftId,
          slug: ref.slug,
          title: `${ref.title}（${ref.skillId}）`,
          locale: targetLocale,
          source: 'bundled',
          craftType: ref.craftType,
          tags: [...ref.tags],
        });
        if (docs.length >= limit) break;
      }
    }

    const output =
      docs.length === 0
        ? `当前语言（${targetLocale}）与分级轨道下未找到符合条件的 craft-kb 手艺指南。`
        : [
            `# 手艺指南目录（locale=${targetLocale}，共 ${docs.length} 篇）`,
            ...docs.map(
              (d) =>
                `- \`${d.docId}\`（slug: \`${d.slug}\`）— **${d.title}**${d.craftType ? ` [${d.craftType}]` : ''}${d.tags.length > 0 ? ` ${d.tags.map((t) => `#${t}`).join(' ')}` : ''} (${d.source})`,
            ),
            '',
            '提示：调用 `search_craft(mode="read", docId="...", locale="...")` 可整篇回读对应手艺指南全文。',
          ].join('\n');

    return {
      title: `craft_catalog_read (${docs.length})`,
      output,
      metadata: {
        ok: true,
        count: docs.length,
        locale: targetLocale,
        allowAdult,
        docs,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg }, 'craft_catalog_read failed');
    return {
      title: 'craft_catalog_read',
      output: `手艺指南目录读取失败：${msg}`,
      metadata: { ok: false, count: 0, docs: [], error: msg },
    };
  }
};

/**
 * Internal Shell read-only handler for `search_craft(mode: 'read')` (P1-8).
 * Reads a full `craft-kb` Markdown guide by `docId` or `slug` with 10-locale resolution,
 * strict `pathGuard` traversal/symlink rejection, and Fail-Closed `EffectiveRatingTrack` enforcement.
 */
export const craftDocReadHandler: ToolHandler = async (ctx) => {
  const povRefusal = refuseNonAuthorCraftPov('craft_doc_read', ctx.readContext, { found: false });
  if (povRefusal) return povRefusal;
  const parsed = craftDocReadInputSchema.safeParse(ctx.params ?? {});
  if (!parsed.success) {
    return {
      title: 'craft_doc_read',
      output: `参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, found: false, reason: 'invalid-params' },
    };
  }
  const rawLookup = (parsed.data.docId ?? parsed.data.slug ?? '').trim();
  if (!rawLookup) {
    return {
      title: 'craft_doc_read',
      output:
        '请提供要回读的手艺指南 docId 或 slug（可先调用 search_craft(mode="catalog") 查看目录）。',
      metadata: { ok: false, found: false, reason: 'doc-id-or-slug-required' },
    };
  }
  if (
    rawLookup.includes('..') ||
    rawLookup.includes('\0') ||
    rawLookup.startsWith('/') ||
    rawLookup.startsWith('\\') ||
    /^[a-zA-Z]:/.test(rawLookup)
  ) {
    return {
      title: 'craft_doc_read',
      output: '手艺指南标识包含非法路径字符，已拦截读取。',
      metadata: { ok: false, found: false, reason: 'path-traversal-rejected' },
    };
  }

  try {
    const targetLocale = parsed.data.locale
      ? normalizeCraftKbLocale(parsed.data.locale)
      : getActiveCraftKbLocale();
    const ratingTrack = resolveProjectEffectiveRatingTrack(ctx.projectDir, {
      readContext: ctx.readContext,
    });
    const allowAdult = ratingTrack.allowAdult;
    const bundledScopes = getBundledCraftRatingScopes();
    const normalizedLookup = rawLookup
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\.md$/i, '')
      .toLowerCase();

    const files = listCraftMdFiles(targetLocale);
    let matched:
      | { filePath: string; craftId: string; sourceKind: 'bundled' | 'user'; slug: string }
      | undefined;
    for (const item of files) {
      const slug = computeCraftDocSlug(item.filePath, item.sourceKind);
      const baseName = path.basename(item.filePath, '.md');
      if (
        item.craftId.toLowerCase() === normalizedLookup ||
        slug.toLowerCase() === normalizedLookup ||
        baseName.toLowerCase() === normalizedLookup
      ) {
        matched = { ...item, slug };
        break;
      }
    }

    if (!matched) {
      const skillRef = listBundledSkillReferenceDocs().find((ref) => {
        const stem = ref.fileName.replace(/\.md$/i, '');
        const skillRel = `${ref.skillId}/${stem}`;
        return (
          ref.craftId.toLowerCase() === normalizedLookup ||
          ref.slug.toLowerCase() === normalizedLookup ||
          skillRel.toLowerCase() === normalizedLookup ||
          stem.toLowerCase() === normalizedLookup
        );
      });
      if (skillRef) {
        if (!isFileWithinAllowedRootDir(skillRef.filePath, skillRef.skillsRoot)) {
          return {
            title: `craft_doc_read: ${rawLookup}`,
            output: '目标技能参考文档未通过路径安全守卫校验（疑似越界或软链接），已拒绝读取。',
            metadata: {
              ok: false,
              found: false,
              reason: 'path-guard-rejected',
              docId: skillRef.craftId,
              slug: skillRef.slug,
            },
          };
        }
        const raw = readFileSync(skillRef.filePath, 'utf-8');
        const safeBody = allowAdult
          ? raw
          : stripRestrictedTextBlocks(raw, { stripAuthorOnly: false, stripAdultOnly: true });
        return {
          title: `craft_doc_read: ${skillRef.title}`,
          output: safeBody,
          metadata: {
            ok: true,
            found: true,
            docId: skillRef.craftId,
            slug: skillRef.slug,
            title: skillRef.title,
            locale: targetLocale,
            source: 'bundled',
            skillId: skillRef.skillId,
            allowAdult,
            craftType: skillRef.craftType,
            tags: [...skillRef.tags],
          },
        };
      }
      return {
        title: `craft_doc_read: ${rawLookup}`,
        output: `未找到标识为「${rawLookup}」的手艺指南（locale=${targetLocale}）。可先调用 search_craft(mode="catalog") 查询可用目录。`,
        metadata: { ok: false, found: false, reason: 'doc-not-found', locale: targetLocale },
      };
    }

    if (!isCraftFileWithinAllowedRoot(matched.filePath, matched.sourceKind)) {
      return {
        title: `craft_doc_read: ${rawLookup}`,
        output: '目标手艺指南未通过路径安全守卫校验（疑似越界或软链接），已拒绝读取。',
        metadata: {
          ok: false,
          found: false,
          reason: 'path-guard-rejected',
          docId: matched.craftId,
          slug: matched.slug,
        },
      };
    }

    const raw = readFileSync(matched.filePath, 'utf-8');
    const { frontmatter, body } = parseCraftMd(raw);
    const fmRec = frontmatter as Record<string, unknown>;
    const title = extractCraftDocTitle(body, fmRec, matched.craftId);

    if (
      !allowAdult &&
      isCraftDocAdultOnly(
        matched.craftId,
        matched.filePath,
        matched.sourceKind,
        fmRec,
        raw,
        title,
        bundledScopes,
      )
    ) {
      return {
        title: `craft_doc_read: ${matched.craftId}`,
        output: '目标手艺指南属于限制级（adult_only）手艺内容，当前全龄/公开轨道禁止读取。',
        metadata: {
          ok: false,
          found: false,
          reason: 'rating-track-restricted',
          docId: matched.craftId,
          slug: matched.slug,
          locale: targetLocale,
          allowAdult: false,
        },
      };
    }

    const craftType = typeof fmRec.craft_type === 'string' ? fmRec.craft_type.trim() : undefined;
    const tags = Array.isArray(fmRec.tags)
      ? fmRec.tags
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim())
      : [];
    const safeBody = allowAdult
      ? raw
      : stripRestrictedTextBlocks(raw, { stripAuthorOnly: false, stripAdultOnly: true });

    return {
      title: `craft_doc_read: ${title}`,
      output: safeBody,
      metadata: {
        ok: true,
        found: true,
        docId: matched.craftId,
        slug: matched.slug,
        title,
        locale: targetLocale,
        source: matched.sourceKind,
        allowAdult,
        ...(craftType ? { craftType } : {}),
        tags,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, rawLookup }, 'craft_doc_read failed');
    return {
      title: 'craft_doc_read',
      output: `手艺指南整篇回读失败：${msg}`,
      metadata: { ok: false, found: false, error: msg },
    };
  }
};
