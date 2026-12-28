import path from 'node:path';
import type { PiNativeConsumedFileState } from '@closure/shared-contracts';
import {
  OVERVIEW_META_KEYS,
  observeNativeChapterCreativeSource,
} from '@closure/shell-core/core/creativeFieldBaseline';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { deriveSettingId, parseSettingMd } from '@closure/storage-engine/db/settingMd';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterSourceMutationSchema,
  readNativeChapterProjectDocumentWithSha,
  type NativeChapterProjectDocumentRead,
  type NativeChapterSourceMutation,
  type NativeChapterSourceTarget,
} from '../../runtime/nativeChapterSourceReceipt';
import { reportProjectDocumentSaved } from '../../fs/sourceObserver';
import { effectApplied, effectNoOp } from './effectEvidence';
import { FAILED_NO_EFFECT_DISPOSITION } from './preWriteNoEffect';
import type { ToolExecuteResponse } from './types';

const SOURCE_FIELDS = [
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

const hashFact = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));

function projectSourceSnapshot(doc: Record<string, unknown>) {
  const meta = doc.meta as { theme?: unknown } | undefined;
  const outline = doc.outline as { phases?: unknown } | undefined;
  const novel = doc.novel as { story_decisions?: unknown } | undefined;
  return {
    overviewSha256: hashFact(
      Object.fromEntries(
        OVERVIEW_META_KEYS.filter((k) => Object.hasOwn(doc.meta ?? {}, k)).map((k) => [
          k,
          (doc.meta as Record<string, unknown>)[k],
        ]),
      ),
    ),
    fields: Object.fromEntries(
      SOURCE_FIELDS.map((field) => [field, observeNativeChapterCreativeSource(doc, field)]),
    ),
    immutable: hashFact({
      theme: typeof meta?.theme === 'string' && meta.theme.length > 0 ? meta.theme : null,
      outlinePhases: Array.isArray(outline?.phases) ? outline.phases : null,
      foreshadowRegistry: doc.foreshadow_registry ?? null,
    }),
    decisionsSha256: hashFact(Array.isArray(novel?.story_decisions) ? novel.story_decisions : []),
  };
}

/** Build a complete multi-domain native source mutation for `project.yaml` + optional setting files. */
export function nativeProjectDocumentMutation(
  beforeDoc: NativeChapterProjectDocumentRead,
  afterDoc: NativeChapterProjectDocumentRead,
  extraTargets: readonly NativeChapterSourceTarget[] = [],
): NativeChapterSourceMutation {
  const before = projectSourceSnapshot(beforeDoc.doc);
  const after = projectSourceSnapshot(afterDoc.doc);
  const targets: NativeChapterSourceTarget[] = [];
  for (const field of SOURCE_FIELDS) {
    if (canonicalJsonHash(before.fields[field]) !== canonicalJsonHash(after.fields[field])) {
      targets.push({
        kind: 'creative-field',
        field,
        before: before.fields[field],
        after: after.fields[field],
      });
    }
  }
  if (before.decisionsSha256 !== after.decisionsSha256) {
    targets.push({
      kind: 'story-decisions',
      before: { decisionsSha256: before.decisionsSha256 },
      after: { decisionsSha256: after.decisionsSha256 },
    });
  }
  if (before.overviewSha256 !== after.overviewSha256 || before.immutable !== after.immutable) {
    targets.push({
      kind: 'project-meta',
      before: { overviewSha256: before.overviewSha256, immutable: before.immutable },
      after: { overviewSha256: after.overviewSha256, immutable: after.immutable },
    });
  }
  targets.push(...extraTargets);
  if (targets.length === 0 || hashFact(beforeDoc.source) !== hashFact(afterDoc.source)) {
    targets.push({ kind: 'project-document', before: beforeDoc.source, after: afterDoc.source });
  }
  return nativeChapterSourceMutationSchema.parse({ version: 1, targets });
}

export interface NativeProjectDocumentWriteSession {
  readonly started: boolean;
  markEffectStarted(): void;
  recordMutation(): Promise<NativeChapterSourceMutation>;
}

function normalizeSafeSettingRelPath(projectDir: string, rawRel: string): string | null {
  const rel = rawRel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel.startsWith('settings/') || !rel.toLowerCase().endsWith('.md')) return null;
  const segments = rel.split('/');
  if (segments.length < 2 || segments.length > 18) return null;
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  const absPath = path.resolve(projectDir, rel);
  try {
    assertWithinProject(projectDir, absPath);
  } catch {
    return null;
  }
  return rel;
}

/**
 * Capture pre-write `project.yaml` (and optional `settings/**\/*.md`) witnesses when executing
 * inside a live native tool occurrence. Returns `undefined` outside native occurrences.
 */
export async function captureNativeProjectDocumentWrite(
  projectDir: string,
  settingRelPaths: readonly string[] = [],
): Promise<NativeProjectDocumentWriteSession | undefined> {
  const native = await assertNativeChapterSourceCurrent(projectDir);
  if (!native) return undefined;
  const beforeDocument = readNativeChapterProjectDocumentWithSha(projectDir);
  const beforeSettings = new Map<string, { absPath: string; source: PiNativeConsumedFileState }>();
  for (const rawRel of settingRelPaths) {
    const rel = normalizeSafeSettingRelPath(projectDir, rawRel);
    if (!rel || beforeSettings.has(rel)) continue;
    const absPath = path.resolve(projectDir, rel);
    beforeSettings.set(rel, {
      absPath,
      source: readNativeConsumedFile(absPath, projectDir).source,
    });
  }
  let effectStarted = false;
  return {
    get started() {
      return effectStarted;
    },
    markEffectStarted() {
      native.markEffectStarted();
      effectStarted = true;
    },
    async recordMutation() {
      const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
      const extraTargets: NativeChapterSourceTarget[] = [];
      for (const [rel, prev] of beforeSettings) {
        const afterRead = readNativeConsumedFile(prev.absPath, projectDir);
        if (afterRead.bytes === null || afterRead.source.sha256 === null) continue;
        if (hashFact(prev.source) === hashFact(afterRead.source)) continue;
        const settingId = deriveSettingId(
          path.basename(prev.absPath),
          parseSettingMd(afterRead.bytes.toString('utf8')).frontmatter,
        );
        if (settingId) {
          extraTargets.push({
            kind: 'setting-file',
            settingId,
            relativePath: rel,
            before: prev.source,
            after: afterRead.source,
          });
        }
      }
      const mutation = nativeProjectDocumentMutation(beforeDocument, afterDocument, extraTargets);
      await native.recordSourceMutation(mutation);
      if (hashFact(beforeDocument.source) !== hashFact(afterDocument.source)) {
        try {
          reportProjectDocumentSaved(projectDir);
        } catch {
          /* best-effort S3 source observer */
        }
      }
      return mutation;
    },
  };
}

/** Shared native-disposition response builder for multi-domain project.yaml write handlers. */
export function buildNativeProjectWriteResponse(input: {
  readonly toolId: string;
  readonly title?: string;
  readonly output: string;
  readonly ok: boolean;
  readonly applied: boolean;
  readonly noOpReason?: string;
  readonly isError?: boolean;
  readonly writerStarted?: boolean;
  readonly metadata?: Record<string, unknown>;
  readonly mutation?: unknown;
}): ToolExecuteResponse {
  const title = input.title ?? input.toolId;
  if (input.ok && input.applied) {
    return {
      title,
      output: input.output,
      metadata: {
        ...input.metadata,
        ok: true,
        applied: true,
        ...(input.mutation !== undefined ? { nativeChapterSourceMutation: input.mutation } : {}),
      },
      ...effectApplied(input.toolId),
    };
  }
  const uncertain = Boolean(input.writerStarted);
  const noOpReason = input.noOpReason ?? (input.ok ? 'no_change' : 'refused');
  return {
    title,
    output: input.output,
    ...(input.isError ? { isError: true } : {}),
    metadata: {
      ...input.metadata,
      ok: input.ok,
      ...(uncertain
        ? { nativeChapterSourceMutationUncertain: true, possiblePartialEffect: true }
        : {
            applied: false,
            ...(input.metadata?.reason === undefined ? { reason: noOpReason } : {}),
            ...FAILED_NO_EFFECT_DISPOSITION,
          }),
    },
    ...(uncertain ? {} : effectNoOp(input.toolId, noOpReason)),
  };
}

/** Run `save` under an optional live native project-document receipt session. */
export async function runWithNativeProjectDocumentReceipt<T>(
  projectDir: string,
  settingRelPaths: readonly string[],
  perform: () => Promise<T> | T,
): Promise<{ readonly value: T; readonly mutation?: NativeChapterSourceMutation }> {
  const nativeWrite = await captureNativeProjectDocumentWrite(projectDir, settingRelPaths);
  try {
    nativeWrite?.markEffectStarted();
    const value = await perform();
    const mutation = nativeWrite ? await nativeWrite.recordMutation() : undefined;
    return { value, ...(mutation !== undefined ? { mutation } : {}) };
  } catch (err) {
    if (nativeWrite?.started && err && typeof err === 'object') {
      (err as { nativeWriteStarted?: boolean }).nativeWriteStarted = true;
    }
    throw err;
  }
}

export function buildScreenwritingBlueprintToolResponse(result: {
  readonly ok: boolean;
  readonly reason?: string;
  readonly message: string;
  readonly projectSaved: boolean;
  readonly writingRulesUpdated: boolean;
  readonly retainedPreferences: readonly unknown[];
  readonly nativeChapterSourceMutation?: unknown;
}): ToolExecuteResponse {
  const hasEffect =
    result.ok &&
    (result.projectSaved || result.writingRulesUpdated || result.retainedPreferences.length > 0);
  return buildNativeProjectWriteResponse({
    toolId: 'screenwriting_blueprint_commit',
    output: result.message,
    ok: result.ok,
    applied: hasEffect,
    isError: !result.ok,
    noOpReason: result.ok ? 'no_change' : (result.reason ?? 'refused'),
    metadata: { ...result },
    mutation: result.nativeChapterSourceMutation,
  });
}

export function buildScreenwritingBlueprintErrorResponse(
  err: unknown,
  isSandboxReadonly: boolean,
): ToolExecuteResponse {
  const msg = err instanceof Error ? err.message : String(err);
  const started =
    !isSandboxReadonly &&
    Boolean((err as { nativeWriteStarted?: boolean } | null)?.nativeWriteStarted);
  return buildNativeProjectWriteResponse({
    toolId: 'screenwriting_blueprint_commit',
    output: isSandboxReadonly
      ? '00000 示范书处于只读沙盒模式，禁止写入编剧蓝图或沉淀偏好。'
      : `编剧蓝图原子提交失败：${msg}`,
    ok: false,
    applied: false,
    isError: true,
    writerStarted: started,
    noOpReason: isSandboxReadonly ? 'showcase-sandbox-readonly' : 'commit-error',
    metadata: {
      reason: isSandboxReadonly ? 'showcase-sandbox-readonly' : 'commit-error',
      ...(isSandboxReadonly ? {} : { error: msg }),
    },
  });
}

export function buildDeepInquiryApplyToolResponse(
  result: {
    readonly ok: boolean;
    readonly runId: string;
    readonly error?: string;
    readonly report?: {
      readonly runId: string;
      readonly snapshotId: string;
      readonly reportFilePath: string;
      readonly storyDecisionId?: string | null;
      readonly appliedDomains: readonly { readonly domain: string }[];
      readonly skippedLockedItems: readonly { readonly domain: string; readonly itemId: string }[];
      readonly diffSummaryMarkdown: string;
    };
  },
  writerStarted: boolean,
  mutation: unknown,
): ToolExecuteResponse {
  if (!result.ok || !result.report) {
    return buildNativeProjectWriteResponse({
      toolId: 'deep_inquiry_apply',
      title: `deep_inquiry_apply: ${result.runId} (failed)`,
      output: `原子批落盘失败（已保证未留半写入脏状态）：${result.error ?? 'unknown error'}`,
      ok: false,
      applied: false,
      writerStarted,
      noOpReason: 'apply_refused',
      metadata: { runId: result.runId, error: result.error },
    });
  }
  const r = result.report;
  return buildNativeProjectWriteResponse({
    toolId: 'deep_inquiry_apply',
    title: `deep_inquiry_apply: ${r.runId} (${r.appliedDomains.length} domains)`,
    output: [
      `已完成 DeepInquiry v2 高权限单一原子批落盘（runId=${r.runId}）：`,
      `- 快照 ID：${r.snapshotId}`,
      `- 设定档案留档：${r.reportFilePath}`,
      `- 创作决议 ID：${r.storyDecisionId ?? '(none)'}`,
      `- 已落盘域（${r.appliedDomains.length}）：${r.appliedDomains.map((d) => d.domain).join('、')}`,
      ...(r.skippedLockedItems.length > 0
        ? [
            `- 已跳过锁定项（${r.skippedLockedItems.length}）：${r.skippedLockedItems.map((s) => `${s.domain}:${s.itemId}`).join('、')}`,
          ]
        : []),
      '',
      r.diffSummaryMarkdown,
    ].join('\n'),
    ok: true,
    applied: true,
    metadata: { runId: r.runId, report: r },
    mutation,
  });
}
