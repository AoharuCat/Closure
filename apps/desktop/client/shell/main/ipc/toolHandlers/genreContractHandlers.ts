/**
 * Story 2.5 GenreContract tool handler — genre_contract_update.
 *
 * Mirror overviewHandlers.ts / outlineHandlers.ts (the creative-field write
 * pattern). Does NOT write to disk — returns a `field_patch` metadata envelope
 * so the UI surfaces the change in the patch-review flow. On accept, the UI
 * persists via syncField (fieldSyncBridge → project.yaml + version bump).
 *
 * Handles three GenreContract fields across two creative fields:
 * - creative_brief.genre_tags (optional) → replaces full creative_brief on accept
 * - creative_brief.commitments (optional) → replaces full creative_brief on accept
 * - world_setting.world_constitution (optional) → replaces full world_setting on accept
 *
 * If creative_brief fields (genre_tags / commitments) are provided, the main
 * metadata envelope is `{type:'field_patch', field:'creative_brief', ...}`.
 * If world_constitution is ALSO provided, it rides as a `worldConstitutionPatch`
 * sub-field in the same metadata (mirror infoReleasePatch / emotionCurvePatch
 * pattern in write-chapter.ts — agentSessionSlice routes both).
 * If ONLY world_constitution is provided (no creative_brief fields), the main
 * metadata envelope is `{type:'field_patch', field:'world_setting', ...}`.
 *
 * 范式判据（creative-vs-mechanical.md）：承诺建议 = LLM（leader 提议，经此工具 surfacing）；
 * 字段路由 / patch 落盘 = 纯代码（此 handler + syncField）。design §2.1 / implement.md step 7。
 *
 * Trust-boundary defense: corrupt on-disk creative_brief/world_setting → refuse
 * to stage (don't overwrite unreadable data). Missing fields (new project) →
 * seed from defaults (creative_brief needs rawRequirement fallback).
 */
import type { ToolHandler } from './types';
import {
  projectDocumentSchema,
  worldGuardrailsSchema,
  type WorldGuardrails,
} from '@closure/shared-contracts';
import { isProjectLockHeld, withProjectLock } from '../../fs/projectWriteLock';
import { effectApplied } from './effectEvidence';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  nativeChapterSourceMutationSchema,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';
import { getLogger } from '../../logger';
import { scheduleBestEffortSdkNwmPostWriteRefresh } from '../../graphRag/applicationProduction';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';

type CommitmentEntry = { type: string; content: string };

interface GenreContractParams {
  genre_tags?: unknown;
  commitments?: unknown;
  world_constitution?: unknown;
  world_guardrails?: unknown;
  autoApply?: unknown;
}

export function mergeWorldGuardrails(
  existingRaw: unknown,
  patch: WorldGuardrails,
): WorldGuardrails {
  const existing =
    existingRaw && typeof existingRaw === 'object' && !Array.isArray(existingRaw)
      ? (existingRaw as Record<string, unknown>)
      : {};
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    const prev = merged[key];
    if (
      val !== null &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      prev !== null &&
      typeof prev === 'object' &&
      !Array.isArray(prev)
    ) {
      merged[key] = { ...(prev as Record<string, unknown>), ...(val as Record<string, unknown>) };
    } else {
      merged[key] = val;
    }
  }
  return worldGuardrailsSchema.parse(merged);
}

function countEnabledWorldGuardrails(guardrails: WorldGuardrails): number {
  let count = 0;
  for (const [key, val] of Object.entries(guardrails)) {
    if (key === 'presetPackId') continue;
    if (val && typeof val === 'object' && (val as { enabled?: unknown }).enabled === true) {
      count += 1;
    }
  }
  return count;
}

/**
 * Coerce an unknown value to a string[] (filtering non-strings + empties).
 * Returns `undefined` when the input is not an array OR when the array is non-empty
 * but every element is garbage (non-string / empty) — the latter is treated as
 * "LLM intended to propose values but emitted junk", NOT "clear the field", so the
 * caller skips staging (avoids silently wiping existing tags on all-garbage input,
 * BMad CR-003). Only an explicit empty array `[]` returns `[]` (= intentional clear).
 */
function coerceStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((s): s is string => typeof s === 'string' && s.length > 0);
  if (v.length > 0 && out.length === 0) return undefined; // all-garbage → don't stage
  return out;
}

/**
 * Coerce an unknown value to a CommitmentEntry[], or undefined.
 * Same all-garbage rule as coerceStringArray (BMad CR-003): non-empty input that
 * yields zero valid entries → undefined (don't stage, avoid wiping existing
 * commitments); explicit `[]` → `[]` (intentional clear).
 */
function coerceCommitments(v: unknown): CommitmentEntry[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: CommitmentEntry[] = [];
  for (const entry of v) {
    if (typeof entry !== 'object' || entry === null) continue;
    const type = (entry as Record<string, unknown>).type;
    const content = (entry as Record<string, unknown>).content;
    if (
      typeof type === 'string' &&
      type.length > 0 &&
      typeof content === 'string' &&
      content.length > 0
    ) {
      out.push({ type, content });
    }
  }
  if (v.length > 0 && out.length === 0) return undefined; // all-garbage → don't stage
  return out;
}

/**
 * Read creative_brief + world_setting from project.yaml (single source of
 * truth — loadProject via local-bff). Returns null on corrupt/missing project
 * so the handler can refuse to stage (don't overwrite unreadable data).
 */
async function readCreativeFields(projectDir: string): Promise<{
  creativeBrief: Record<string, unknown> | null;
  worldSetting: Record<string, unknown> | null;
}> {
  try {
    const { loadProject } = await import('../../sync');
    const doc = loadProject(projectDir) as Record<string, unknown> | null;
    if (doc === null) return { creativeBrief: null, worldSetting: null };
    return {
      creativeBrief: (doc.creative_brief as Record<string, unknown> | undefined) ?? {},
      worldSetting: (doc.world_setting as Record<string, unknown> | undefined) ?? {},
    };
  } catch {
    return { creativeBrief: null, worldSetting: null };
  }
}

export const genreContractUpdateHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  const src = (params ?? {}) as GenreContractParams;
  const genreTags = coerceStringArray(src.genre_tags);
  const commitments = coerceCommitments(src.commitments);
  const worldConstitution = coerceStringArray(src.world_constitution);
  const autoApply = src.autoApply === true;

  let worldGuardrailsPatch: WorldGuardrails | undefined;
  if (src.world_guardrails !== undefined) {
    const parsedGuardrails = worldGuardrailsSchema.safeParse(src.world_guardrails);
    if (!parsedGuardrails.success) {
      return {
        title: 'genre_contract_update',
        output: `防写崩护栏（world_guardrails）参数校验失败：${parsedGuardrails.error.issues.map((i) => `${i.path.join('.') || 'world_guardrails'}: ${i.message}`).join('; ')}`,
        isError: true,
        metadata: { ok: false, applied: false, reason: 'invalid-world-guardrails' },
      };
    }
    worldGuardrailsPatch = parsedGuardrails.data;
  }

  const hasCreativeBriefFields = genreTags !== undefined || commitments !== undefined;
  const hasWorldSettingFields =
    worldConstitution !== undefined || worldGuardrailsPatch !== undefined;

  if (!hasCreativeBriefFields && !hasWorldSettingFields) {
    return {
      title: 'genre_contract_update',
      output:
        '未提供任何题材承诺或护栏字段（genre_tags / commitments / world_constitution / world_guardrails），没有可更新的内容。',
      ...(autoApply ? { isError: true } : {}),
    };
  }

  const trackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir,
    doc: null,
    payload: {
      ...(genreTags !== undefined ? { genre_tags: genreTags } : {}),
      ...(commitments !== undefined ? { commitments } : {}),
      ...(worldConstitution !== undefined ? { world_constitution: worldConstitution } : {}),
      ...(worldGuardrailsPatch !== undefined ? { world_guardrails: worldGuardrailsPatch } : {}),
    },
    readContext,
    checkPayloadReferencedIds: false,
    fieldLabel: 'genre_contract_update',
  });
  if (!trackGuard.allowed) {
    return {
      title: 'genre_contract_update',
      output: trackGuard.message!,
      isError: true,
      metadata: { ok: false, applied: false, reason: trackGuard.reason },
    };
  }

  // P1-07: execution / auto mode direct locked persistence for genre_tags, commitments, and world_constitution.
  if (autoApply) {
    const persist = async () => {
      try {
        const { loadProject, onFieldEdited } = await import('../../sync');
        const doc = loadProject(projectDir) as Record<string, unknown> | null;
        if (doc === null) {
          return {
            title: 'genre_contract_update',
            output: '题材承诺更新被拒：项目设定文件无法读取（可能损坏或缺失），未写入任何字段。',
            isError: true,
            metadata: { ok: false, applied: false, reason: 'project-unreadable' },
          };
        }

        const fieldMetadata = doc.field_metadata as
          | Record<string, { locked?: boolean }>
          | undefined;
        if (hasCreativeBriefFields && fieldMetadata?.creative_brief?.locked) {
          return {
            title: 'genre_contract_update',
            output: '题材承诺自动生效被拒：创作简报（creative_brief）已被锁定，未写入任何字段。',
            isError: true,
            metadata: { ok: false, applied: false, reason: 'field-locked:creative_brief' },
          };
        }
        if (hasWorldSettingFields && fieldMetadata?.world_setting?.locked) {
          return {
            title: 'genre_contract_update',
            output: '题材承诺自动生效被拒：世界设定（world_setting）已被锁定，未写入任何字段。',
            isError: true,
            metadata: { ok: false, applied: false, reason: 'field-locked:world_setting' },
          };
        }

        const creativeBrief = (doc.creative_brief as Record<string, unknown> | undefined) ?? {};
        const worldSetting = (doc.world_setting as Record<string, unknown> | undefined) ?? {};
        const summaryParts: string[] = [];
        const nextDoc: Record<string, unknown> = { ...doc };

        let mergedCreativeBrief: Record<string, unknown> | undefined;
        if (hasCreativeBriefFields) {
          mergedCreativeBrief = {
            ...creativeBrief,
            rawRequirement:
              typeof creativeBrief.rawRequirement === 'string' ? creativeBrief.rawRequirement : '',
          };
          if (genreTags !== undefined) {
            mergedCreativeBrief.genre_tags = genreTags;
            summaryParts.push(`genre_tags (${genreTags.length})`);
          }
          if (commitments !== undefined) {
            mergedCreativeBrief.commitments = commitments;
            summaryParts.push(`commitments (${commitments.length})`);
          }
          nextDoc.creative_brief = mergedCreativeBrief;
        }

        let mergedWorldSetting: Record<string, unknown> | undefined;
        if (hasWorldSettingFields) {
          mergedWorldSetting = { ...worldSetting };
          if (worldConstitution !== undefined) {
            mergedWorldSetting.world_constitution = worldConstitution;
            summaryParts.push(`world_constitution (${worldConstitution.length})`);
          }
          if (worldGuardrailsPatch !== undefined) {
            const mergedGuardrails = mergeWorldGuardrails(
              worldSetting.world_guardrails,
              worldGuardrailsPatch,
            );
            mergedWorldSetting.world_guardrails = mergedGuardrails;
            summaryParts.push(
              `world_guardrails (${countEnabledWorldGuardrails(mergedGuardrails)} 项启用)`,
            );
          }
          nextDoc.world_setting = mergedWorldSetting;
        }

        const docCheck = projectDocumentSchema.safeParse(nextDoc);
        if (!docCheck.success) {
          return {
            title: 'genre_contract_update',
            output: `题材承诺写入被拒（项目设定整体契约校验未通过，未修改文件）：${docCheck.error.message}`,
            isError: true,
            metadata: { ok: false, applied: false, reason: 'document-schema-invalid' },
          };
        }

        const native = await assertNativeChapterSourceCurrent(projectDir);
        const beforeDocument = native
          ? readNativeChapterProjectDocumentWithSha(projectDir)
          : undefined;
        native?.markEffectStarted();

        const appliedFields: Array<'creative_brief' | 'world_setting'> = [];
        if (mergedCreativeBrief) {
          onFieldEdited(projectDir, 'creative_brief', mergedCreativeBrief, {
            source: 'agent',
            reason: 'genre_contract_update 自动落盘',
          });
          appliedFields.push('creative_brief');
        }
        if (mergedWorldSetting) {
          onFieldEdited(projectDir, 'world_setting', mergedWorldSetting, {
            source: 'agent',
            reason: 'genre_contract_update 自动落盘',
          });
          appliedFields.push('world_setting');
        }

        let mutation: ReturnType<typeof nativeChapterSourceMutationSchema.parse> | undefined;
        if (native && beforeDocument) {
          const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
          const targets = new Map<
            string,
            ReturnType<typeof nativeChapterCreativeMutations>['targets'][number]
          >();
          for (const field of appliedFields) {
            for (const target of nativeChapterCreativeMutations(
              field,
              beforeDocument.doc,
              afterDocument.doc,
              {
                before: beforeDocument,
                after: afterDocument,
              },
            ).targets) {
              const key =
                target.kind === 'creative-field' ? `field:${target.field}` : JSON.stringify(target);
              targets.set(key, target);
            }
          }
          mutation = nativeChapterSourceMutationSchema.parse({
            version: 1,
            targets: [...targets.values()],
          });
          await native.recordSourceMutation(mutation);
        }

        if (appliedFields.length > 0) {
          try {
            scheduleBestEffortSdkNwmPostWriteRefresh({
              projectPath: projectDir,
              reason: 'genre_contract_update',
            });
          } catch {
            // best-effort
          }
        }

        return {
          title: 'genre_contract_update',
          output: `题材承诺已生效（${summaryParts.join('、')}，已写入项目设定）。`,
          metadata: {
            ok: true,
            applied: true,
            fields: appliedFields,
            ...(mergedCreativeBrief ? { creative_brief: mergedCreativeBrief } : {}),
            ...(mergedWorldSetting ? { world_setting: mergedWorldSetting } : {}),
            ...(mutation ? { nativeChapterSourceMutation: mutation } : {}),
          },
          ...effectApplied('genre_contract_update:autoApply'),
        };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        getLogger().warn({ err: reason, projectDir }, '[genre_contract_update] autoApply failed');
        return {
          title: 'genre_contract_update',
          output: `题材承诺自动生效失败：${reason}`,
          isError: true,
          metadata: { ok: false, applied: false, reason },
        };
      }
    };

    return isProjectLockHeld(projectDir) ? persist() : withProjectLock(projectDir, persist);
  }

  const { creativeBrief, worldSetting } = await readCreativeFields(projectDir);

  // Refuse to stage when the project is corrupt — merging onto a fresh empty
  // object would `action:'set'`-overwrite real (unreadable) data on accept.
  if (hasCreativeBriefFields && creativeBrief === null) {
    return {
      title: 'genre_contract_update',
      output:
        '题材承诺更新被拒：项目设定文件无法读取（可能损坏或缺失）。请先修复项目文件，再提交创作简报（creative_brief）相关编辑。',
    };
  }
  if (hasWorldSettingFields && worldSetting === null) {
    return {
      title: 'genre_contract_update',
      output:
        '题材承诺更新被拒：项目设定文件无法读取（可能损坏或缺失）。请先修复项目文件，再提交世界设定（world_setting）相关编辑。',
    };
  }

  // ── Build merged data + metadata ──
  // Primary field_patch goes into metadata.type/field/action/data.
  // If world_constitution is co-provided with creative_brief fields, it rides
  // as worldConstitutionPatch sub-field (mirror infoReleasePatch pattern).
  // If only world_constitution → primary envelope is world_setting.
  let metadata: Record<string, unknown>;
  const summaryParts: string[] = [];

  if (hasCreativeBriefFields) {
    // Merge GenreContract fields into the current creative_brief. rawRequirement
    // is required by creativeBriefSchema — preserve existing or fallback to ''.
    const mergedCreativeBrief: Record<string, unknown> = {
      ...creativeBrief,
      rawRequirement:
        typeof creativeBrief!.rawRequirement === 'string' ? creativeBrief!.rawRequirement : '',
    };
    if (genreTags !== undefined) {
      mergedCreativeBrief.genre_tags = genreTags;
      summaryParts.push(`genre_tags (${genreTags.length})`);
    }
    if (commitments !== undefined) {
      mergedCreativeBrief.commitments = commitments;
      summaryParts.push(`commitments (${commitments.length})`);
    }

    metadata = {
      type: 'field_patch',
      field: 'creative_brief',
      action: 'set',
      data: mergedCreativeBrief,
    };

    // Ride world_setting updates as a sub-field patch (mirror infoReleasePatch).
    if (hasWorldSettingFields) {
      const mergedWorldSetting: Record<string, unknown> = { ...worldSetting };
      if (worldConstitution !== undefined) {
        mergedWorldSetting.world_constitution = worldConstitution;
        summaryParts.push(`world_constitution (${worldConstitution.length})`);
      }
      if (worldGuardrailsPatch !== undefined) {
        const mergedGuardrails = mergeWorldGuardrails(
          worldSetting!.world_guardrails,
          worldGuardrailsPatch,
        );
        mergedWorldSetting.world_guardrails = mergedGuardrails;
        summaryParts.push(
          `world_guardrails (${countEnabledWorldGuardrails(mergedGuardrails)} 项启用)`,
        );
      }
      metadata.worldConstitutionPatch = {
        type: 'field_patch',
        field: 'world_setting',
        action: 'set',
        data: mergedWorldSetting,
      };
    }
  } else {
    // Only world_setting fields → primary envelope is world_setting.
    const mergedWorldSetting: Record<string, unknown> = { ...worldSetting };
    if (worldConstitution !== undefined) {
      mergedWorldSetting.world_constitution = worldConstitution;
      summaryParts.push(`world_constitution (${worldConstitution.length})`);
    }
    if (worldGuardrailsPatch !== undefined) {
      const mergedGuardrails = mergeWorldGuardrails(
        worldSetting!.world_guardrails,
        worldGuardrailsPatch,
      );
      mergedWorldSetting.world_guardrails = mergedGuardrails;
      summaryParts.push(
        `world_guardrails (${countEnabledWorldGuardrails(mergedGuardrails)} 项启用)`,
      );
    }
    metadata = {
      type: 'field_patch',
      field: 'world_setting',
      action: 'set',
      data: mergedWorldSetting,
    };
  }

  return {
    title: 'genre_contract_update',
    output: `题材承诺更新已备好（${summaryParts.join('、')}）。请在补丁面板审阅——确认后写入项目设定。`,
    metadata,
  };
};
