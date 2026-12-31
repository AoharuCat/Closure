import type { IpcMainInvokeEvent } from 'electron';
import {
  deconMutateEntityOverrideInputSchema,
  type DeconJob,
  type DeconMutateEntityOverrideInput,
  type DeconMutateEntityOverrideResult,
} from '@closure/shared-contracts';
import {
  deleteAllDeconEntityOverrides,
  deleteDeconEntityOverride,
  getDeconJob,
  listDeconEntityOverrides,
  upsertDeconEntityOverride,
  validateEntityMergeNoCycle,
} from '@closure/storage-engine/db/closure-decon';
import { getDb } from '@closure/storage-engine/db';
import { getMaterialRow } from '../db/materialIndexer';
import {
  createDomainActionRegistrar,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';
import { resolveExecutionPolicy } from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { DeconAuthContext, DeconJobAuthResult } from './deconQueryIpc';

export const DECON_MUTATE_ENTITY_OVERRIDE_CHANNEL = 'decon:mutate-entity-override' as const;

export interface DeconEntityOverrideDeps {
  resolveAuthoritativeContext: (
    event: IpcMainInvokeEvent | undefined,
    rawInput: unknown,
  ) => DeconAuthContext;
  authorizeJob: (
    job: DeconJob,
    ctx: { allowedProjectId: string | null; allowAdult: boolean },
  ) => DeconJobAuthResult;
  isShowcaseReadonly?: (
    event: IpcMainInvokeEvent | undefined,
    ctx: { allowedProjectId: string | null; activeProjectDir: string | null },
    rawInput?: unknown,
  ) => boolean;
  now?: () => Date;
}

const cleanAliases = (list: readonly string[]): string[] => [
  ...new Set(list.map((s) => s.trim()).filter(Boolean)),
];

function resolveProjectIdFromJobId(jobId: string): string | undefined {
  try {
    const ref = getDeconJob(jobId.trim())?.materialRef?.trim() ?? '';
    const match = ref.match(/^project:([^:]+):/);
    if (match?.[1]) return match[1];
    const mat = ref ? getMaterialRow(ref) : null;
    return mat?.scope === 'project' && mat.projectId ? mat.projectId : undefined;
  } catch {
    return undefined;
  }
}

function collectDownstreamStalePasses(jobId: string): string[] {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT pass FROM closure_decon_pass_state
       WHERE job_id = ? AND status = 'done'
       ORDER BY pass ASC`,
    )
    .all(jobId) as Array<{ pass: string }>;
  return rows
    .map((r) => r.pass)
    .filter(
      (pass) =>
        pass === 'p2' ||
        pass === 'p3a' ||
        pass === 'p3b' ||
        pass.startsWith('p4:') ||
        pass.startsWith('p5:') ||
        pass === 'p6',
    );
}

function buildOverrideAuditResult(
  jobId: string,
  materialRef: string,
): DeconMutateEntityOverrideResult {
  const overrides = listDeconEntityOverrides(materialRef);
  const ignoredCount = overrides.filter((ov) => ov.op === 'ignore').length;
  return {
    ok: true,
    overrideCount: overrides.length,
    ignoredCount,
    downstreamStalePasses: collectDownstreamStalePasses(jobId),
  };
}

export function createDeconEntityOverrideHandlers(deps: DeconEntityOverrideDeps) {
  const now = deps.now ?? (() => new Date());
  return {
    async mutateEntityOverride(
      rawInput: DeconMutateEntityOverrideInput,
      event?: IpcMainInvokeEvent,
    ): Promise<DeconMutateEntityOverrideResult> {
      const parsed = deconMutateEntityOverrideInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          error: 'invalid-input',
          message: parsed.error.issues[0]?.message ?? '实体覆写入参无效',
        };
      }
      const input = parsed.data;
      const ctx = deps.resolveAuthoritativeContext(event, input);
      if (!ctx.ok) return { ok: false, error: ctx.error, message: ctx.message };
      const isShowcase = deps.isShowcaseReadonly
        ? deps.isShowcaseReadonly(event, ctx, input)
        : resolveExecutionPolicy({
            event,
            projectId: input.projectId ?? resolveProjectIdFromJobId(input.jobId),
            projectPath: input.projectPath,
          }).mode === 'showcase-readonly';
      if (isShowcase) {
        return {
          ok: false,
          error: 'showcase-sandbox-forbidden',
          message: '示范书只读沙盒禁止修改实体覆写',
        };
      }
      const job = getDeconJob(input.jobId);
      if (!job) return { ok: false, error: 'not-found', message: `拆解会话 ${input.jobId} 不存在` };
      const auth = deps.authorizeJob(job, ctx);
      if (!auth.ok) {
        return {
          ok: false,
          error: auth.reason,
          message:
            auth.reason === 'adult-restricted'
              ? '当前项目或轨道未授权成人内容，禁止修改成人轨实体覆写'
              : '无权修改该拆解会话的实体覆写',
        };
      }

      const materialRef = job.materialRef;
      const updatedAt = now().toISOString();
      try {
        switch (input.action) {
          case 'upsert_rename': {
            const srcKey = input.sourceCanonical.trim();
            const prev = listDeconEntityOverrides(materialRef).find(
              (ov) => ov.sourceCanonical === srcKey,
            );
            upsertDeconEntityOverride({
              materialRef,
              sourceCanonical: srcKey,
              op: 'rename',
              targetName: input.targetName,
              targetType: input.targetType ?? prev?.targetType ?? null,
              addAliases: prev?.addAliases ?? [],
              removeAliases: prev?.removeAliases ?? [],
              note: input.note ?? prev?.note ?? null,
              updatedAt,
            });
            break;
          }
          case 'upsert_alias_patch': {
            const srcKey = input.sourceCanonical.trim();
            const prev = listDeconEntityOverrides(materialRef).find(
              (ov) => ov.sourceCanonical === srcKey,
            );
            const incomingAdd = cleanAliases(input.addAliases);
            const incomingRemove = cleanAliases(input.removeAliases);
            const addSet = new Set([...(prev?.addAliases ?? []), ...incomingAdd]);
            for (const rem of incomingRemove) addSet.delete(rem);
            const removeSet = new Set([...(prev?.removeAliases ?? []), ...incomingRemove]);
            for (const add of incomingAdd) removeSet.delete(add);
            const preservedOp =
              prev && (prev.op === 'rename' || prev.op === 'merge_into') && prev.targetName
                ? prev.op
                : 'alias_patch';
            upsertDeconEntityOverride({
              materialRef,
              sourceCanonical: srcKey,
              op: preservedOp,
              ...(preservedOp !== 'alias_patch' ? { targetName: prev!.targetName } : {}),
              targetType: input.targetType ?? prev?.targetType ?? null,
              addAliases: [...addSet],
              removeAliases: [...removeSet],
              note: input.note ?? prev?.note ?? null,
              updatedAt,
            });
            break;
          }
          case 'upsert_merge': {
            const existing = listDeconEntityOverrides(materialRef);
            const cycleCheck = validateEntityMergeNoCycle(
              existing,
              input.sourceCanonical,
              input.targetName,
            );
            if (!cycleCheck.ok) {
              const reasonMsg =
                cycleCheck.reason === 'self-merge'
                  ? '不能将实体合并到自身'
                  : cycleCheck.reason === 'cycle'
                    ? '该合并会形成循环引用，已拒绝'
                    : '合并目标名称不能为空';
              return { ok: false, error: `merge-${cycleCheck.reason}`, message: reasonMsg };
            }
            upsertDeconEntityOverride({
              materialRef,
              sourceCanonical: input.sourceCanonical,
              op: 'merge_into',
              targetName: input.targetName,
              note: input.note ?? null,
              updatedAt,
            });
            break;
          }
          case 'upsert_ignore':
            if (input.ignored === false) {
              const prev = listDeconEntityOverrides(materialRef).find(
                (ov) => ov.sourceCanonical === input.sourceCanonical.trim(),
              );
              if (prev?.op === 'ignore')
                deleteDeconEntityOverride(materialRef, input.sourceCanonical);
            } else {
              upsertDeconEntityOverride({
                materialRef,
                sourceCanonical: input.sourceCanonical,
                op: 'ignore',
                note: input.note ?? null,
                updatedAt,
              });
            }
            break;
          case 'reset_one':
            deleteDeconEntityOverride(materialRef, input.sourceCanonical);
            break;
          case 'reset_all':
            deleteAllDeconEntityOverrides(materialRef);
            break;
        }
      } catch (err) {
        return {
          ok: false,
          error: 'operation-failed',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      return buildOverrideAuditResult(job.jobId, materialRef);
    },
  };
}

export function registerDeconEntityOverrideIpc(
  deps: DeconEntityOverrideDeps,
  registrarDefaults?: DomainActionRegistrarDefaults,
): DomainActionRegistrar {
  const handlers = createDeconEntityOverrideHandlers(deps);
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'optional-project-bound',
    redactDto: true,
    ...registrarDefaults,
  });
  registrar.action<[DeconMutateEntityOverrideInput], DeconMutateEntityOverrideResult>({
    channel: DECON_MUTATE_ENTITY_OVERRIDE_CHANNEL,
    schema: deconMutateEntityOverrideInputSchema,
    sandboxWrite: 'write',
    pathScope: 'none',
    dualTrack: 'resolve',
    projectLock: false,
    resolveProjectTarget: (input) => ({
      projectId: input.projectId ?? resolveProjectIdFromJobId(input.jobId),
      projectPath: input.projectPath,
    }),
    handler: (ctx, input) => handlers.mutateEntityOverride(input, ctx.event),
  });
  return registrar;
}
