import path from 'node:path';
import { projectDocumentSchema, type WorkbenchTarget } from '@closure/shared-contracts';
import type {
  NativeChapterProjectDocumentRead,
  NativeChapterSourceMutation,
} from '../../runtime/nativeChapterSourceReceipt';
import type { ToolHandlerContext, ToolExecuteResponse } from './types';
import { effectApplied } from './effectEvidence';

type FormalTool = 'overview_update' | 'story_decisions_update' | 'setting_md_update';
interface FormalResult {
  readonly output: string;
  readonly metadata?: Record<string, unknown>;
  readonly noEffect?: true;
}
interface FormalWriter {
  readonly before: NativeChapterProjectDocumentRead;
  readonly assertCurrent: () => Promise<void>;
  readonly markEffectStarted: () => void;
  readonly recordMutation: (mutation: NativeChapterSourceMutation) => Promise<void>;
}

export type FormalProjectStructuralCheckResult =
  | {
      readonly ok: true;
      readonly normalized: ReturnType<typeof projectDocumentSchema.parse>;
      readonly hadHarmlessDrift: boolean;
      readonly driftPaths: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

function isSchemaInjectedEmptyDefault(value: unknown): boolean {
  if (value === undefined || value === false || value === 0 || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).every((entry) =>
      isSchemaInjectedEmptyDefault(entry),
    );
  }
  return false;
}

function collectStructuralDrifts(
  raw: unknown,
  normalized: unknown,
  prefix: string,
  drifts: string[],
): void {
  if (Object.is(raw, normalized)) return;
  if (raw === undefined && isSchemaInjectedEmptyDefault(normalized)) return;
  if (Array.isArray(raw) && Array.isArray(normalized)) {
    if (raw.length !== normalized.length) {
      drifts.push(prefix || '<root>');
      return;
    }
    for (let i = 0; i < raw.length; i += 1) {
      collectStructuralDrifts(raw[i], normalized[i], `${prefix}[${i}]`, drifts);
    }
    return;
  }
  if (
    raw &&
    normalized &&
    typeof raw === 'object' &&
    typeof normalized === 'object' &&
    !Array.isArray(raw) &&
    !Array.isArray(normalized)
  ) {
    const rawRec = raw as Record<string, unknown>;
    const normRec = normalized as Record<string, unknown>;
    const keys = new Set([...Object.keys(rawRec), ...Object.keys(normRec)]);
    for (const key of keys) {
      const nextPath = prefix ? `${prefix}.${key}` : key;
      const hasRaw = Object.prototype.hasOwnProperty.call(rawRec, key) && rawRec[key] !== undefined;
      const hasNorm =
        Object.prototype.hasOwnProperty.call(normRec, key) && normRec[key] !== undefined;
      if (!hasRaw && hasNorm) {
        if (!isSchemaInjectedEmptyDefault(normRec[key])) drifts.push(nextPath);
        continue;
      }
      if (hasRaw && !hasNorm) {
        drifts.push(nextPath);
        continue;
      }
      collectStructuralDrifts(rawRec[key], normRec[key], nextPath, drifts);
    }
    return;
  }
  drifts.push(prefix || '<root>');
}

/**
 * In-memory structural equivalence check for formal project writes.
 * Replaces strict byte/hash YAML round-trip equality so harmless formatting,
 * key-order differences, and Zod default hydration never block ordinary edits,
 * while genuine schema corruption still fails cleanly.
 */
export function checkFormalProjectStructuralEquivalence(
  rawDoc: unknown,
): FormalProjectStructuralCheckResult {
  const parsed = projectDocumentSchema.safeParse(rawDoc);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    return { ok: false, reason: `workbench-formal-project-schema-invalid:${summary}` };
  }

  const rawMeta =
    rawDoc && typeof rawDoc === 'object' && !Array.isArray(rawDoc)
      ? ((rawDoc as Record<string, unknown>).meta as Record<string, unknown> | undefined)
      : undefined;
  if (rawMeta && (rawMeta.id !== parsed.data.meta.id || rawMeta.type !== parsed.data.meta.type)) {
    return { ok: false, reason: 'workbench-formal-project-identity-mismatch' };
  }

  const driftPaths: string[] = [];
  collectStructuralDrifts(rawDoc, parsed.data, '', driftPaths);
  return {
    ok: true,
    normalized: parsed.data,
    hadHarmlessDrift: driftPaths.length > 0,
    driftPaths,
  };
}

/** Existing occurrence, source guard, task grant, checkpoint and held lock; no new authority. */
export async function applyNativeFormalSource(
  ctx: ToolHandlerContext,
  toolId: FormalTool,
  targets: WorkbenchTarget[],
  perform: (writer: FormalWriter) => Promise<FormalResult>,
): Promise<ToolExecuteResponse> {
  let started = false;
  try {
    ctx.abort.throwIfAborted();
    const { assertNativeChapterSourceCurrent, readNativeChapterProjectDocumentWithSha } =
      await import('../../runtime/nativeChapterSourceReceipt');
    const native = await assertNativeChapterSourceCurrent(ctx.projectDir);
    const ref = ctx.nativeTurnReference;
    if (
      !native ||
      native.toolId !== toolId ||
      !ref?.toolOccurrence ||
      ref.sessionId !== ctx.sessionId
    )
      throw new Error('workbench-formal-native-occurrence-required');
    const { nativeSourceHash, parseNativeToolProducer } = await import(
      '../../runtime/piDurable/nativeOperationTool'
    );
    const producer = parseNativeToolProducer(JSON.stringify(native));
    if (
      native.requestId !== ref.originalRequestId ||
      !native.toolOccurrence ||
      nativeSourceHash(native.toolOccurrence) !== nativeSourceHash(ref.toolOccurrence) ||
      path.resolve(native.operation.projectPath) !== path.resolve(ctx.projectDir)
    )
      throw new Error('workbench-formal-original-mismatch');
    if (!producer.params || typeof producer.params !== 'object' || Array.isArray(producer.params))
      throw new Error('workbench-formal-original-params-invalid');
    const operands = { ...ctx.params };
    if (Object.hasOwn(producer.params, 'autoApply')) operands.autoApply = producer.params.autoApply;
    else delete operands.autoApply;
    if (nativeSourceHash(operands) !== native.paramsHash)
      throw new Error('workbench-formal-params-mismatch');
    const { nativeDialoguePorts: ports } = await import(
      '../../runtime/piDurable/dialogueHostRegistry'
    );
    const revisions = await ports.readNativeOperationSourceRevisions?.({
      operation: native.operation,
    });
    if (
      !revisions?.native_chapter_source_basis ||
      !revisions.native_chapter_source_basis_sha256 ||
      revisions['closure.operation-source-validation'] !== 'required'
    )
      throw new Error('workbench-formal-original-source-required');
    const basis = JSON.parse(revisions.native_chapter_source_basis) as {
      document?: unknown;
      overviewSha256?: unknown;
      settings?: unknown;
    };
    if (
      !basis.document ||
      !basis.overviewSha256 ||
      (toolId === 'setting_md_update' && !Array.isArray(basis.settings))
    )
      throw new Error('workbench-formal-complete-original-basis-required');
    if (!ports.assertNativeWorkbenchEffect || !ports.prepareNativeWorkbenchEffect)
      throw new Error('workbench-formal-native-ports-unavailable');
    const input = {
      projectPath: ctx.projectDir,
      sessionId: ctx.sessionId,
      originalRequestId: ref.originalRequestId,
      effect: { taskId: ref.originalRequestId, toolId, targets },
    };
    const qualify = async () => {
      ctx.abort.throwIfAborted();
      await ports.assertNativeWorkbenchEffect!(input);
    };
    await qualify();
    await ports.prepareNativeWorkbenchEffect(input);
    const { withWorkbenchWriteGuard } = await import(
      '@closure/shell-core/core/workbenchWriteGuard'
    );
    const { withProjectLock } = await import('@closure/storage-engine/fs/projectWriteLock');
    return await withWorkbenchWriteGuard(ctx.projectDir, qualify, () =>
      withProjectLock(ctx.projectDir, async () => {
        await qualify();
        await native.assertCurrent();
        const before = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
        const equivalence = checkFormalProjectStructuralEquivalence(before.doc);
        if (!equivalence.ok) throw new Error(equivalence.reason);
        if (equivalence.hadHarmlessDrift) {
          console.warn(
            '[nativeFormalSourceApply] tolerating harmless YAML normalization drift via structural safeParse',
            {
              toolId,
              projectDir: ctx.projectDir,
              driftPaths: equivalence.driftPaths.slice(0, 10),
            },
          );
        }
        let mutation: NativeChapterSourceMutation | undefined;
        const result = await perform({
          before,
          assertCurrent: async () => {
            await qualify();
            await native.assertCurrent();
          },
          markEffectStarted: () => {
            ctx.abort.throwIfAborted();
            native.markEffectStarted();
            started = true;
          },
          recordMutation: async (value) => {
            await native.recordSourceMutation(value);
            mutation = value;
          },
        });
        if (result.noEffect && !started) {
          await qualify();
          await native.assertCurrent();
          if (
            nativeSourceHash(readNativeChapterProjectDocumentWithSha(ctx.projectDir).source) !==
            nativeSourceHash(before.source)
          )
            throw new Error('workbench-formal-no-effect-document-drift');
          return {
            title: toolId,
            output: result.output,
            metadata: {
              ok: true,
              ...result.metadata,
              applied: false,
              nativeLeafDisposition: {
                status: 'failed-no-effect',
                evidence: {
                  kind: 'native-tool-no-effect',
                  operation: native.operation,
                  occurrenceKey: native.occurrenceKey,
                  toolId,
                  paramsHash: native.paramsHash,
                  manifestRevision: native.manifestRevision,
                },
              },
            },
          };
        }
        if (!mutation) throw new Error('workbench-formal-mutation-unproved');
        if (toolId !== 'setting_md_update') {
          const { resolveProjectWorkIdentity, observeSourceLive, reportSourceObservation } =
            await import('../../fs/sourceObserver');
          const work = resolveProjectWorkIdentity(ctx.projectDir);
          if (!work.ok) throw new Error(`workbench-formal-work-unavailable:${work.errorKind}`);
          const observed = observeSourceLive(ctx.projectDir, {
            work: work.identity,
            domain: 'project-document',
            sourceId: 'project.yaml',
          });
          if (!observed.ok)
            throw new Error(`workbench-formal-observation-unavailable:${observed.errorKind}`);
          reportSourceObservation({ ...observed.observation, channel: 'tool-write' });
        }
        await qualify();
        await native.assertCurrent();
        return {
          title: toolId,
          output: result.output,
          metadata: {
            ...result.metadata,
            ok: true,
            applied: true,
            nativeChapterSourceMutation: mutation,
          },
          ...effectApplied(`workbench:${toolId}`),
        };
      }),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      title: toolId,
      output: started
        ? `写入结果尚未完整确认：${reason}。请检查实际内容和原任务记录，不要自动重复写入。`
        : `写入被拒，尚未修改内容：${reason}。`,
      metadata: {
        ok: false,
        reason,
        ...(started
          ? { possiblePartialEffect: true, nativeChapterSourceMutationUncertain: true }
          : { applied: false, nativeLeafDisposition: { status: 'failed-no-effect' } }),
        type: started ? 'workbench-effect-partial' : 'workbench-effect-refused',
      },
    };
  }
}
