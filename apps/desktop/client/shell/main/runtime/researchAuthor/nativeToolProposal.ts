import type {
  AuthorApplyTarget,
  AuthorProposalVersion,
  FieldPatchEntry,
  Json,
  NativeAuthorToolSourceRef,
} from '@closure/shared-contracts';
import type { SettingMdAction } from '@closure/shared-contracts';
import {
  creativeFieldKeys,
  settingMdActionSchema,
  applySettingMdActions,
} from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { isSafeSettingSlug } from '@closure/shell-core/core/settingSlug';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from '../piDurable/runBudget';
import {
  observeCreativeFieldBaseline,
  observeOverviewBaseline,
  OVERVIEW_META_KEYS,
} from './authorApplicationState';
import { captureAuthorProfileTarget } from './authorProfileScope';
import { sanitizeProfileNoteLines } from '@closure/shell-core/core/authorProfilePure';

export const NATIVE_AUTHOR_PROPOSAL_KIND = 'native-field';
export const NATIVE_AUTHOR_SCAN_LIMIT = 512;

export interface NativeFieldEnvelope {
  readonly field: string;
  readonly action: 'set' | 'merge' | 'delete';
  readonly data: unknown;
}

/** The ordinary envelope family, including children attached to chapter results. */
export function nativeFieldEnvelopes(metadata: unknown): NativeFieldEnvelope[] {
  if (!isPlainObject(metadata)) return [];
  const candidates: unknown[] = [metadata];
  for (const key of [
    'worldConstitutionPatch',
    'infoReleasePatch',
    'emotionCurvePatch',
    'storyDecisionsPatch',
  ]) {
    if (metadata[key] !== undefined) candidates.push(metadata[key]);
  }
  if (metadata.storySyncPatches !== undefined) {
    if (!Array.isArray(metadata.storySyncPatches) || metadata.storySyncPatches.length > 128)
      throw new Error('native-author-envelope-window-unsupported');
    candidates.push(...metadata.storySyncPatches);
  }
  const result: NativeFieldEnvelope[] = [];
  for (const candidate of candidates) {
    if (!isPlainObject(candidate) || candidate.type !== 'field_patch') continue;
    if (candidate.field === 'chapter_candidate') continue;
    if (
      typeof candidate.field !== 'string' ||
      ![...creativeFieldKeys, 'overview', 'story_decisions'].includes(candidate.field as never) ||
      !['set', 'merge', 'delete'].includes(candidate.action as string)
    )
      throw new Error('native-author-envelope-unsupported');
    result.push({
      field: candidate.field,
      action: candidate.action as NativeFieldEnvelope['action'],
      data: candidate.data ?? null,
    });
  }
  return result;
}

export interface NativeSettingEnvelope {
  readonly settingId: string;
  readonly actions: readonly SettingMdAction[];
  readonly before: string;
  readonly after: string;
  readonly created: boolean;
  readonly baselineByteSha256?: string;
}

/** The result hash covers the exact file projection and bounded operations published by the host. */
export function nativeSettingEnvelope(metadata: unknown): NativeSettingEnvelope | undefined {
  if (!isPlainObject(metadata) || metadata.type !== 'setting_md_patch') return undefined;
  if (
    typeof metadata.settingId !== 'string' ||
    !isSafeSettingSlug(metadata.settingId) ||
    typeof metadata.before !== 'string' ||
    typeof metadata.after !== 'string' ||
    typeof metadata.created !== 'boolean' ||
    !Array.isArray(metadata.actions) ||
    !metadata.actions.length ||
    metadata.actions.length > 128 ||
    (metadata.created
      ? metadata.baselineByteSha256 !== undefined
      : typeof metadata.baselineByteSha256 !== 'string')
  )
    throw new Error('native-author-setting-envelope-unsupported');
  const actions = metadata.actions.map((action) => settingMdActionSchema.parse(action));
  const projected = applySettingMdActions(metadata.created ? undefined : metadata.before, actions, {
    settingId: metadata.settingId,
  });
  if (
    !projected.ok ||
    projected.content !== metadata.after ||
    (metadata.created && metadata.before !== '')
  )
    throw new Error('native-author-setting-projection-mismatch');
  return {
    settingId: metadata.settingId,
    actions,
    before: metadata.before,
    after: metadata.after,
    created: metadata.created,
    ...(metadata.created ? {} : { baselineByteSha256: metadata.baselineByteSha256 as string }),
  };
}

export function nativeProfileEnvelope(
  metadata: unknown,
): { note: string; before: string; after: string; filePath: string } | undefined {
  if (!isPlainObject(metadata) || metadata.type !== 'author_profile_patch') return undefined;
  if (
    typeof metadata.note !== 'string' ||
    !metadata.note.trim() ||
    metadata.note.length > 4000 ||
    sanitizeProfileNoteLines(metadata.note.trim()) !== metadata.note ||
    typeof metadata.before !== 'string' ||
    typeof metadata.after !== 'string' ||
    typeof metadata.filePath !== 'string'
  )
    throw new Error('native-author-profile-envelope-unsupported');
  return {
    note: metadata.note,
    before: metadata.before,
    after: metadata.after,
    filePath: metadata.filePath,
  };
}

export function nativeProfileTarget(metadata: unknown): AuthorApplyTarget | undefined {
  const profile = nativeProfileEnvelope(metadata);
  if (!profile) return undefined;
  const baseline = captureAuthorProfileTarget();
  if (path.resolve(profile.filePath) !== baseline.profilePath)
    throw new Error('native-author-profile-target-mismatch');
  return {
    targetKind: 'author-profile-note',
    targetId: 'author_profile',
    note: profile.note,
    baseline,
  };
}

export function nativeProfileCallMatches(
  note: string,
  call: { toolName: string; args: unknown },
): boolean {
  return (
    call.toolName === 'author_profile_update' &&
    isPlainObject(call.args) &&
    call.args.autoApply !== true &&
    typeof call.args.note === 'string' &&
    sanitizeProfileNoteLines(call.args.note.trim()) === note
  );
}

export function nativeEnvelopeHash(metadata: unknown): string {
  const profile = nativeProfileEnvelope(metadata);
  if (profile) return canonicalJsonHash({ profile });
  const setting = nativeSettingEnvelope(metadata);
  return canonicalJsonHash(
    (setting
      ? { fields: nativeFieldEnvelopes(metadata), setting }
      : nativeFieldEnvelopes(metadata)) as unknown as Json,
  );
}

export function nativeSettingTarget(
  metadata: unknown,
  projectPath: string,
): AuthorApplyTarget | undefined {
  const envelope = nativeSettingEnvelope(metadata);
  if (!envelope) return undefined;
  const file = path.join(projectPath, 'settings', `${envelope.settingId}.md`);
  assertWithinProject(projectPath, file);
  const bytes = existsSync(file) ? readFileSync(file) : undefined;
  if (
    envelope.created !== (bytes === undefined) ||
    (bytes !== undefined &&
      (bytes.toString('utf8') !== envelope.before ||
        createHash('sha256').update(bytes).digest('hex') !== envelope.baselineByteSha256))
  )
    throw new Error('native-author-setting-baseline-conflict');
  return {
    targetKind: 'setting-md',
    targetId: envelope.settingId,
    ops: envelope.actions,
    preview: { before: envelope.before, after: envelope.after, created: envelope.created },
    baseline:
      bytes === undefined
        ? { absent: true }
        : {
            absent: false,
            fileSha256: createHash('sha256').update(decodeFileToUtf8(bytes)).digest('hex'),
            byteSha256: envelope.baselineByteSha256!,
          },
  };
}

export function nativeTargetsOf(
  envelopes: readonly NativeFieldEnvelope[],
  doc: Record<string, unknown>,
): AuthorApplyTarget[] {
  const groups = new Map<string, NativeFieldEnvelope[]>();
  for (const envelope of envelopes)
    groups.set(envelope.field, [...(groups.get(envelope.field) ?? []), envelope]);
  return [...groups].map(([field, ops]): AuthorApplyTarget => {
    if (field === 'overview') {
      const observed = observeOverviewBaseline(doc);
      if (!observed) throw new Error('native-author-overview-baseline-unavailable');
      const subset: Record<string, string> = {};
      for (const op of ops) {
        if (op.action === 'delete' || !isPlainObject(op.data))
          throw new Error('native-author-overview-operation-unsupported');
        for (const [key, value] of Object.entries(op.data)) {
          if (!(OVERVIEW_META_KEYS as readonly string[]).includes(key) || typeof value !== 'string')
            throw new Error('native-author-overview-subset-unsupported');
          subset[key] = value;
        }
      }
      return {
        targetKind: 'overview',
        targetId: field,
        subset,
        outputMetaVersion: observed.metaVersion + 1,
        baseline: { metaVersion: observed.metaVersion, subsetSha256: observed.subsetSha256 },
      };
    }
    if (field === 'story_decisions') {
      const actions: unknown[] = [];
      for (const op of ops) {
        if (op.action !== 'set' || !isPlainObject(op.data) || !Array.isArray(op.data.actions))
          throw new Error('native-author-story-decision-operation-unsupported');
        actions.push(...op.data.actions);
      }
      const meta = isPlainObject(doc.meta) ? doc.meta : undefined;
      const novel = isPlainObject(doc.novel) ? doc.novel : undefined;
      if (!meta || !Number.isSafeInteger(meta.version))
        throw new Error('native-author-story-decision-baseline-unavailable');
      return {
        targetKind: 'story-decision',
        targetId: field,
        ops: actions,
        baseline: {
          yamlMetaVersion: meta.version as number,
          decisionsSha256: canonicalJsonHash((novel?.story_decisions ?? null) as Json),
        },
      };
    }
    const baseline = observeCreativeFieldBaseline(doc, field);
    if (!baseline) throw new Error('native-author-field-baseline-unavailable');
    return {
      targetKind: 'creative-field',
      targetId: field as Extract<AuthorApplyTarget, { targetKind: 'creative-field' }>['targetId'],
      ops: ops.map(({ action, data }) => ({ action, data })),
      outputFieldVersion: baseline.fieldVersion + 1,
      baseline: { ...baseline, schemaVersion: 1 },
    };
  });
}

export function nativeProposalPatches(proposal: AuthorProposalVersion): FieldPatchEntry[] {
  return proposal.targets.flatMap((target): FieldPatchEntry[] => {
    if (target.targetKind === 'creative-field')
      return target.ops.map((op) => ({
        field: target.targetId,
        ...op,
        fieldVersion: target.outputFieldVersion,
        generatedBy: proposal.generatedBy,
      }));
    if (target.targetKind === 'overview')
      return [
        {
          field: 'overview',
          action: 'merge',
          data: target.subset,
          fieldVersion: target.outputMetaVersion,
          generatedBy: proposal.generatedBy,
        },
      ];
    if (target.targetKind === 'story-decision')
      return [
        {
          field: 'story_decisions',
          action: 'set',
          data: { actions: target.ops },
          fieldVersion: 0,
          generatedBy: proposal.generatedBy,
        },
      ];
    return [];
  });
}

export function nativeToolSourceOf(
  refs: readonly unknown[],
): NativeAuthorToolSourceRef | undefined {
  const sources = refs.filter(
    (ref): ref is NativeAuthorToolSourceRef => isPlainObject(ref) && ref.kind === 'native-tool',
  );
  return sources.length ? sources.at(-1) : undefined;
}

export const nativeToolOccurrenceKey = (source: NativeAuthorToolSourceRef): string =>
  canonicalJsonHash({
    projectPath: source.projectPath,
    conversationId: source.conversationId,
    originalRequestId: source.originalRequestId,
    taskId: source.taskId,
    toolTaskId: source.toolTaskId,
    occurrence: source.occurrence,
  } as unknown as Json);
