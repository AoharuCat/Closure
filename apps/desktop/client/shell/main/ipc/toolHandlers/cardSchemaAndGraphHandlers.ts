import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import * as yaml from 'yaml';
import { z } from 'zod';
import { registerGuardedIpc } from '../../security/guardedIpc';
import {
  BUILTIN_CARD_PRESET_PACKS,
  CARD_SCHEMA_RELATIVE_PATH,
  applyCardSchemaActions,
  assetCardTypeSchema,
  assetCardsSchema,
  cardSchemaActionSchema,
  cardSchemaSpecSchema,
  getBuiltinCardPresetPack,
  isAdultOnlyAssetCard,
  listBuiltinCardPresetPacks,
  normalizeCardCategoryId,
  projectDocumentSchema,
  requireProjectDocumentLenient,
  relationshipEdgeSchema,
  relationshipGraphSchema,
  relationshipNodeSchema,
  resolveApplicableCustomFields,
  writingRulesConfigSchema,
  type AssetCard,
  type CardSchemaActionInput,
  type CardSchemaSpec,
  type RelationshipGraph,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { onFieldEdited } from '../../sync';
import { commitPreparedFieldEdit } from './nativeCreativeFieldApply';
import { withProjectLock } from '../../fs/projectWriteLock';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  readNativeChapterProjectDocumentWithSha,
  type NativeChapterSourceMutation,
} from '../../runtime/nativeChapterSourceReceipt';
import { assertSafePath, assertWithinProject, assertWritableSafePath } from '../../core/pathGuard';
import {
  assertSenderBoundToProject,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../../core/showcaseExecutionPolicy';
import { effectApplied, effectNoOp } from './effectEvidence';
import { relationshipGraphUpdateInputSchema } from './relationshipGraphSchemas';
import {
  isRestrictedJsonRecord,
  stripRestrictedTextBlocks,
} from '../../core/restrictedBlockSanitizer';
import { isAuthoritativeDualTrackHybridProject } from './writingRulesAndBatchHandlers';
import type { ToolHandler } from './types';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Synchronously load and validate `<project>/settings/writing-rules.json` if present. */
export function readWritingRulesSync(projectDir: string): WritingRulesConfig | null {
  if (!projectDir || !projectDir.trim()) return null;
  const rulesPath = path.resolve(projectDir, 'settings', 'writing-rules.json');
  if (!existsSync(rulesPath)) return null;
  try {
    const parsed = writingRulesConfigSchema.safeParse(JSON.parse(readFileSync(rulesPath, 'utf-8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Resolve and path-guard `<project>/.closure/setting/card-schema.yaml` (`write` enforces `assertWritableSafePath`). */
export function resolveCardSchemaPath(projectDir: string, mode: 'read' | 'write' = 'read'): string {
  if (mode === 'write') assertWritableSafePath(projectDir);
  else assertSafePath(projectDir);
  const schemaPath = path.resolve(projectDir, CARD_SCHEMA_RELATIVE_PATH);
  assertWithinProject(projectDir, schemaPath);
  if (mode === 'write') assertWritableSafePath(schemaPath);
  return schemaPath;
}

/**
 * Resolve authoritative adult-track permission for card schema operations.
 * - Always delegates to main-process `resolveProjectEffectiveRatingTrack` (Fail-Closed on `00000` / `public_serialized` / public chapter).
 * - Only book-level GUI Settings IPC (`bookSettingsGui: true`, non-`00000`, no chapter scope) honors 7A `dual_track_hybrid` access.
 */
function resolveCardSchemaAllowAdult(
  projectDir: string,
  options?: { readContext?: unknown; bookSettingsGui?: boolean },
): boolean {
  if (!projectDir || !projectDir.trim()) return false;
  if (isShowcaseSandboxTarget({ projectDir })) return false;
  if (
    resolveProjectEffectiveRatingTrack(projectDir, { readContext: options?.readContext }).allowAdult
  ) {
    return true;
  }
  return options?.bookSettingsGui === true && isAuthoritativeDualTrackHybridProject(projectDir);
}

/** Authoritative single-source check for adult card presets/fields under `EffectiveRatingTrack` (no blind `dual_track_hybrid` unlock). */
export function isProjectAdultUnlockedSync(projectDir: string, readContext?: unknown): boolean {
  return resolveCardSchemaAllowAdult(projectDir, { readContext });
}

const normCatId = (id: string): string => normalizeCardCategoryId(id).toLowerCase();

/** Strip `adultOnly` preset IDs, custom categories, and custom fields when `allowAdult === false`. */
export function sanitizeCardSchemaForTrack(
  spec: CardSchemaSpec,
  allowAdult: boolean,
): CardSchemaSpec {
  if (allowAdult) return spec;
  const adultPresetIds = new Set(
    BUILTIN_CARD_PRESET_PACKS.filter((p) => p.adultOnly).map((p) => p.id),
  );
  const adultCatIds = new Set(
    spec.customCategories.filter((c) => c.adultOnly).map((c) => normCatId(c.id)),
  );
  return {
    ...spec,
    appliedPresetIds: spec.appliedPresetIds.filter((id) => !adultPresetIds.has(id)),
    customCategories: spec.customCategories.filter((c) => !c.adultOnly),
    customFields: spec.customFields.filter(
      (f) =>
        !f.adultOnly &&
        !(
          Array.isArray(f.appliesTo) &&
          f.appliesTo.length > 0 &&
          f.appliesTo.every((t) => adultCatIds.has(normCatId(String(t))))
        ),
    ),
  };
}

/** Read `<project>/.closure/setting/card-schema.yaml` safely without requiring `allowPath` registration (for read/projection callers). */
export function readCardSchemaOptionalSync(projectDir: string): CardSchemaSpec {
  if (!projectDir || !projectDir.trim()) {
    return cardSchemaSpecSchema.parse({});
  }
  const schemaPath = path.resolve(projectDir, CARD_SCHEMA_RELATIVE_PATH);
  assertWithinProject(projectDir, schemaPath);
  if (!existsSync(schemaPath)) {
    return cardSchemaSpecSchema.parse({});
  }
  const raw = readFileSync(schemaPath, 'utf-8');
  if (!raw.trim()) {
    return cardSchemaSpecSchema.parse({});
  }
  const parsed = yaml.parse(raw);
  return cardSchemaSpecSchema.parse(parsed ?? {});
}

/** Read `<project>/.closure/setting/card-schema.yaml` safely (requires allowed project path); absent file returns an empty valid spec. */
export function readCardSchemaSync(projectDir: string): CardSchemaSpec {
  resolveCardSchemaPath(projectDir);
  return readCardSchemaOptionalSync(projectDir);
}

/** Persist normalized `card-schema.yaml` atomically (call inside `withProjectLock`). */
export function writeCardSchemaSync(projectDir: string, spec: CardSchemaSpec): CardSchemaSpec {
  const schemaPath = resolveCardSchemaPath(projectDir, 'write');
  const validated = cardSchemaSpecSchema.parse(spec);
  const dir = path.dirname(schemaPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const text = yaml.stringify(validated, { lineWidth: 120, aliasDuplicateObjects: false });
  atomicWriteFileSync(schemaPath, text, 'utf-8');
  return validated;
}

function assertSchemaAdultConstraints(spec: CardSchemaSpec, allowAdult: boolean): void {
  if (allowAdult) return;
  for (const presetId of spec.appliedPresetIds) {
    if (BUILTIN_CARD_PRESET_PACKS.find((p) => p.id === presetId)?.adultOnly) {
      throw new Error(
        `CARD_SCHEMA_ADULT_UNLOCK_REQUIRED: preset "${presetId}" requires adult track unlock`,
      );
    }
  }
  for (const cat of spec.customCategories) {
    if (cat.adultOnly)
      throw new Error(
        `CARD_SCHEMA_ADULT_UNLOCK_REQUIRED: category "${cat.id}" requires adult track unlock`,
      );
  }
  for (const field of spec.customFields) {
    if (field.adultOnly)
      throw new Error(
        `CARD_SCHEMA_ADULT_UNLOCK_REQUIRED: field "${field.key}" requires adult track unlock`,
      );
  }
}

async function applyCardSchemaActionsLocked(
  projectDir: string,
  actions: readonly CardSchemaActionInput[],
  allowAdult: boolean,
): Promise<{ ok: true; schema: CardSchemaSpec } | { ok: false; code: string; message: string }> {
  const parsedActions: CardSchemaActionInput[] = [];
  for (const rawAction of actions) {
    const parsedAction = cardSchemaActionSchema.safeParse(rawAction);
    if (!parsedAction.success) {
      return {
        ok: false,
        code: 'CARD_SCHEMA_INVALID_ACTION',
        message: `Schema 动作格式不合法：${parsedAction.error.message}`,
      };
    }
    const action = parsedAction.data;
    parsedActions.push(action);
    if (action.op === 'apply_preset') {
      const packExists = BUILTIN_CARD_PRESET_PACKS.find((p) => p.id === action.presetId);
      if (!packExists)
        return {
          ok: false,
          code: 'CARD_PRESET_NOT_FOUND',
          message: `未找到预设包 "${action.presetId}"。`,
        };
      if (packExists.adultOnly && !allowAdult) {
        return {
          ok: false,
          code: 'CARD_SCHEMA_ADULT_UNLOCK_REQUIRED',
          message: `预设包 "${action.presetId}"（仅限成人轨道）未解锁。`,
        };
      }
    } else if (
      ((action.op === 'add_category' || action.op === 'upsert_category') &&
        action.category.adultOnly &&
        !allowAdult) ||
      ((action.op === 'add_field' || action.op === 'upsert_field') &&
        action.field.adultOnly &&
        !allowAdult)
    ) {
      return {
        ok: false,
        code: 'CARD_SCHEMA_ADULT_UNLOCK_REQUIRED',
        message: 'adultOnly 字段或分类需要当前作用域启用成人创作轨道。',
      };
    }
  }

  return withProjectLock(projectDir, () => {
    const current = readCardSchemaSync(projectDir);
    if (!allowAdult) {
      const existingAdultCatIds = new Set(
        current.customCategories.filter((c) => c.adultOnly).map((c) => normCatId(c.id)),
      );
      const existingAdultFieldKeys = new Set(
        current.customFields.filter((f) => f.adultOnly).map((f) => f.key.trim()),
      );
      for (const action of parsedActions) {
        const rec = action as Record<string, unknown>;
        const catId =
          typeof rec.categoryId === 'string'
            ? rec.categoryId
            : isPlainRecord(rec.category) && typeof rec.category.id === 'string'
              ? rec.category.id
              : undefined;
        const fieldKey =
          typeof rec.fieldKey === 'string'
            ? rec.fieldKey
            : typeof rec.key === 'string'
              ? rec.key
              : isPlainRecord(rec.field) && typeof rec.field.key === 'string'
                ? rec.field.key
                : undefined;
        const appliesTo = Array.isArray(rec.appliesTo)
          ? rec.appliesTo
          : isPlainRecord(rec.field) && Array.isArray(rec.field.appliesTo)
            ? rec.field.appliesTo
            : isPlainRecord(rec.patch) && Array.isArray(rec.patch.appliesTo)
              ? rec.patch.appliesTo
              : [];
        const touchesAdultCat = appliesTo.some(
          (t) => typeof t === 'string' && existingAdultCatIds.has(normCatId(t)),
        );
        if (
          (catId && existingAdultCatIds.has(normCatId(catId))) ||
          (fieldKey && existingAdultFieldKeys.has(fieldKey.trim())) ||
          touchesAdultCat
        ) {
          return {
            ok: false as const,
            code: 'CARD_SCHEMA_ADULT_UNLOCK_REQUIRED',
            message: '公开轨道禁止读取、探测或修改 adultOnly 分类/字段。',
          };
        }
      }
    }
    const next = applyCardSchemaActions(current, parsedActions, {
      allowAdult,
      now: new Date().toISOString(),
    });
    const saved = writeCardSchemaSync(projectDir, next);
    return { ok: true as const, schema: saved };
  });
}

// ── Tool 1: card_schema_read ──

const cardSchemaReadInputSchema = z
  .object({
    cardType: assetCardTypeSchema.optional(),
    customCategory: z.string().min(1).optional(),
    includePresets: z.boolean().default(true),
  })
  .strict();

export const cardSchemaReadHandler: ToolHandler = async (ctx) => {
  if (ctx.readContext?.h.kind === 'unavailable') {
    const rawReason = ctx.readContext.h.reason ?? 'unknown';
    return {
      title: '读取自定义设定卡 Schema',
      output: `当前阅读范围不可用（${rawReason}）。请确认阅读范围后再查询。`,
      metadata: {
        ok: false,
        isError: true,
        reason: `read-context-unavailable:${rawReason}`,
        readContextStatus: 'unavailable',
      },
    };
  }
  const parsed = cardSchemaReadInputSchema.safeParse(ctx.params ?? {});
  if (!parsed.success) {
    return {
      title: '读取自定义设定卡 Schema',
      output: `参数错误：${parsed.error.message}`,
      metadata: { ok: false, isError: true, reason: 'invalid-params' },
    };
  }
  const adultUnlocked = resolveCardSchemaAllowAdult(ctx.projectDir, {
    readContext: ctx.readContext,
  });
  const schema = sanitizeCardSchemaForTrack(readCardSchemaSync(ctx.projectDir), adultUnlocked);
  const availablePresets = parsed.data.includePresets
    ? listBuiltinCardPresetPacks({ allowAdult: adultUnlocked }).map((p) => ({
        id: p.id,
        name: p.name,
        summary: p.summary,
        categoryCount: p.customCategories.length,
        fieldCount: p.customFields.length,
        ...(p.adultOnly ? { adultOnly: true } : {}),
      }))
    : undefined;
  const applicableFields = parsed.data.cardType
    ? resolveApplicableCustomFields(schema, {
        type: parsed.data.cardType,
        customCategory: parsed.data.customCategory,
      })
    : undefined;

  const lines = [
    `当前自定义设定卡 Schema（${CARD_SCHEMA_RELATIVE_PATH}）：`,
    `- 已挂载预设包 (${schema.appliedPresetIds.length})：${schema.appliedPresetIds.join(', ') || '无'}`,
    `- 自定义分类 (${schema.customCategories.length})：${schema.customCategories.map((c) => `${c.id}(${c.label})`).join(', ') || '无'}`,
    `- 自定义字段 (${schema.customFields.length})：${schema.customFields.map((f) => `${f.key}[${f.control}/${f.lockPolicy}]`).join(', ') || '无'}`,
    `- 成人预设轨道：${adultUnlocked ? '已解锁' : '未解锁'}`,
  ];
  if (applicableFields) {
    lines.push(
      `- 适用字段 (${parsed.data.cardType}${parsed.data.customCategory ? `/${parsed.data.customCategory}` : ''})：${applicableFields.map((f) => f.key).join(', ') || '无'}`,
    );
  }

  return {
    title: '读取自定义设定卡 Schema',
    output: lines.join('\n'),
    metadata: {
      ok: true,
      schema,
      adultUnlocked,
      ...(availablePresets ? { availablePresets } : {}),
      ...(applicableFields ? { applicableFields } : {}),
    },
  };
};

// ── Tool 2: card_schema_update ──

const cardSchemaUpdateInputSchema = z
  .object({
    actions: z.array(cardSchemaActionSchema).min(1).max(64),
  })
  .strict();

export const cardSchemaUpdateHandler: ToolHandler = async (ctx) => {
  const parsed = cardSchemaUpdateInputSchema.safeParse(ctx.params);
  if (!parsed.success) {
    return {
      title: '更新自定义设定卡 Schema',
      output: `参数校验失败：${parsed.error.message}`,
      metadata: { ok: false, isError: true, reason: 'invalid-params' },
      ...effectNoOp('card_schema_update', 'invalid-params'),
    };
  }
  try {
    const allowAdult = resolveCardSchemaAllowAdult(ctx.projectDir, {
      readContext: ctx.readContext,
    });
    const result = await applyCardSchemaActionsLocked(
      ctx.projectDir,
      parsed.data.actions,
      allowAdult,
    );
    if (!result.ok) {
      return {
        title: '更新自定义设定卡 Schema',
        output: result.message,
        metadata: { ok: false, isError: true, code: result.code, reason: result.code },
        ...effectNoOp('card_schema_update', result.code),
      };
    }
    const visibleSchema = sanitizeCardSchemaForTrack(result.schema, allowAdult);
    return {
      title: '更新自定义设定卡 Schema',
      output: `已更新 ${CARD_SCHEMA_RELATIVE_PATH}：共执行 ${parsed.data.actions.length} 项变更（当前含 ${visibleSchema.customCategories.length} 个分类、${visibleSchema.customFields.length} 个字段）。`,
      metadata: {
        ok: true,
        schema: visibleSchema,
        appliedCount: parsed.data.actions.length,
      },
      ...effectApplied('card_schema_update'),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      title: '更新自定义设定卡 Schema',
      output: `Schema 更新失败：${message}`,
      metadata: { ok: false, isError: true, reason: 'schema-update-failed', error: message },
    };
  }
};

// ── Tool 3: relationship_graph_update ──

function createRelationshipGraphHandler(
  receiptToolId: 'relationship_graph_update' | 'relationship_graph_apply',
): ToolHandler {
  return async (ctx) => {
    const parsed = relationshipGraphUpdateInputSchema.safeParse(ctx.params);
    if (!parsed.success) {
      return {
        title: '更新角色关系图',
        output: `参数校验失败：${parsed.error.message}`,
        metadata: { ok: false, isError: true, reason: 'invalid-params' },
        ...effectNoOp(receiptToolId, 'invalid-params'),
      };
    }

    let effectStarted = false;
    try {
      return await withProjectLock(ctx.projectDir, async () => {
        const native = await assertNativeChapterSourceCurrent(ctx.projectDir);
        const before = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
        const { doc } = before;
        const parsedDoc = requireProjectDocumentLenient(doc, 'createRelationshipGraphHandler');
        if (parsedDoc.field_metadata?.relationship_graph?.locked) {
          return {
            title: '更新角色关系图',
            output: '角色关系图字段已被作者锁定（relationship_graph.locked），拒绝 AI 修改。',
            metadata: {
              ok: false,
              isError: true,
              code: 'FIELD_LOCKED',
              reason: 'relationship-graph-locked',
            },
            ...effectNoOp(receiptToolId, 'relationship-graph-locked'),
          };
        }

        const cards = assetCardsSchema.parse(parsedDoc.asset_cards ?? []);
        const cardById = new Map(cards.map((c) => [c.id, c]));
        const graph: RelationshipGraph = structuredClone(
          relationshipGraphSchema.parse(parsedDoc.relationship_graph ?? { nodes: [], edges: [] }),
        );
        const allowAdult = resolveCardSchemaAllowAdult(ctx.projectDir, {
          readContext: ctx.readContext,
        });
        const cardSchema = allowAdult ? null : readCardSchemaOptionalSync(ctx.projectDir);
        const adultCardIds = new Set<string>();
        const adultNodeIds = new Set<string>();
        if (!allowAdult) {
          const rawCards = Array.isArray((doc as Record<string, unknown>).asset_cards)
            ? ((doc as Record<string, unknown>).asset_cards as unknown[])
            : [];
          const rawById = new Map<string, Record<string, unknown>>();
          for (const rc of rawCards)
            if (isPlainRecord(rc) && typeof rc.id === 'string') rawById.set(rc.id, rc);
          for (const c of cards) {
            const rawC = rawById.get(c.id);
            if (
              isAdultOnlyAssetCard(c, cardSchema) ||
              (rawC &&
                (isAdultOnlyAssetCard(rawC, cardSchema) ||
                  isRestrictedJsonRecord(rawC, ADULT_PRUNE_OPTS)))
            ) {
              adultCardIds.add(c.id);
            }
          }
          const rawNodes =
            isPlainRecord((doc as Record<string, unknown>).relationship_graph) &&
            Array.isArray(
              ((doc as Record<string, unknown>).relationship_graph as Record<string, unknown>)
                .nodes,
            )
              ? (((doc as Record<string, unknown>).relationship_graph as Record<string, unknown>)
                  .nodes as unknown[])
              : [];
          const rawNodeById = new Map<string, Record<string, unknown>>();
          for (const rn of rawNodes)
            if (isPlainRecord(rn) && typeof rn.id === 'string') rawNodeById.set(rn.id, rn);
          for (const n of graph.nodes) {
            const rn = rawNodeById.get(n.id);
            if (
              adultCardIds.has(n.assetCardId) ||
              (rn &&
                (isAdultOnlyAssetCard(rn, cardSchema) ||
                  isRestrictedJsonRecord(rn, ADULT_PRUNE_OPTS))) ||
              stripRestrictedTextBlocks(n.label, ADULT_PRUNE_OPTS) !== n.label
            ) {
              adultNodeIds.add(n.id);
              adultCardIds.add(n.assetCardId);
            }
          }
        }
        const isAdultEdgePayload = (edgeRec: Record<string, unknown>): boolean => {
          if (allowAdult) return false;
          const fromId =
            typeof edgeRec.from === 'string'
              ? edgeRec.from
              : typeof edgeRec.fromCardId === 'string'
                ? edgeRec.fromCardId
                : '';
          const toId =
            typeof edgeRec.to === 'string'
              ? edgeRec.to
              : typeof edgeRec.toCardId === 'string'
                ? edgeRec.toCardId
                : '';
          const pId =
            typeof edgeRec.perspectiveCardId === 'string' ? edgeRec.perspectiveCardId : '';
          return (
            adultNodeIds.has(fromId) ||
            adultNodeIds.has(toId) ||
            adultCardIds.has(fromId) ||
            adultCardIds.has(toId) ||
            (Boolean(pId) && adultCardIds.has(pId)) ||
            isAdultOnlyAssetCard(edgeRec, cardSchema) ||
            isRestrictedJsonRecord(edgeRec, ADULT_PRUNE_OPTS) ||
            edgeRec.visibility === 'adult_only' ||
            (typeof edgeRec.label === 'string' &&
              stripRestrictedTextBlocks(edgeRec.label, ADULT_PRUNE_OPTS) !== edgeRec.label)
          );
        };

        const assertCardUnlocked = (cardId: string) => {
          if (!allowAdult && adultCardIds.has(cardId))
            throw new Error(`endpoint-card-unavailable:${cardId}`);
          const card = cardById.get(cardId);
          if (!card || card.status === 'deprecated') {
            throw new Error(`endpoint-card-unavailable:${cardId}`);
          }
          if (
            card.locked ||
            card.status === 'locked' ||
            parsedDoc.field_metadata?.asset_cards?.locked
          ) {
            throw new Error(`endpoint-card-locked:${cardId}`);
          }
          return card;
        };

        const ensureNodeForCard = (cardId: string): RelationshipGraph['nodes'][number] => {
          const card = assertCardUnlocked(cardId);
          const existing = graph.nodes.filter((n) => n.assetCardId === cardId);
          if (existing.length > 1) {
            throw new Error(`character-node-mapping-ambiguous:${cardId}`);
          }
          if (existing.length === 1) {
            if (existing[0].locked) throw new Error(`endpoint-node-locked:${existing[0].id}`);
            return existing[0];
          }
          const created = relationshipNodeSchema.parse({
            id: randomUUID(),
            assetCardId: card.id,
            label: card.name,
            type: card.type,
            locked: false,
          });
          graph.nodes.push(created);
          return created;
        };

        const assertNodeEditable = (nodeId: string): RelationshipGraph['nodes'][number] => {
          if (!allowAdult && adultNodeIds.has(nodeId))
            throw new Error(`graph-node-missing:${nodeId}`);
          const node = graph.nodes.find((n) => n.id === nodeId);
          if (!node) throw new Error(`graph-node-missing:${nodeId}`);
          if (node.locked) throw new Error(`endpoint-node-locked:${nodeId}`);
          assertCardUnlocked(node.assetCardId);
          return node;
        };

        const adultEdgeIds = allowAdult
          ? new Set<string>()
          : new Set(
              graph.edges
                .filter((e) => isAdultEdgePayload(e as Record<string, unknown>))
                .map((e) => e.id),
            );
        const remappedNodeIds = new Map<string, string>();
        const resolveBatchNodeId = (id: string): string => remappedNodeIds.get(id) ?? id;
        for (const action of parsed.data.actions) {
          switch (action.op) {
            case 'add_node': {
              const card = assertCardUnlocked(action.node.assetCardId);
              if (
                !allowAdult &&
                action.node.label &&
                stripRestrictedTextBlocks(action.node.label, ADULT_PRUNE_OPTS) !== action.node.label
              ) {
                throw new Error('adult-track-restricted');
              }
              if (graph.nodes.some((n) => n.assetCardId === card.id)) {
                throw new Error(`node-for-card-already-exists:${card.id}`);
              }
              let nodeId = action.node.id ?? randomUUID();
              if (!allowAdult && adultNodeIds.has(nodeId)) {
                const allocated = randomUUID();
                remappedNodeIds.set(nodeId, allocated);
                nodeId = allocated;
              } else if (graph.nodes.some((n) => n.id === nodeId)) {
                throw new Error(`node-id-already-exists:${nodeId}`);
              }
              graph.nodes.push(
                relationshipNodeSchema.parse({
                  id: nodeId,
                  assetCardId: card.id,
                  label: action.node.label ?? card.name,
                  type: action.node.type ?? card.type,
                  locked: action.node.locked ?? false,
                }),
              );
              break;
            }
            case 'update_node': {
              const node = assertNodeEditable(resolveBatchNodeId(action.nodeId));
              if (
                !allowAdult &&
                action.patch.label &&
                stripRestrictedTextBlocks(action.patch.label, ADULT_PRUNE_OPTS) !==
                  action.patch.label
              ) {
                throw new Error('adult-track-restricted');
              }
              const updated = relationshipNodeSchema.parse({
                ...node,
                ...(action.patch.label !== undefined ? { label: action.patch.label } : {}),
                ...(action.patch.type !== undefined ? { type: action.patch.type } : {}),
                ...(action.patch.locked !== undefined ? { locked: action.patch.locked } : {}),
              });
              const idx = graph.nodes.findIndex((n) => n.id === node.id);
              graph.nodes[idx] = updated;
              break;
            }
            case 'remove_node': {
              const targetId = resolveBatchNodeId(action.nodeId);
              assertNodeEditable(targetId);
              graph.nodes = graph.nodes.filter((n) => n.id !== targetId);
              graph.edges = graph.edges.filter((e) => e.from !== targetId && e.to !== targetId);
              break;
            }
            case 'add_edge': {
              const fromNode = action.edge.from
                ? assertNodeEditable(resolveBatchNodeId(action.edge.from))
                : ensureNodeForCard(action.edge.fromCardId!);
              const toNode = action.edge.to
                ? assertNodeEditable(resolveBatchNodeId(action.edge.to))
                : ensureNodeForCard(action.edge.toCardId!);
              if (action.edge.perspectiveCardId) {
                assertCardUnlocked(action.edge.perspectiveCardId);
              }
              if (
                isAdultEdgePayload({
                  ...(action.edge as Record<string, unknown>),
                  from: fromNode.id,
                  to: toNode.id,
                })
              ) {
                throw new Error('adult-track-restricted');
              }
              let edgeId = action.edge.id ?? randomUUID();
              if (!allowAdult && adultEdgeIds.has(edgeId)) {
                edgeId = randomUUID();
              } else if (graph.edges.some((e) => e.id === edgeId)) {
                throw new Error(`edge-already-exists:${edgeId}`);
              }
              const edge: RelationshipGraph['edges'][number] = relationshipEdgeSchema.parse({
                id: edgeId,
                from: fromNode.id,
                to: toNode.id,
                relationType: action.edge.relationType,
                ...(action.edge.label !== undefined ? { label: action.edge.label } : {}),
                ...(action.edge.strength !== undefined ? { strength: action.edge.strength } : {}),
                ...(action.edge.polarity !== undefined ? { polarity: action.edge.polarity } : {}),
                ...(action.edge.visibility !== undefined
                  ? { visibility: action.edge.visibility }
                  : {}),
                ...(action.edge.sourceRefs !== undefined
                  ? { sourceRefs: action.edge.sourceRefs }
                  : {}),
                ...(action.edge.originalRelationType !== undefined
                  ? { originalRelationType: action.edge.originalRelationType }
                  : {}),
                ...(action.edge.direction !== undefined
                  ? { direction: action.edge.direction }
                  : {}),
                ...(action.edge.assertionKind !== undefined
                  ? { assertionKind: action.edge.assertionKind }
                  : {}),
                ...(action.edge.perspectiveCardId !== undefined
                  ? { perspectiveCardId: action.edge.perspectiveCardId }
                  : {}),
              });
              graph.edges.push(edge);
              break;
            }
            case 'update_edge': {
              const idx = graph.edges.findIndex((e) => e.id === action.edgeId);
              if (idx === -1) throw new Error(`edge-missing:${action.edgeId}`);
              const current = graph.edges[idx];
              if (isAdultEdgePayload(current as Record<string, unknown>))
                throw new Error(`edge-missing:${action.edgeId}`);
              if (isAdultEdgePayload(action.patch as Record<string, unknown>))
                throw new Error('adult-track-restricted');
              assertNodeEditable(current.from);
              assertNodeEditable(current.to);
              if (current.perspectiveCardId) assertCardUnlocked(current.perspectiveCardId);
              if (action.patch.perspectiveCardId)
                assertCardUnlocked(action.patch.perspectiveCardId);
              const nextEdgeRecord: Record<string, unknown> = { ...current };
              for (const [k, v] of Object.entries(action.patch)) {
                if (v === null) delete nextEdgeRecord[k];
                else if (v !== undefined) nextEdgeRecord[k] = v;
              }
              if (
                action.patch.relationType !== undefined &&
                action.patch.relationType !== 'custom'
              ) {
                delete nextEdgeRecord.originalRelationType;
              }
              graph.edges[idx] = relationshipEdgeSchema.parse(nextEdgeRecord);
              break;
            }
            case 'remove_edge': {
              const idx = graph.edges.findIndex((e) => e.id === action.edgeId);
              if (idx === -1) throw new Error(`edge-missing:${action.edgeId}`);
              const current = graph.edges[idx];
              if (isAdultEdgePayload(current as Record<string, unknown>))
                throw new Error(`edge-missing:${action.edgeId}`);
              assertNodeEditable(current.from);
              assertNodeEditable(current.to);
              graph.edges.splice(idx, 1);
              break;
            }
          }
        }

        const validatedGraph = relationshipGraphSchema.parse(graph);
        const docCheck = projectDocumentSchema.safeParse({
          ...doc,
          relationship_graph: validatedGraph,
        });
        if (!docCheck.success)
          return {
            title: '更新角色关系图',
            output: `关系图更新被拒（整书项目契约校验失败）：${docCheck.error.message}`,
            metadata: { ok: false, isError: true, reason: 'document-schema-invalid' },
            ...effectNoOp(receiptToolId, 'document-schema-invalid'),
          };
        const sync = await import('../../sync');
        commitPreparedFieldEdit(
          { ...sync, onFieldEdited: sync.onFieldEdited ?? onFieldEdited },
          ctx.projectDir,
          'relationship_graph',
          validatedGraph,
          { source: 'agent', reason: parsed.data.reason ?? '更新角色关系图节点与边' },
          () => {
            native?.markEffectStarted();
            effectStarted = true;
          },
        );
        let mutation: NativeChapterSourceMutation | undefined;
        if (native) {
          const after = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
          mutation = nativeChapterCreativeMutations('relationship_graph', before.doc, after.doc, {
            before,
            after,
          });
          await native.recordSourceMutation(mutation);
        }
        const visibleGraph = allowAdult
          ? validatedGraph
          : {
              ...validatedGraph,
              nodes: validatedGraph.nodes.filter(
                (n) => !adultNodeIds.has(n.id) && !adultCardIds.has(n.assetCardId),
              ),
              edges: validatedGraph.edges.filter(
                (e) => !isAdultEdgePayload(e as Record<string, unknown>),
              ),
            };
        return {
          title: '更新角色关系图',
          output: `已更新角色关系图（共执行 ${parsed.data.actions.length} 项操作，当前节点 ${visibleGraph.nodes.length} 个、关系边 ${visibleGraph.edges.length} 条）。`,
          metadata: {
            ok: true,
            graph: visibleGraph,
            nodeCount: visibleGraph.nodes.length,
            edgeCount: visibleGraph.edges.length,
            appliedCount: parsed.data.actions.length,
            ...(mutation !== undefined ? { nativeChapterSourceMutation: mutation } : {}),
          },
          ...effectApplied(receiptToolId),
        };
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isLocked = message.includes('locked') || message.includes('LOCKED');
      const reason = isLocked ? 'relationship-endpoint-locked' : 'relationship-graph-update-failed';
      return {
        title: '更新角色关系图',
        output: `关系图更新被拒：${message}`,
        metadata: {
          ok: false,
          isError: true,
          reason,
          ...(isLocked ? { code: 'LOCKED_CARD_PROTECTED' } : {}),
          ...(effectStarted ? { nativeChapterSourceMutationUncertain: true } : {}),
          error: message,
        },
        ...(!effectStarted
          ? effectNoOp(receiptToolId, isLocked ? reason : 'relationship-graph-update-rejected')
          : {}),
      };
    }
  };
}

export const relationshipGraphUpdateHandler = createRelationshipGraphHandler(
  'relationship_graph_update',
);
export const relationshipGraphApplyHandler = createRelationshipGraphHandler(
  'relationship_graph_apply',
);
// ── IPC Registration: setting:get-card-schema / setting:save-card-schema / setting:apply-card-preset ──

function handleIdempotent<TArgs extends unknown[] = unknown[], TResult = unknown>(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult | Promise<TResult>,
): void {
  registerGuardedIpc<TArgs, TResult>(channel, {
    frame: 'main',
    idempotent: true,
    handler: listener,
  });
}

const getCardSchemaIpcInputSchema = z.union([
  z
    .string()
    .min(1)
    .transform(
      (
        projectPath,
      ): { projectPath: string; cardType?: AssetCard['type']; customCategory?: string } => ({
        projectPath,
      }),
    ),
  z
    .object({
      projectPath: z.string().min(1),
      cardType: assetCardTypeSchema.optional(),
      customCategory: z.string().min(1).optional(),
    })
    .strict(),
]);

const saveCardSchemaIpcInputSchema = z
  .object({ projectPath: z.string().min(1), schema: z.unknown() })
  .strict();
const applyCardPresetIpcInputSchema = z
  .object({ projectPath: z.string().min(1), presetId: z.string().min(1) })
  .strict();

export function registerCardSchemaIpc(): void {
  handleIdempotent('setting:get-card-schema', async (event, rawInput: unknown) => {
    const parsed = getCardSchemaIpcInputSchema.parse(rawInput);
    assertSenderBoundToProject(event, {
      projectDir: parsed.projectPath,
      channel: 'setting:get-card-schema',
    });
    assertSafePath(parsed.projectPath);
    const adultUnlocked = resolveCardSchemaAllowAdult(parsed.projectPath, {
      bookSettingsGui: true,
    });
    const schema = sanitizeCardSchemaForTrack(
      readCardSchemaSync(parsed.projectPath),
      adultUnlocked,
    );
    const availablePresets = listBuiltinCardPresetPacks({ allowAdult: adultUnlocked });
    const applicableFields = parsed.cardType
      ? resolveApplicableCustomFields(schema, {
          type: parsed.cardType,
          customCategory: parsed.customCategory,
        })
      : undefined;
    return {
      ok: true as const,
      schema,
      adultUnlocked,
      availablePresets,
      ...(applicableFields ? { applicableFields } : {}),
    };
  });

  handleIdempotent('setting:save-card-schema', async (event, rawInput: unknown) => {
    const parsed = saveCardSchemaIpcInputSchema.parse(rawInput);
    assertSenderBoundToProject(event, {
      projectDir: parsed.projectPath,
      channel: 'setting:save-card-schema',
    });
    assertWritableSafePath(parsed.projectPath);
    const allowAdult = resolveCardSchemaAllowAdult(parsed.projectPath, { bookSettingsGui: true });
    const nextSchema = cardSchemaSpecSchema.parse(parsed.schema);
    assertSchemaAdultConstraints(nextSchema, allowAdult);
    const saved = await withProjectLock(parsed.projectPath, () =>
      writeCardSchemaSync(parsed.projectPath, {
        ...nextSchema,
        updatedAt: new Date().toISOString(),
      }),
    );
    return { ok: true as const, schema: sanitizeCardSchemaForTrack(saved, allowAdult) };
  });

  handleIdempotent('setting:apply-card-preset', async (event, rawInput: unknown) => {
    const parsed = applyCardPresetIpcInputSchema.parse(rawInput);
    assertSenderBoundToProject(event, {
      projectDir: parsed.projectPath,
      channel: 'setting:apply-card-preset',
    });
    assertWritableSafePath(parsed.projectPath);
    const allowAdult = resolveCardSchemaAllowAdult(parsed.projectPath, { bookSettingsGui: true });
    const result = await applyCardSchemaActionsLocked(
      parsed.projectPath,
      [{ op: 'apply_preset', presetId: parsed.presetId }],
      allowAdult,
    );
    if (!result.ok) return result;
    const preset = getBuiltinCardPresetPack(parsed.presetId, { allowAdult });
    return {
      ok: true as const,
      schema: sanitizeCardSchemaForTrack(result.schema, allowAdult),
      ...(preset ? { preset } : {}),
    };
  });
}
