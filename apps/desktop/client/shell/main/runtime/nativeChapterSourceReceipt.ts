import type {
  PiNativeChapterSourceReceipt,
  PiNativeOperationRef,
  PiNativeConsumedFileState,
  PiNativeSettingSource,
  AuthorProfileTargetWitness,
} from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { closeSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { z } from 'zod';
import {
  sha256,
  creativeSourceSchema,
  nativeChapterSourceMutationSchema,
  nativeChapterSourceTargetIdentity,
  type NativeChapterCreativeSource,
  type NativeChapterSourceMutation,
  type NativeChapterSourceTarget,
} from './nativeChapterSourceSchemas';
export {
  nativeChapterSourceMutationSchema,
  nativeChapterSourceTargetIdentity,
  type NativeChapterCreativeSource,
  type NativeChapterSourceMutation,
  type NativeChapterSourceTarget,
} from './nativeChapterSourceSchemas';
import { getProject } from '../db/projectRepository';
import { readWorldSourceProjection, type WorldSourceProjection } from '../db/worldStateRepository';
import { isProjectLockHeld, withProjectLock } from '../fs/projectWriteLock';
import { assertWithinProject } from '../ipc/pathGuard';
import {
  observeCreativeFieldBaseline,
  OVERVIEW_META_KEYS,
} from './researchAuthor/authorApplicationState';
import {
  captureNativeSettingSources,
  readNativeConsumedFile,
  nativeConsumedFileStateSchema,
} from './nativeConsumedFiles';
import { qualifyAuthorProfileTarget } from './researchAuthor/authorProfileScope';
import { canonicalJsonHash } from './storeRuntimeCore';
import type { BetterSqliteTransactionContext } from './piDurable/sqliteAdapter';
/** Main-only transport from the actual native callback; renderer metadata cannot supply it. */
export async function assertNativeChapterSourceCurrent(projectPath: string) {
  const { currentNativeToolOccurrence } = await import('./piDurable/nativeOperationTool');
  const current = currentNativeToolOccurrence();
  if (current === undefined) return undefined;
  if (path.resolve(current.operation.projectPath) !== path.resolve(projectPath)) {
    throw new NativeChapterSourceReceiptError('native-chapter-source-effect-project-mismatch');
  }
  await current.assertCurrent();
  return current;
}
const hashSourceFact = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));
export { nativeConsumedFileStateSchema } from './nativeConsumedFiles';
export interface NativeProjectDocumentTransition {
  readonly before: NativeChapterProjectDocumentRead;
  readonly after: NativeChapterProjectDocumentRead;
}
function documentTarget(
  transition: NativeProjectDocumentTransition,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): NativeChapterSourceTarget {
  if (
    hashSourceFact(transition.before.doc) !== hashSourceFact(before) ||
    hashSourceFact(transition.after.doc) !== hashSourceFact(after)
  )
    throw new NativeChapterSourceReceiptError('native-source-document-semantic-mismatch');
  return {
    kind: 'project-document',
    before: transition.before.source,
    after: transition.after.source,
  };
}

export function observeNativeChapterCreativeSource(
  doc: Record<string, unknown>,
  field: string,
): NativeChapterCreativeSource {
  const observed = observeCreativeFieldBaseline(doc, field);
  if (observed === undefined) throw new Error('native-chapter-source-field-unsupported');
  const key = field === 'outline' ? 'outline_v2' : field;
  return creativeSourceSchema.parse({ ...observed, present: Object.hasOwn(doc, key) });
}

export function nativeChapterWorldSource(projection: WorldSourceProjection): {
  valueSha256: string;
} {
  return { valueSha256: canonicalJsonHash(JSON.parse(JSON.stringify(projection))) };
}

export function readNativeChapterWorldSource(projectId: string): { valueSha256: string } {
  return nativeChapterWorldSource(readWorldSourceProjection(projectId));
}

/** Call before and after the synchronous writer, while holding its existing project lock. */
export function nativeChapterCreativeMutation(
  field: string,
  before: NativeChapterCreativeSource,
  doc: Record<string, unknown>,
): NativeChapterSourceTarget {
  return {
    kind: 'creative-field',
    field,
    before,
    after: observeNativeChapterCreativeSource(doc, field),
  };
}

export function nativeChapterCreativeMutations(
  field: string,
  beforeDoc: Record<string, unknown>,
  afterDoc: Record<string, unknown>,
  document?: NativeProjectDocumentTransition,
): NativeChapterSourceMutation {
  const fields = [...new Set([field, ...sourceFields])];
  const targets = fields.flatMap((key) => {
    const before = observeNativeChapterCreativeSource(beforeDoc, key);
    const after = observeNativeChapterCreativeSource(afterDoc, key);
    if (key === field && after.fieldVersion <= before.fieldVersion) {
      throw new NativeChapterSourceReceiptError('native-chapter-source-field-write-unproved');
    }
    return canonicalJsonHash(before) === canonicalJsonHash(after) && key !== field
      ? []
      : [{ kind: 'creative-field' as const, field: key, before, after }];
  });
  return nativeChapterSourceMutationSchema.parse({
    version: 1,
    targets: [
      ...targets,
      ...(document &&
      hashSourceFact(document.before.source) !== hashSourceFact(document.after.source)
        ? [documentTarget(document, beforeDoc, afterDoc)]
        : []),
    ],
  });
}

/** Exact native footprint; no unrelated schema normalization or identity changes. */
export function nativeFormalProjectMutation(
  kind: 'project-meta' | 'story-decisions',
  document: NativeProjectDocumentTransition,
): NativeChapterSourceMutation {
  const strip = (doc: Record<string, unknown>) => {
    const copy = structuredClone(doc);
    const meta = { ...(copy.meta as Record<string, unknown>) };
    delete meta.version;
    delete meta.updated_at;
    if (kind === 'project-meta') for (const key of OVERVIEW_META_KEYS) delete meta[key];
    copy.meta = meta;
    if (kind === 'story-decisions') {
      const novel = { ...(copy.novel as Record<string, unknown>) };
      delete novel.story_decisions;
      // The existing list writer creates its required empty novel container.
      if (
        document.before.doc.novel === undefined &&
        Object.keys(novel).every((key) => key === 'chapters') &&
        (!Object.hasOwn(novel, 'chapters') ||
          (Array.isArray(novel.chapters) && novel.chapters.length === 0))
      )
        delete copy.novel;
      else copy.novel = novel;
    }
    return copy;
  };
  const before = projectSource(document.before.doc),
    after = projectSource(document.after.doc);
  const oldVersion = (document.before.doc.meta as { version?: unknown })?.version;
  const newVersion = (document.after.doc.meta as { version?: unknown })?.version;
  if (
    typeof oldVersion !== 'number' ||
    newVersion !== oldVersion + 1 ||
    hashSourceFact(strip(document.before.doc)) !== hashSourceFact(strip(document.after.doc))
  ) {
    throw new NativeChapterSourceReceiptError('native-formal-project-footprint-unproved');
  }
  const semantic: NativeChapterSourceTarget =
    kind === 'project-meta'
      ? {
          kind,
          before: { overviewSha256: before.overviewSha256, immutable: before.immutable },
          after: { overviewSha256: after.overviewSha256, immutable: after.immutable },
        }
      : {
          kind,
          before: { decisionsSha256: before.decisionsSha256 },
          after: { decisionsSha256: after.decisionsSha256 },
        };
  return nativeChapterSourceMutationSchema.parse({
    version: 1,
    targets: [semantic, documentTarget(document, document.before.doc, document.after.doc)],
  });
}

export function nativeSettingFileMutation(
  settingId: string,
  relativePath: string,
  before: PiNativeConsumedFileState,
  after: PiNativeConsumedFileState,
): NativeChapterSourceMutation {
  if (relativePath !== `settings/${settingId}.md` || after.sha256 === null)
    throw new Error('native-setting-write-target-invalid');
  return nativeChapterSourceMutationSchema.parse({
    version: 1,
    targets: [{ kind: 'setting-file', settingId, relativePath, before, after }],
  });
}

/** Dedicated append settlement remains the only owner of author-profile confirmation. */
export function nativeAuthorProfileSourceMutation(
  target: AuthorProfileTargetWitness,
  before: PiNativeConsumedFileState,
  after: PiNativeConsumedFileState,
): NativeChapterSourceMutation {
  if (after.sha256 === null) throw new Error('native-profile-post-file-missing');
  return nativeChapterSourceMutationSchema.parse({
    version: 1,
    targets: [{ kind: 'author-profile', targetSha256: hashSourceFact(target), before, after }],
  });
}

export interface NativeChapterSourceMutationReceipt {
  readonly kind: 'native-chapter-source-mutation';
  readonly version: 1;
  readonly operation: PiNativeOperationRef;
  readonly occurrenceKey: string;
  readonly toolId: string;
  readonly paramsHash: string;
  readonly manifestRevision: string;
  readonly mutation: NativeChapterSourceMutation;
}
const nativeChapterSourceReadV1Schema = z
  .object({
    version: z.literal(1),
    chapterId: z.string().min(1),
    relativePath: z.string().min(1).max(4096),
    sha256,
    chapterVersion: z.number().int().nonnegative().optional(),
    range: z
      .object({ startLine: z.number().int().positive(), endLine: z.number().int().positive() })
      .strict()
      .optional(),
  })
  .strict();
export const nativeChapterSourceReadSchema = z.union([
  nativeChapterSourceReadV1Schema,
  nativeChapterSourceReadV1Schema
    .extend({ version: z.literal(2), source: nativeConsumedFileStateSchema })
    .refine(
      (value) => value.source.sha256 === value.sha256 && value.source.fingerprint !== null,
      'source read identity mismatch',
    ),
]);
export interface NativeChapterSourceReadReceipt {
  readonly kind: 'native-chapter-source-read';
  readonly version: 1;
  readonly operation: PiNativeOperationRef;
  readonly occurrenceKey: string;
  readonly toolId: 'chapter_read' | 'read_chapters';
  readonly paramsHash: string;
  readonly manifestRevision: string;
  readonly read: z.infer<typeof nativeChapterSourceReadSchema>;
  readonly delivered: { readonly sha256: string; readonly bytes: number };
}
export type NativeChapterSourceReceipt =
  | NativeChapterSourceMutationReceipt
  | NativeChapterSourceReadReceipt;

export interface NativeChapterSourceOccurrenceRow {
  readonly occurrence_key: string;
  readonly tool_id: string;
  readonly origin: string;
  readonly session_id: string;
  readonly params_hash: string;
  readonly manifest_revision: string;
  readonly status: string;
  readonly authority_json: string | null;
  readonly evidence_json: string | null;
  readonly result_json: string | null;
}

/**
 * ── FROZEN task3 direct-write adapter contract（task2 seam，2026-10-21 冻结）──
 *
 * 供 task3 workflow/direct-edit/common toolExecution 适配器消费的固定调用协议。
 * 签名以本文件导出为准；此块只冻结语义，不引入第二权威。原 NATIVE_CHAPTER_SOURCE_BASIS
 * map（sourceProjectionSchema / sourceBasisSchema / NATIVE_CHAPTER_SOURCE_BASIS[_HASH]）
 * 字节级语义不变：新增 tool ID 不重置 original basis、不从 source ref 授效果、
 * 不把未知效果标完成——confirmed 收据仍只由真实 before/after 观测产生
 * （executeNativeOperationTool settle 契约：无 mutation 证据 = unknown，不虚报）。
 *
 * ① observe（效果前；持项目锁内）
 *   - assertNativeChapterSourceCurrent(projectPath): Promise<NativeToolOccurrenceContext | undefined>
 *       native transport 在场性 + path.resolve 双侧项目匹配；undefined = 非原生作用域（无收据义务）。
 *   - readNativeChapterProjectDocument(projectPath): Record<string, unknown>   ← project.yaml before/after 快照
 *   - readFileSync(chapterFile)（调用方自持）                                    ← 章文件 before 字节（存在时）
 *   - observeNativeChapterCreativeSource(doc, field) / readNativeChapterWorldSource(projectId)
 *
 * ② completed-mutation（真实写入后、同一锁内；before 必须①捕获，不得事后补造）
 *   - 章文件写（rewrite_passage / chapter_write / accept）：
 *       nativeChapterCandidateMutation({ chapterId, relativePath, before: { project, fileBytes: Buffer|null },
 *                                       after: { project, fileBytes } })
 *       既有章改写 = before.fileBytes 非空（fileSha256 非空 before）；新建章 = null。
 *   - creative-field 直写（outline_update / scene_graph_update / genre_contract_update /
 *     promise/arc/info/emotion/story_sync 家族）：
 *       nativeChapterCreativeMutations(field, beforeDoc, afterDoc)
 *       多 field 工具（genre_contract_update = creative_brief + world_setting）由全 field diff 自动并target；
 *       主 field fieldVersion 未 bump → 'native-chapter-source-field-write-unproved'（写没被证明）。
 *   - 单 field 同步写者变体：nativeChapterCreativeMutation(field, before, doc)。
 *   - 记账（native occurrence transport 内）：await native?.markEffectStarted() → 写 →
 *       await native?.recordSourceMutation(mutation) → 返回 metadata.nativeChapterSourceMutation = mutation
 *       + effectApplied(toolId) disposition（nativeOperationTool settle 契约）。
 *   - S3 来源账（sourceObserver.ts，best-effort 不阻写）：project.yaml 写后
 *       reportProjectDocumentSaved(projectPath)；章文件写后 reportChapterFileWritten(projectPath, chapterId)。
 *
 * ③ validate（native chapter 操作 / 链）——不变
 *   - createNativeChapterSourceValidator({ projectPath, basis? | operation?, readOriginalSourceRevisions?,
 *       readReceipts }) → { sourceRevisions, validateSource, bindOperation }
 *   - readNativeChapterSourceReceiptsInTx(tx, scope)（host 已资格化 family；逐行 authority/binding/result 复核）
 *
 * tool ID → 可表示效果（本 enum 只收录既有 target kind 可真实表示的写入面）：
 *   rewrite_passage → chapter-source（既有章段落改写）      ④新增 2026-10-21
 *   outline_update → creative-field 'outline'(outline_v2)   ④新增 2026-10-21
 *   scene_graph_update → creative-field 'scene_graph'        ④新增 2026-10-21
 *   genre_contract_update → creative-field 'creative_brief' + 'world_setting' ④新增 2026-10-21
 *   overview_update → project-meta（固定六键）+ 同读 raw project-document transition。
 *   story_decisions_update → 原生 list replay + 同读 raw project-document transition。
 *   setting_md_update → 实际 setting-file before/after，同步推进 style.md 已有 style guard。
 *   author_profile_update 仍属专用 append/排他/unknown 车道，不进 generic writer 列表；
 *     经真实专用 receipt reader 资格化后，只投影其 own author-profile source transition。
 * 新 ordinary basis.document 启用严格 raw 文档 guard；历史缺原始 witness 不补造，
 * 新四类写入必须具备完整原始 basis。SourceObservation 从不替代这些 mutation proof。 */
const sourceToolIds = [
  'write_world_events',
  'amend_world_state',
  'chapter_write',
  'story_sync_apply',
  'promise_ledger_update',
  'arc_ledger_update',
  'info_release_map_update',
  'emotion_curve_update',
  'accept_chapter_candidate',
  'rewrite_passage',
  'outline_update',
  'scene_graph_update',
  'genre_contract_update',
  'asset_cards_update',
  'creative_brief_update',
  'creative_preferences_update',
  'growth_curve_update',
  'pacing_curve_update',
  'episode_outlines_update',
  'overview_update',
  'story_decisions_update',
  'setting_md_update',
  'relationship_graph_update',
  'relationship_graph_apply',
  'relationship_graph_undo',
  'relationship_graph_layout',
] as const;
export const NATIVE_CHAPTER_SOURCE_TOOL_IDS: readonly string[] = sourceToolIds;
const readSourceToolIds = ['chapter_read', 'read_chapters'] as const;
export const NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS: readonly string[] = readSourceToolIds;
const receiptSchema = z
  .object({
    kind: z.literal('native-chapter-source-mutation'),
    version: z.literal(1),
    operation: z
      .object({
        projectPath: z.string().min(1),
        sessionId: z.string().min(1),
        originalRequestId: z.string().min(1),
      })
      .strict(),
    occurrenceKey: z.string().min(1),
    toolId: z.enum(sourceToolIds),
    paramsHash: sha256,
    manifestRevision: z.string().min(1),
    mutation: nativeChapterSourceMutationSchema,
  })
  .strict();
/** 冻结 seam 导出：task3 适配器可 parse 校验自产 mutation 收据（与 host 读取面同一 schema）。 */
export const nativeChapterSourceMutationReceiptSchema = receiptSchema;
const readReceiptSchema = receiptSchema
  .omit({ kind: true, toolId: true, mutation: true })
  .extend({
    kind: z.literal('native-chapter-source-read'),
    toolId: z.enum(readSourceToolIds),
    read: nativeChapterSourceReadSchema,
    delivered: z.object({ sha256, bytes: z.number().int().nonnegative() }).strict(),
  })
  .strict();

export class NativeChapterSourceReceiptError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'NativeChapterSourceReceiptError';
  }
}

/** The host supplies already-qualified native family IDs and rechecks each actual producer in this transaction. */
export function readNativeChapterSourceReceiptsInTx(
  tx: BetterSqliteTransactionContext,
  scope: {
    readonly operation: PiNativeOperationRef;
    readonly actor: string;
    readonly projectPath: string;
    readonly sessionIds: readonly string[];
    readonly qualifyOccurrence: (row: NativeChapterSourceOccurrenceRow) => boolean;
  },
): readonly NativeChapterSourceReceipt[] {
  if (
    scope.projectPath !== scope.operation.projectPath ||
    !scope.actor ||
    !scope.sessionIds.length ||
    scope.sessionIds.length > 256 ||
    new Set(scope.sessionIds).size !== scope.sessionIds.length
  ) {
    throw new NativeChapterSourceReceiptError('native-chapter-source-scope-unsupported');
  }
  const placeholders = scope.sessionIds.map(() => '?').join(',');
  const toolIds = [...sourceToolIds, ...NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS];
  const rows = tx.allSync<NativeChapterSourceOccurrenceRow>(
    `SELECT occurrence_key, tool_id, origin, session_id, params_hash, manifest_revision,
            status, authority_json, evidence_json, result_json
     FROM closure_pi_occurrences WHERE session_id IN (${placeholders})
       AND tool_id IN (${toolIds.map(() => '?').join(',')})
     ORDER BY prepared_at_ms, occurrence_key LIMIT 4097`,
    ...scope.sessionIds,
    ...toolIds,
  );
  if (rows.length > 4096)
    throw new NativeChapterSourceReceiptError('native-chapter-source-receipt-window-exhausted');
  const receipts: NativeChapterSourceReceipt[] = [];
  for (const row of rows) {
    if (!scope.qualifyOccurrence(row)) continue;
    const authority = z
      .object({ actor: z.literal(scope.actor), projectPath: z.literal(scope.projectPath) })
      .passthrough()
      .safeParse(parseJson(row.authority_json));
    if (!authority.success)
      throw new NativeChapterSourceReceiptError(
        'native-chapter-source-occurrence-authority-damaged',
      );
    if (row.status === 'failed-no-effect') continue;
    if (row.status !== 'confirmed')
      throw new NativeChapterSourceReceiptError('native-chapter-source-occurrence-unsettled');
    if (row.tool_id === 'chapter_read' || row.tool_id === 'read_chapters') {
      const parsedRead = readReceiptSchema.safeParse(parseJson(row.evidence_json));
      if (!parsedRead.success)
        throw new NativeChapterSourceReceiptError(
          'native-chapter-source-read-receipt-missing-or-damaged',
        );
      const receipt = parsedRead.data;
      if (
        receipt.occurrenceKey !== row.occurrence_key ||
        receipt.toolId !== row.tool_id ||
        receipt.paramsHash !== row.params_hash ||
        receipt.manifestRevision !== row.manifest_revision ||
        receipt.operation.projectPath !== scope.operation.projectPath ||
        receipt.operation.sessionId !== scope.operation.sessionId ||
        receipt.operation.originalRequestId !== scope.operation.originalRequestId
      )
        throw new NativeChapterSourceReceiptError('native-chapter-source-read-binding-mismatch');
      const result = parseJson(row.result_json) as {
        output?: unknown;
        metadata?: { nativeChapterSourceRead?: unknown };
      } | null;
      const descriptor = nativeChapterSourceReadSchema.safeParse(
        result?.metadata?.nativeChapterSourceRead,
      );
      const delivered =
        typeof result?.output === 'string' ? result.output : JSON.stringify(result?.output);
      if (
        !descriptor.success ||
        canonicalJsonHash(descriptor.data) !== canonicalJsonHash(receipt.read) ||
        typeof delivered !== 'string' ||
        Buffer.byteLength(delivered, 'utf8') !== receipt.delivered.bytes ||
        createHash('sha256').update(delivered, 'utf8').digest('hex') !== receipt.delivered.sha256
      ) {
        throw new NativeChapterSourceReceiptError('native-chapter-source-read-result-mismatch');
      }
      receipts.push(receipt);
      continue;
    }
    const parsed = receiptSchema.safeParse(parseJson(row.evidence_json));
    if (!parsed.success)
      throw new NativeChapterSourceReceiptError('native-chapter-source-receipt-missing-or-damaged');
    const receipt = parsed.data;
    if (
      receipt.occurrenceKey !== row.occurrence_key ||
      receipt.toolId !== row.tool_id ||
      receipt.paramsHash !== row.params_hash ||
      receipt.manifestRevision !== row.manifest_revision ||
      receipt.operation.projectPath !== scope.operation.projectPath ||
      receipt.operation.sessionId !== scope.operation.sessionId ||
      receipt.operation.originalRequestId !== scope.operation.originalRequestId
    ) {
      throw new NativeChapterSourceReceiptError('native-chapter-source-receipt-binding-mismatch');
    }
    const result = parseJson(row.result_json) as {
      metadata?: { nativeChapterSourceMutation?: unknown };
    } | null;
    const resultMutation = nativeChapterSourceMutationSchema.safeParse(
      result?.metadata?.nativeChapterSourceMutation,
    );
    if (
      !resultMutation.success ||
      canonicalJsonHash(resultMutation.data) !== canonicalJsonHash(receipt.mutation)
    ) {
      throw new NativeChapterSourceReceiptError('native-chapter-source-receipt-result-mismatch');
    }
    receipts.push(receipt);
  }
  return receipts;
}

function parseJson(raw: string | null): unknown {
  try {
    return raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}

export interface NativeChapterSourceBasis {
  readonly version: 1;
  readonly project: Readonly<Record<string, unknown>>;
  readonly style:
    | { readonly state: 'absent' }
    | { readonly state: 'present'; readonly sha256: string };
  readonly world:
    | { readonly state: 'absent' }
    | { readonly state: 'present'; readonly projectId: string; readonly valueSha256: string };
  readonly priorChapters: readonly {
    readonly chapterId: string;
    readonly relativePath: string;
    readonly sha256: string;
    readonly version?: number;
    readonly fileSource?: PiNativeConsumedFileState;
  }[];
  readonly document?: PiNativeConsumedFileState;
  readonly settings?: readonly PiNativeSettingSource[];
  readonly profile?: {
    readonly target: AuthorProfileTargetWitness;
    readonly source: PiNativeConsumedFileState;
  };
}

export const NATIVE_CHAPTER_SOURCE_BASIS = 'native_chapter_source_basis';
export const NATIVE_CHAPTER_SOURCE_BASIS_HASH = 'native_chapter_source_basis_sha256';
const sourceBasisSchema = z
  .object({
    version: z.literal(1),
    project: z.record(z.string(), z.unknown()),
    style: z.discriminatedUnion('state', [
      z.object({ state: z.literal('absent') }).strict(),
      z.object({ state: z.literal('present'), sha256 }).strict(),
    ]),
    world: z.discriminatedUnion('state', [
      z.object({ state: z.literal('absent') }).strict(),
      z
        .object({ state: z.literal('present'), projectId: z.string().min(1), valueSha256: sha256 })
        .strict(),
    ]),
    priorChapters: z
      .array(
        z
          .object({
            chapterId: z.string().min(1),
            relativePath: z.string().min(1).max(4096),
            sha256,
            version: z.number().int().nonnegative().optional(),
            fileSource: nativeConsumedFileStateSchema.optional(),
          })
          .strict()
          .refine(
            (value) => value.fileSource === undefined || value.fileSource.sha256 === value.sha256,
            'prior file witness mismatch',
          ),
      )
      .max(4096),
    document: nativeConsumedFileStateSchema.optional(),
    settings: z
      .array(
        z
          .object({
            settingId: z.string().min(1),
            relativePath: z.string().min(1),
            source: nativeConsumedFileStateSchema,
          })
          .strict(),
      )
      .max(4096)
      .optional(),
    profile: z
      .object({
        target: z
          .object({
            homePath: z.string(),
            profilePath: z.string(),
            registryPath: z.string(),
            realHomePath: z.string(),
            realOrisonPath: z.string(),
            realRegistryPath: z.string(),
          })
          .strict(),
        source: nativeConsumedFileStateSchema,
      })
      .strict()
      .optional(),
  })
  .strict();
const sourceFields = [
  'creative_brief',
  'world_setting',
  'outline',
  'episode_outlines',
  'growth_curve',
  'pacing_curve',
  'emotion_curve',
  'asset_cards',
  'relationship_graph',
  'promise_registry',
  'info_release_map',
  'scene_graph',
  'arc_registry',
  'creative_preferences',
] as const;
const SOURCE_FILE_BYTE_LIMIT = 16 * 1024 * 1024;
const SOURCE_PROJECTION_BYTE_LIMIT = 2 * 1024 * 1024;
const sourceProjectionSchema = z
  .object({
    version: z.literal(1),
    fields: z.record(z.string(), creativeSourceSchema),
    immutable: sha256,
    overviewSha256: sha256.optional(),
    chaptersSha256: sha256,
    decisionsSha256: sha256,
    style: sourceBasisSchema.shape.style,
    world: sourceBasisSchema.shape.world,
    priorChapters: sourceBasisSchema.shape.priorChapters,
    document: sourceBasisSchema.shape.document,
    settings: sourceBasisSchema.shape.settings,
    profile: sourceBasisSchema.shape.profile,
  })
  .strict()
  .superRefine((projection, ctx) => {
    const keys = Object.keys(projection.fields);
    if (
      keys.length !== sourceFields.length ||
      sourceFields.some((field) => !Object.hasOwn(projection.fields, field))
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'original source fields incomplete' });
    }
    if (
      new Set(projection.priorChapters.map((chapter) => chapter.relativePath)).size !==
      projection.priorChapters.length
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'original source paths ambiguous' });
    }
  });

function projectSource(doc: Record<string, unknown>) {
  const meta = doc.meta as { theme?: unknown } | undefined;
  const outline = doc.outline as { phases?: unknown } | undefined;
  const novel = doc.novel as { chapters?: unknown; story_decisions?: unknown } | undefined;
  return {
    overviewSha256: canonicalJsonHash(
      JSON.parse(
        JSON.stringify(
          Object.fromEntries(
            OVERVIEW_META_KEYS.filter((key) => Object.hasOwn(doc.meta ?? {}, key)).map((key) => [
              key,
              (doc.meta as Record<string, unknown>)[key],
            ]),
          ),
        ),
      ),
    ),
    fields: Object.fromEntries(
      sourceFields.map((field) => [field, observeNativeChapterCreativeSource(doc, field)]),
    ),
    immutable: canonicalJsonHash(
      JSON.parse(
        JSON.stringify({
          theme: typeof meta?.theme === 'string' && meta.theme.length > 0 ? meta.theme : null,
          outlinePhases: Array.isArray(outline?.phases) ? outline.phases : null,
          foreshadowRegistry: doc.foreshadow_registry ?? null,
        }),
      ),
    ),
    chaptersSha256: canonicalJsonHash(
      JSON.parse(JSON.stringify(Array.isArray(novel?.chapters) ? novel.chapters : [])),
    ),
    decisionsSha256: canonicalJsonHash(
      JSON.parse(
        JSON.stringify(Array.isArray(novel?.story_decisions) ? novel.story_decisions : []),
      ),
    ),
  };
}

function readSourceFile(projectPath: string, relativePath: string): Buffer {
  const target = path.resolve(projectPath, relativePath);
  assertWithinProject(projectPath, target);
  const fd = openSync(target, 'r');
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= SOURCE_FILE_BYTE_LIMIT) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, SOURCE_FILE_BYTE_LIMIT + 1 - total));
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      chunks.push(buffer.subarray(0, count));
      total += count;
    }
    if (total > SOURCE_FILE_BYTE_LIMIT)
      throw new NativeChapterSourceReceiptError('native-chapter-source-file-window-exhausted');
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}
const bytesHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function readNativeChapterProjectDocument(projectPath: string): Record<string, unknown> {
  return readNativeChapterProjectDocumentWithSha(projectPath).doc;
}

export interface NativeChapterProjectDocumentRead {
  readonly doc: Record<string, unknown>;
  readonly source: PiNativeConsumedFileState;
  /**
   * 同一次读取的原始字节 SHA-256（含 BOM 的全量 read 字节——与观察账 project-document
   * contentHash 同钟）。单读变体的存在理由（root 2026-10-21 producer-proof）：解析出的
   * doc 与内容指纹不得来自两次独立读——外改窗口内 version A + bytes B 会铸成假身份。
   */
  readonly sha256: string;
}

/** 单读变体：一次有界读同时产出解析 doc 与原始字节指纹（doc/指纹同源，无 TOCTOU 窗口）。 */
export function readNativeChapterProjectDocumentWithSha(
  projectPath: string,
): NativeChapterProjectDocumentRead {
  try {
    const read = readNativeConsumedFile(path.join(projectPath, 'project.yaml'), projectPath);
    const bytes = read.bytes;
    if (bytes === null) throw new Error('project document absent');
    if (!isUtf8(bytes)) throw new Error('project document is not UTF-8');
    const doc = yaml.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc))
      throw new Error('project document invalid');
    return { doc: doc as Record<string, unknown>, sha256: bytesHash(bytes), source: read.source };
  } catch {
    throw new NativeChapterSourceReceiptError('native-chapter-source-project-unreadable');
  }
}

export function nativeChapterCandidateMutation(transition: {
  readonly chapterId: string;
  readonly relativePath: string;
  readonly before: {
    readonly project: Record<string, unknown>;
    readonly fileBytes: Buffer | null;
    readonly fileSource?: PiNativeConsumedFileState;
  };
  readonly after: {
    readonly project: Record<string, unknown>;
    readonly fileBytes: Buffer;
    readonly fileSource?: PiNativeConsumedFileState;
  };
  readonly document?: NativeProjectDocumentTransition;
}): NativeChapterSourceMutation {
  const before = projectSource(transition.before.project);
  const after = projectSource(transition.after.project);
  const targets: NativeChapterSourceTarget[] = [
    {
      kind: 'chapter-source',
      chapterId: transition.chapterId,
      relativePath: transition.relativePath,
      before: {
        fileSha256:
          transition.before.fileBytes === null ? null : bytesHash(transition.before.fileBytes),
        chaptersSha256: before.chaptersSha256,
        decisionsSha256: before.decisionsSha256,
        ...(transition.before.fileSource ? { fileSource: transition.before.fileSource } : {}),
      },
      after: {
        fileSha256: bytesHash(transition.after.fileBytes),
        chaptersSha256: after.chaptersSha256,
        decisionsSha256: after.decisionsSha256,
        ...(transition.after.fileSource ? { fileSource: transition.after.fileSource } : {}),
      },
    },
  ];
  for (const field of sourceFields) {
    if (canonicalJsonHash(before.fields[field]) !== canonicalJsonHash(after.fields[field])) {
      targets.push({
        kind: 'creative-field',
        field,
        before: before.fields[field],
        after: after.fields[field],
      });
    }
  }
  if (
    transition.document &&
    hashSourceFact(transition.document.before.source) !==
      hashSourceFact(transition.document.after.source)
  )
    targets.push(
      documentTarget(transition.document, transition.before.project, transition.after.project),
    );
  return nativeChapterSourceMutationSchema.parse({ version: 1, targets });
}

/** Trusted main-only capture adapter. The supplied packet is the original consumed data, never a new current baseline. */
export async function createNativeChapterSourceValidator(input: {
  readonly projectPath: string;
  readonly basis?: NativeChapterSourceBasis;
  readonly operation?: PiNativeOperationRef;
  readonly readOriginalSourceRevisions?: (input: {
    operation: PiNativeOperationRef;
  }) => Promise<Readonly<Record<string, string>>>;
  readonly readReceipts: (input: {
    operation: PiNativeOperationRef;
    expectedSourceRevisions: Readonly<Record<string, string>>;
  }) => Promise<readonly PiNativeChapterSourceReceipt[]>;
}) {
  if ((input.basis === undefined) === (input.operation === undefined)) {
    throw new NativeChapterSourceReceiptError('native-chapter-source-basis-mode-ambiguous');
  }
  let original: z.infer<typeof sourceProjectionSchema>;
  let sourceRevisions: Readonly<Record<string, string>>;
  let operation: PiNativeOperationRef | undefined =
    input.operation === undefined ? undefined : Object.freeze({ ...input.operation });
  if (operation !== undefined) {
    if (
      operation.projectPath !== input.projectPath ||
      !operation.sessionId ||
      !operation.originalRequestId ||
      input.readOriginalSourceRevisions === undefined
    )
      throw new NativeChapterSourceReceiptError('native-chapter-source-original-map-unavailable');
    const revisions = await input.readOriginalSourceRevisions({ operation });
    const encoded = revisions[NATIVE_CHAPTER_SOURCE_BASIS];
    const expectedHash = revisions[NATIVE_CHAPTER_SOURCE_BASIS_HASH];
    if (
      typeof encoded !== 'string' ||
      Buffer.byteLength(encoded, 'utf8') > SOURCE_PROJECTION_BYTE_LIMIT ||
      typeof expectedHash !== 'string' ||
      !sha256.safeParse(expectedHash).success
    )
      throw new NativeChapterSourceReceiptError('native-chapter-source-original-map-unavailable');
    const parsed = sourceProjectionSchema.safeParse(parseJson(encoded));
    if (!parsed.success || canonicalJsonHash(parsed.data) !== expectedHash)
      throw new NativeChapterSourceReceiptError('native-chapter-source-original-map-damaged');
    original = parsed.data;
    sourceRevisions = Object.freeze({
      [NATIVE_CHAPTER_SOURCE_BASIS]: encoded,
      [NATIVE_CHAPTER_SOURCE_BASIS_HASH]: expectedHash,
    });
  } else {
    const basis = sourceBasisSchema.parse(input.basis);
    if (Buffer.byteLength(JSON.stringify(basis.project), 'utf8') > SOURCE_FILE_BYTE_LIMIT)
      throw new NativeChapterSourceReceiptError('native-chapter-source-basis-window-unsupported');
    original = sourceProjectionSchema.parse({
      version: 1,
      ...projectSource(basis.project),
      style: basis.style,
      world: basis.world,
      priorChapters: basis.priorChapters,
      ...(basis.document ? { document: basis.document } : {}),
      ...(basis.settings ? { settings: basis.settings } : {}),
      ...(basis.profile ? { profile: basis.profile } : {}),
    });
    const encoded = JSON.stringify(original);
    if (Buffer.byteLength(encoded, 'utf8') > SOURCE_PROJECTION_BYTE_LIMIT)
      throw new NativeChapterSourceReceiptError('native-chapter-source-basis-window-unsupported');
    sourceRevisions = Object.freeze({
      [NATIVE_CHAPTER_SOURCE_BASIS]: encoded,
      [NATIVE_CHAPTER_SOURCE_BASIS_HASH]: canonicalJsonHash(original),
    });
  }

  const validateSource = async () => {
    // The qualified reader checks these immutable ORIGINAL revisions in the same native fence.
    const receipts =
      operation === undefined
        ? []
        : await input.readReceipts({ operation, expectedSourceRevisions: sourceRevisions });
    const readCurrent = () =>
      validateSourceProjectionCurrent(input.projectPath, original, receipts);
    if (isProjectLockHeld(input.projectPath)) readCurrent();
    else await withProjectLock(input.projectPath, readCurrent);
  };
  // Cold callers bind the saved locator before the first guard, so proved own effects can be reconstructed.
  return {
    sourceRevisions,
    validateSource,
    bindOperation(ref: PiNativeOperationRef) {
      if (
        ref.projectPath !== input.projectPath ||
        !ref.sessionId ||
        !ref.originalRequestId ||
        (operation !== undefined &&
          (operation.sessionId !== ref.sessionId ||
            operation.originalRequestId !== ref.originalRequestId))
      ) {
        throw new NativeChapterSourceReceiptError('native-chapter-source-operation-rebind-refused');
      }
      operation = Object.freeze({ ...ref });
    },
  };
}

/** Same physical source/receipt checks for a caller already holding the native read transaction. */
export function assertNativeChapterSourceReceiptsCurrent(
  projectPath: string,
  revisions: Readonly<Record<string, string>>,
  receipts: readonly PiNativeChapterSourceReceipt[],
): void {
  const encoded = revisions[NATIVE_CHAPTER_SOURCE_BASIS],
    expected = revisions[NATIVE_CHAPTER_SOURCE_BASIS_HASH];
  if (
    typeof encoded !== 'string' ||
    Buffer.byteLength(encoded, 'utf8') > SOURCE_PROJECTION_BYTE_LIMIT
  )
    throw new NativeChapterSourceReceiptError('native-chapter-source-original-map-unavailable');
  const parsed = sourceProjectionSchema.safeParse(parseJson(encoded));
  if (!parsed.success || canonicalJsonHash(parsed.data) !== expected)
    throw new NativeChapterSourceReceiptError('native-chapter-source-original-map-damaged');
  validateSourceProjectionCurrent(projectPath, parsed.data, receipts);
}

function validateSourceProjectionCurrent(
  projectPath: string,
  original: z.infer<typeof sourceProjectionSchema>,
  receipts: readonly PiNativeChapterSourceReceipt[],
): void {
  const expectedFields = structuredClone(original.fields);
  let expectedWorld =
    original.world.state === 'present' ? { valueSha256: original.world.valueSha256 } : undefined;
  let expectedChapters = original.chaptersSha256;
  let expectedDecisions = original.decisionsSha256;
  let expectedImmutable = original.immutable;
  let expectedOverview = original.overviewSha256;
  let expectedDocument = original.document;
  let expectedProfile = original.profile?.source;
  let expectedStyle = original.style;
  const expectedSettings =
    original.settings === undefined
      ? undefined
      : new Map(
          original.settings.map((setting) => [setting.relativePath, structuredClone(setting)]),
        );
  const expectedFiles = new Map<
    string,
    { chapterId: string; sha256: string; fileSource?: PiNativeConsumedFileState }
  >(
    original.priorChapters.map((chapter) => [
      chapter.relativePath,
      {
        chapterId: chapter.chapterId,
        sha256: chapter.sha256,
        ...(chapter.fileSource ? { fileSource: chapter.fileSource } : {}),
      },
    ]),
  );
  const reads = receipts.filter(
    (receipt): receipt is PiNativeChapterSourceReceipt & NativeChapterSourceReadReceipt =>
      receipt.kind === 'native-chapter-source-read',
  );
  // Legacy bindings retain their semantic guard, without pretending to have an
  // original raw document witness. New formal tools require that witness.
  const pending = receipts
    .flatMap((receipt) =>
      receipt.kind === 'native-chapter-source-mutation' ? receipt.mutation.targets : [],
    )
    .filter((target) => target.kind !== 'project-document' || original.document !== undefined)
    .slice();
  const visitedFiles = new Map<string, Set<string | null>>();
  for (const [relativePath, chapter] of expectedFiles)
    visitedFiles.set(relativePath, new Set([chapter.sha256]));
  for (const read of reads) {
    if (expectedFiles.has(read.read.relativePath)) continue;
    const edges = pending.filter(
      (target) =>
        target.kind === 'chapter-source' && target.relativePath === read.read.relativePath,
    );
    if (
      edges.some((target) => target.kind === 'chapter-source' && target.before.fileSha256 === null)
    ) {
      visitedFiles.set(read.read.relativePath, new Set([null]));
      continue;
    }
    const hashes = new Set(
      reads
        .filter((value) => value.read.relativePath === read.read.relativePath)
        .map((value) => value.read.sha256),
    );
    const roots = [...hashes].filter(
      (hash) =>
        !edges.some(
          (target) => target.kind === 'chapter-source' && target.after.fileSha256 === hash,
        ),
    );
    if (roots.length !== 1)
      throw new NativeChapterSourceReceiptError('native-chapter-source-read-baseline-ambiguous');
    expectedFiles.set(read.read.relativePath, { chapterId: read.read.chapterId, sha256: roots[0] });
    visitedFiles.set(read.read.relativePath, new Set([roots[0]]));
  }
  if (pending.length > 4096 * 32)
    throw new NativeChapterSourceReceiptError('native-chapter-source-transition-window-exhausted');
  while (pending.length > 0) {
    const ready = pending.filter((target) => {
      if (
        target.kind === 'chapter-source' &&
        expectedFiles.has(target.relativePath) &&
        expectedFiles.get(target.relativePath)!.chapterId !== target.chapterId
      )
        return false;
      const expected =
        target.kind === 'creative-field'
          ? expectedFields[target.field]
          : target.kind === 'world-project'
            ? original.world.state === 'present' && target.projectId === original.world.projectId
              ? expectedWorld
              : undefined
            : target.kind === 'project-document'
              ? expectedDocument
              : target.kind === 'project-meta'
                ? expectedOverview === undefined
                  ? undefined
                  : { overviewSha256: expectedOverview, immutable: expectedImmutable }
                : target.kind === 'story-decisions'
                  ? { decisionsSha256: expectedDecisions }
                  : target.kind === 'setting-file'
                    ? expectedSettings === undefined
                      ? undefined
                      : (expectedSettings.get(target.relativePath)?.source ?? {
                          sha256: null,
                          fingerprint: null,
                        })
                    : target.kind === 'author-profile'
                      ? original.profile &&
                        target.targetSha256 === hashSourceFact(original.profile.target)
                        ? expectedProfile
                        : undefined
                      : {
                          fileSha256: expectedFiles.get(target.relativePath)?.sha256 ?? null,
                          chaptersSha256: expectedChapters,
                          decisionsSha256: expectedDecisions,
                          ...(expectedFiles.get(target.relativePath)?.fileSource
                            ? { fileSource: expectedFiles.get(target.relativePath)!.fileSource }
                            : {}),
                        };
      // Legacy active bases keep their semantic comparison; a witnessed basis never drops identity.
      const before =
        target.kind === 'chapter-source' &&
        expectedFiles.get(target.relativePath)?.fileSource === undefined
          ? {
              fileSha256: target.before.fileSha256,
              chaptersSha256: target.before.chaptersSha256,
              decisionsSha256: target.before.decisionsSha256,
            }
          : target.before;
      return expected !== undefined && hashSourceFact(expected) === hashSourceFact(before);
    });
    if (ready.length === 0)
      throw new NativeChapterSourceReceiptError('native-chapter-source-transition-unmatched');
    const nextByTarget = new Map<string, string>();
    for (const target of ready) {
      const key = nativeChapterSourceTargetIdentity(target);
      const afterHash = canonicalJsonHash(JSON.parse(JSON.stringify(target.after)));
      if (nextByTarget.has(key) && nextByTarget.get(key) !== afterHash)
        throw new NativeChapterSourceReceiptError('native-chapter-source-transition-ambiguous');
      nextByTarget.set(key, afterHash);
      if (target.kind === 'creative-field') expectedFields[target.field] = { ...target.after };
      else if (target.kind === 'world-project') expectedWorld = { ...target.after };
      else if (target.kind === 'project-document') expectedDocument = { ...target.after };
      else if (target.kind === 'project-meta') {
        expectedOverview = target.after.overviewSha256;
        expectedImmutable = target.after.immutable;
      } else if (target.kind === 'story-decisions')
        expectedDecisions = target.after.decisionsSha256;
      else if (target.kind === 'setting-file') {
        if (
          target.relativePath !== `settings/${target.settingId}.md` ||
          target.after.sha256 === null ||
          [...expectedSettings!.values()].some(
            (setting) =>
              setting.settingId === target.settingId &&
              setting.relativePath !== target.relativePath,
          )
        )
          throw new NativeChapterSourceReceiptError('native-setting-source-target-conflict');
        expectedSettings!.set(target.relativePath, {
          settingId: target.settingId,
          relativePath: target.relativePath,
          source: { ...target.after },
        });
        if (target.relativePath === 'settings/style.md')
          expectedStyle = { state: 'present', sha256: target.after.sha256 };
      } else if (target.kind === 'author-profile') expectedProfile = { ...target.after };
      else {
        const novelHash = `${target.after.chaptersSha256}:${target.after.decisionsSha256}`;
        if (nextByTarget.has('novel-source') && nextByTarget.get('novel-source') !== novelHash)
          throw new NativeChapterSourceReceiptError('native-chapter-source-transition-ambiguous');
        nextByTarget.set('novel-source', novelHash);
        if (target.after.fileSha256 === null)
          throw new NativeChapterSourceReceiptError('native-chapter-source-chapter-post-missing');
        if (
          expectedFiles.get(target.relativePath)?.fileSource !== undefined &&
          target.after.fileSource === undefined
        )
          throw new NativeChapterSourceReceiptError('native-chapter-source-witness-downgrade');
        expectedFiles.set(target.relativePath, {
          chapterId: target.chapterId,
          sha256: target.after.fileSha256,
          ...(target.after.fileSource ? { fileSource: target.after.fileSource } : {}),
        });
        const visited =
          visitedFiles.get(target.relativePath) ?? new Set([target.before.fileSha256]);
        visited.add(target.after.fileSha256);
        visitedFiles.set(target.relativePath, visited);
        expectedChapters = target.after.chaptersSha256;
        expectedDecisions = target.after.decisionsSha256;
      }
    }
    for (const target of ready) pending.splice(pending.indexOf(target), 1);
  }
  for (const receipt of reads) {
    if (
      expectedFiles.get(receipt.read.relativePath)?.chapterId !== receipt.read.chapterId ||
      !visitedFiles.get(receipt.read.relativePath)?.has(receipt.read.sha256)
    )
      throw new NativeChapterSourceReceiptError('native-chapter-source-read-unmatched');
  }
  const readCurrent = () => {
    const document = readNativeChapterProjectDocumentWithSha(projectPath);
    const current = projectSource(document.doc);
    if (
      expectedDocument !== undefined &&
      hashSourceFact(document.source) !== hashSourceFact(expectedDocument)
    )
      throw new NativeChapterSourceReceiptError('native-source-project-document-drift');
    if (
      current.immutable !== expectedImmutable ||
      (expectedOverview !== undefined && current.overviewSha256 !== expectedOverview) ||
      current.chaptersSha256 !== expectedChapters ||
      current.decisionsSha256 !== expectedDecisions ||
      canonicalJsonHash(JSON.parse(JSON.stringify(current.fields))) !==
        canonicalJsonHash(JSON.parse(JSON.stringify(expectedFields)))
    ) {
      throw new NativeChapterSourceReceiptError('native-chapter-source-project-drift');
    }
    let style: NativeChapterSourceBasis['style'];
    try {
      const styleBytes = readSourceFile(projectPath, 'settings/style.md');
      if (!isUtf8(styleBytes)) throw new Error('style document is not UTF-8');
      style = { state: 'present', sha256: bytesHash(styleBytes) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new NativeChapterSourceReceiptError('native-chapter-source-style-unreadable');
      style = { state: 'absent' };
    }
    if (canonicalJsonHash(style) !== canonicalJsonHash(expectedStyle))
      throw new NativeChapterSourceReceiptError('native-chapter-source-style-drift');
    if (expectedSettings !== undefined) {
      const actual = captureNativeSettingSources(projectPath);
      const sorted = (settings: readonly PiNativeSettingSource[]) =>
        [...settings].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
      if (hashSourceFact(sorted(actual)) !== hashSourceFact(sorted([...expectedSettings.values()])))
        throw new NativeChapterSourceReceiptError('native-setting-source-drift');
    }
    if (original.profile !== undefined) {
      qualifyAuthorProfileTarget(original.profile.target);
      const profile = readNativeConsumedFile(original.profile.target.profilePath);
      if (hashSourceFact(profile.source) !== hashSourceFact(expectedProfile))
        throw new NativeChapterSourceReceiptError('native-profile-source-drift');
    }
    const registeredProject = getProject(path.resolve(projectPath));
    if (original.world.state === 'absent') {
      if (registeredProject !== undefined)
        throw new NativeChapterSourceReceiptError('native-chapter-source-world-drift');
    } else if (
      registeredProject?.projectId !== original.world.projectId ||
      canonicalJsonHash(readNativeChapterWorldSource(original.world.projectId)) !==
        canonicalJsonHash(expectedWorld)
    ) {
      throw new NativeChapterSourceReceiptError('native-chapter-source-world-drift');
    }
    let totalChapterBytes = 0;
    for (const [relativePath, chapter] of expectedFiles) {
      let bytes: Buffer;
      let actualFileSource: PiNativeConsumedFileState | undefined;
      try {
        if (chapter.fileSource) {
          const consumed = readNativeConsumedFile(
            path.resolve(projectPath, relativePath),
            projectPath,
          );
          if (consumed.bytes === null)
            throw new NativeChapterSourceReceiptError(
              'native-chapter-source-prior-chapter-unreadable',
            );
          bytes = consumed.bytes;
          actualFileSource = consumed.source;
        } else bytes = readSourceFile(projectPath, relativePath);
      } catch {
        throw new NativeChapterSourceReceiptError('native-chapter-source-prior-chapter-unreadable');
      }
      totalChapterBytes += bytes.length;
      if (totalChapterBytes > 64 * 1024 * 1024)
        throw new NativeChapterSourceReceiptError(
          'native-chapter-source-prior-chapter-window-exhausted',
        );
      if (bytesHash(bytes) !== chapter.sha256)
        throw new NativeChapterSourceReceiptError('native-chapter-source-prior-chapter-drift');
      if (
        chapter.fileSource &&
        (actualFileSource === undefined ||
          hashSourceFact(actualFileSource) !== hashSourceFact(chapter.fileSource))
      )
        throw new NativeChapterSourceReceiptError(
          'native-chapter-source-prior-file-identity-drift',
        );
    }
  };
  readCurrent();
}
