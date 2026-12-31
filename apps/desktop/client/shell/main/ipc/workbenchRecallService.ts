import { type WorldFieldEvidenceProjection } from '@closure/shared-contracts';
import { worldFieldEvidenceProjectionSchema } from '@closure/shared-contracts/server';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import path from 'node:path';
import {
  estimateTextTokens,
  nativeReadContextSchema,
  readContextTSchema,
  sameReadOrdinalDomain,
  parseWorldStatePointer,
  narrowReadContext,
  sourceLifecycleRefSchema,
  type NativeReadContext,
  type NativeDialoguePorts,
} from '@closure/shared-contracts';
import {
  workbenchRecallQueryInputSchema,
  workbenchRecallQueryResultSchema,
  workbenchRecallEvidenceInputSchema,
  workbenchRecallEvidenceResultSchema,
  workbenchRecallAttachmentSchema,
  workbenchRecallEvidenceRowSchema,
  type WorkbenchRecallBasis,
  type WorkbenchRecallQueryInput,
  type WorkbenchRecallQueryResult,
  type WorkbenchRecallEvidenceInput,
  type WorkbenchRecallEvidenceResult,
  type WorkbenchRecallEvidenceRow,
  type WorkbenchRecallReadResult,
} from '@closure/shared-contracts';
import {
  captureNativeOriginalRequestBookendForProject,
  nativeDialoguePorts,
} from '../runtime/piDurable/dialogueHostRegistry';
import {
  readRetainedWorkbenchRecallEvidence,
  readWorkbenchRecallSnapshot,
} from '../runtime/piDurable/workbenchRecallRead';
import { queryStoryHandler, queryRelationsHandler } from './toolHandlers/closureHandlers';
import { queryWorldStateHandler } from './toolHandlers/worldStateHandlers';
import { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { NarrativeReadScope } from '../db/narrativeReadQualification';
import { expandEvidence } from '../db/retrievalEvidenceAssembly';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { readChapterSourceChecked } from '../db/chapterChunkIndexer';
import type { ToolHandler, ToolHandlerContext } from './toolHandlers/types';

const object = z.record(z.string(), z.unknown());
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const safeReason = (error: unknown) =>
  error instanceof Error && /^[a-z][a-z0-9:.-]{0,180}$/.test(error.message)
    ? error.message
    : 'qualified-read-unavailable';

export function sdkNwmRecallGap(value: unknown): string | undefined {
  const status =
    value && typeof value === 'object'
      ? (value as { state?: unknown; reason?: unknown })
      : undefined;
  if (status?.state === 'ready') return undefined;
  if (status?.state === 'disabled') return 'sdk-nwm-disabled';
  if (status?.state === 'index-required' || status?.state === 'unavailable')
    return `sdk-nwm-${status.state}:${typeof status.reason === 'string' ? status.reason : 'unspecified'}`;
  return 'sdk-nwm-status-unavailable';
}
interface Ports {
  read: (basis: WorkbenchRecallBasis) => WorkbenchRecallReadResult;
  resolve: NonNullable<NativeDialoguePorts['readNativeReadContext']>;
  story: ToolHandler;
  relations: ToolHandler;
  world: ToolHandler;
}
const defaults: Ports = {
  read: readWorkbenchRecallSnapshot,
  resolve: (input) => {
    const port = nativeDialoguePorts.readNativeReadContext;
    if (!port) throw new Error('read-context-port-unavailable');
    return port(input);
  },
  story: queryStoryHandler,
  relations: queryRelationsHandler,
  world: queryWorldStateHandler,
};

/** Only lowers dimensions already fixed by the genuine native host answer. POV remains fixed. */
export function narrowWorkbenchRecallContext(
  parent: NativeReadContext,
  narrow: WorkbenchRecallQueryInput['narrow'],
): NativeReadContext {
  if (!narrow) return parent;
  const context = structuredClone(parent);
  if (narrow.beforeOrdinal !== undefined) {
    const ceiling = narrow.beforeOrdinal;
    if (
      parent.h.kind === 'unavailable' ||
      (parent.h.kind === 'chapter-bounded' && ceiling > parent.h.targetOrdinal) ||
      ceiling >= parent.presentationOrder.orderedEpisodeIds.length
    )
      throw new Error('recall-scope-widened');
    context.h = { kind: 'chapter-bounded', targetOrdinal: ceiling, includeTargetPreEdit: false };
  }
  if (narrow.storyTimeCeiling !== undefined) {
    if (parent.t.kind !== 'ordinal-bound' || narrow.storyTimeCeiling > parent.t.ceiling)
      throw new Error('recall-scope-widened');
    context.t = { kind: 'ordinal-bound', ceiling: narrow.storyTimeCeiling };
  }
  if (!narrowReadContext(parent, context).ok) throw new Error('recall-scope-widened');
  // Identity stays the original host context; narrowing is request-local and supplies no new grant.
  return nativeReadContextSchema.parse(context);
}

export function createWorkbenchRecallService(ports: Ports = defaults) {
  async function contextFor(
    basis: WorkbenchRecallBasis,
    abort: AbortSignal,
    assertCurrent: () => void,
    narrow?: WorkbenchRecallQueryInput['narrow'],
  ) {
    assertCurrent();
    abort.throwIfAborted();
    const historical = ports.read(basis);
    if (historical.status !== 'ok') throw new Error('recall-original-unavailable');
    const operation = historical.identity.operation;
    const bookend = await captureNativeOriginalRequestBookendForProject(operation);
    assertCurrent();
    abort.throwIfAborted();
    bookend.assertCurrent();
    const resolved = await ports.resolve({ ...operation, source: 'ordinary' });
    assertCurrent();
    abort.throwIfAborted();
    if (resolved.status !== 'qualified')
      throw new Error(`read-context-unavailable:${resolved.reason}`);
    const original = nativeReadContextSchema.parse(resolved.context);
    if (
      original.projectPath !== operation.projectPath ||
      original.sessionId !== operation.sessionId ||
      original.originalRequestId !== operation.originalRequestId ||
      original.binding?.inputEntryId !== historical.identity.inputEntryId ||
      original.binding.inputSha256 !== historical.identity.inputSha256
    )
      throw new Error('recall-original-input-mismatch');
    const context = narrowWorkbenchRecallContext(original, narrow);
    const validate = async () => {
      assertCurrent();
      abort.throwIfAborted();
      const current = await ports.resolve({
        ...operation,
        source: 'ordinary',
        expectedContextSha256: original.contextSha256,
      });
      assertCurrent();
      abort.throwIfAborted();
      if (
        current.status !== 'qualified' ||
        canonicalJsonHash(nativeReadContextSchema.parse(current.context)) !==
          canonicalJsonHash(original)
      )
        throw new Error('recall-context-changed');
    };
    await validate();
    const host: ToolHandlerContext = {
      projectDir: basis.projectPath,
      sessionId: basis.sessionId,
      params: {},
      abort,
      nativeTurnReference: {
        sessionId: operation.sessionId,
        originalRequestId: operation.originalRequestId,
      },
      readContext: context,
      validateReadContext: validate,
      retrievalQuerySession: new RetrievalQuerySession(),
    };
    return { historical, context, host, validate, bookend };
  }
  async function query(
    raw: WorkbenchRecallQueryInput,
    abort: AbortSignal,
    assertCurrent: () => void,
  ): Promise<WorkbenchRecallQueryResult> {
    const input = workbenchRecallQueryInputSchema.parse(raw);
    try {
      const selected = await contextFor(input.basis, abort, assertCurrent, input.narrow);
      const project = getProject(path.resolve(input.basis.projectPath));
      if (!project) throw new Error('project-not-registered');
      selected.host.retrievalQuerySession = new RetrievalQuerySession({
        projectId: project.projectId,
        requestId: input.requestId,
        logicalQueryId: input.requestId,
        priority: 'foreground',
        signal: abort,
      });
      const total = input.totalTokens ?? 4096;
      const branches =
        1 + Number(input.relationSeed !== undefined) + Number(input.world !== undefined);
      const perBranch = Math.max(128, Math.floor((total - 128) / branches));
      const budget = { total_tokens: perBranch, output_reserve: Math.min(64, perBranch - 1) };
      const deliveryAssertions: Array<() => void> = [];
      const storyHost: ToolHandlerContext = {
        ...selected.host,
        params: { query: input.question, k: 12, ...budget },
      };
      const story = await ports.story(storyHost);
      if (storyHost.assertSourceOccurrenceDelivery)
        deliveryAssertions.push(storyHost.assertSourceOccurrenceDelivery);
      await selected.validate();
      const metadata = object.parse(story.metadata ?? {});
      if (metadata.ok !== true)
        throw new Error(
          typeof metadata.reason === 'string' ? metadata.reason : 'retrieval-unavailable',
        );
      const entries = z
        .array(
          z
            .object({
              entryId: z.string(),
              window: z.object({
                text: z.string(),
                start: z.number(),
                end: z.number(),
                match: z.string(),
              }),
              handle: workbenchRecallAttachmentSchema.shape.handle.optional(),
              domain: z.string(),
            })
            .passthrough(),
        )
        .max(100)
        .parse(metadata.entries ?? []);
      const hits = z
        .array(z.object({ entryId: z.string(), name: z.string() }).passthrough())
        .max(100)
        .parse(metadata.hits ?? []);
      const sourceEvidence = z
        .record(
          z.string(),
          z.object({ sourceRef: sourceLifecycleRefSchema.optional() }).passthrough(),
        )
        .parse(metadata.sourceEvidence ?? {});
      const rows: WorkbenchRecallEvidenceRow[] = entries.map((entry) => {
        const revision =
          entry.handle?.sourceRevision ?? sourceEvidence[entry.entryId]?.sourceRef?.revision;
        return workbenchRecallEvidenceRowSchema.parse({
          id: entry.entryId,
          title: hits.find((hit) => hit.entryId === entry.entryId)?.name,
          fragment: entry.window.text,
          domain: entry.domain,
          state: 'lead',
          reason: 'query-preview-not-model-delivery',
          ...(revision ? { revision } : {}),
          ...(entry.handle ? { handle: entry.handle } : {}),
        });
      });
      const lexical = object.parse(metadata.lexical ?? {});
      const ambiguous = z.array(z.string()).parse(lexical.ambiguous ?? []);
      const gaps: string[] = [];
      const diagnostics = object.parse(metadata.diagnostics ?? {});
      const sdkGap = sdkNwmRecallGap(diagnostics.sdkNwm);
      if (sdkGap) gaps.push(sdkGap);
      const qualification = object.parse(diagnostics.qualification ?? {});
      const exclusions = z.record(z.string(), z.number()).parse(qualification.exclusions ?? {});
      for (const [reason, count] of Object.entries(exclusions))
        if (count) gaps.push(`${reason}:${count}`);
      if (
        qualification.examined === 0 &&
        (selected.context.h.kind === 'whole-book-author-plan'
          ? selected.context.presentationOrder.orderedEpisodeIds.length > 0
          : selected.context.h.kind === 'chapter-bounded' &&
            (selected.context.h.targetOrdinal > 0 || selected.context.h.includeTargetPreEdit))
      )
        gaps.push('index-readiness-unavailable');
      const omissions = z
        .array(z.object({ reason: z.string() }).passthrough())
        .parse(metadata.omissions ?? []);
      for (const reason of new Set(
        omissions.map((item) => item.reason).filter((reason) => reason !== 'duplicate-span'),
      ))
        gaps.push(`${reason}:${omissions.filter((item) => item.reason === reason).length}`);
      const texts = [story.output];
      const unknownFields: string[] = [];
      let worldFieldEvidence: WorldFieldEvidenceProjection | undefined;
      if (input.relationSeed) {
        const relationHost: ToolHandlerContext = {
          ...selected.host,
          params: { seed_entry_id: input.relationSeed, depth: 2, budget: 20, ...budget },
        };
        const relation = await ports.relations(relationHost);
        if (relationHost.assertSourceOccurrenceDelivery)
          deliveryAssertions.push(relationHost.assertSourceOccurrenceDelivery);
        await selected.validate();
        if (relation.metadata?.ok !== true) gaps.push('qualified-relations-unavailable');
        else texts.push(relation.output);
      }
      if (input.world) {
        if (selected.context.t.kind === 'unknown') {
          gaps.push('story-time-unknown');
          unknownFields.push(...(input.world.attrs ?? []));
        } else {
          const worldHost: ToolHandlerContext = {
            ...selected.host,
            params: {
              ...input.world,
              ...(selected.context.t.kind === 'ordinal-bound'
                ? { at: selected.context.t.ceiling }
                : {}),
            },
          };
          const world = await ports.world(worldHost);
          if (worldHost.assertSourceOccurrenceDelivery)
            deliveryAssertions.push(worldHost.assertSourceOccurrenceDelivery);
          await selected.validate();
          if (world.metadata?.ok !== true) gaps.push('qualified-world-unavailable');
          else {
            if (selected.context.t.kind === 'actual-ordinal-bound') {
              // Actual fields retain the accepted domain, time and support. Do
              // not relabel them as legacy numeric WorldFieldEvidence claims.
              const state = z
                .object({
                  time: readContextTSchema,
                  fields: z.array(
                    z
                      .object({
                        path: z.string(),
                        state: z.record(z.string(), z.unknown()),
                        conflicts: z.array(z.unknown()),
                        issueCount: z.number(),
                      })
                      .passthrough(),
                  ),
                  evidenceOnly: z.array(z.unknown()),
                  gaps: z.array(z.string()),
                })
                .safeParse(world.metadata.narrativeState);
              if (
                !state.success ||
                state.data.time.kind !== 'actual-ordinal-bound' ||
                state.data.time.point !== selected.context.t.point ||
                !sameReadOrdinalDomain(
                  state.data.time.ordinalDomainRef,
                  selected.context.t.ordinalDomainRef,
                )
              ) {
                gaps.push('actual-world-field-evidence-unavailable');
                unknownFields.push(...(input.world.attrs ?? []));
              } else {
                texts.push(world.output);
                gaps.push(...state.data.gaps);
                for (const field of state.data.fields)
                  if (field.conflicts.length || field.issueCount) unknownFields.push(field.path);
                for (const attr of input.world.attrs ?? [])
                  if (
                    !state.data.fields.some((field) => {
                      const segments = parseWorldStatePointer(field.path);
                      return (
                        segments?.[0] === attr ||
                        (segments?.length === 0 && Object.hasOwn(field.state, attr))
                      );
                    })
                  )
                    unknownFields.push(attr);
                if (unknownFields.length) gaps.push('actual-world-fields-unknown');
                if (world.metadata.completeness === 'partial-unverified')
                  gaps.push('qualified-world-partial');
              }
            } else {
              texts.push(world.output);
              const projection = worldFieldEvidenceProjectionSchema.safeParse(
                world.metadata.fieldEvidence,
              );
              if (projection.success) {
                worldFieldEvidence = projection.data;
                unknownFields.push(
                  ...projection.data.fields
                    .filter((field) => field.status === 'unknown')
                    .map((field) => field.field),
                );
              } else {
                gaps.push('world-field-evidence-unavailable');
                unknownFields.push(...(input.world.attrs ?? []));
              }
            }
          }
        }
      }
      const retrieval = object.parse(diagnostics.retrieval ?? {});
      const degradation = z
        .array(z.string())
        .max(32)
        .parse(retrieval.fallbacks ?? []);
      const text = texts.join('\n\n');
      // Include identities/scope, proof arrays, text and diagnostics in the actual wire budget.
      const result = () =>
        workbenchRecallQueryResultSchema.parse({
          status: ambiguous.length
            ? 'ambiguous'
            : gaps.length || degradation.length
              ? 'partial'
              : rows.length
                ? 'ok'
                : 'empty',
          identity: selected.historical.identity,
          requestId: input.requestId,
          question: input.question,
          scope: {
            h: selected.context.h,
            t: selected.context.t,
            pov: selected.context.pov,
            contextSha256: selected.context.contextSha256,
          },
          rows,
          text,
          gaps: [...gaps, ...ambiguous.map((value) => `ambiguous:${value}`)],
          degradation,
          unknownFields,
          counterevidenceStatus: 'not-evaluated',
          ...(worldFieldEvidence ? { worldFieldEvidence } : {}),
        });
      const exceeds = () => estimateTextTokens(JSON.stringify(result())) > total;
      if (worldFieldEvidence && exceeds()) {
        worldFieldEvidence = undefined;
        gaps.push('world-field-evidence-wire-budget-omission');
      }
      const initialRows = rows.length;
      while (rows.length && exceeds()) rows.pop();
      if (rows.length < initialRows) gaps.push('wire-row-budget-omission');
      if (exceeds()) throw new Error('recall-response-budget-exceeded');
      await selected.validate();
      for (const assertDelivery of deliveryAssertions) assertDelivery();
      selected.bookend.assertCurrent();
      return result();
    } catch (error) {
      return workbenchRecallQueryResultSchema.parse({
        status: abort.aborted ? 'cancelled' : 'unavailable',
        reason: abort.aborted ? 'cancelled' : safeReason(error),
        requestId: input.requestId,
        question: input.question,
      });
    }
  }
  async function evidence(
    raw: WorkbenchRecallEvidenceInput,
    abort: AbortSignal,
    assertCurrent: () => void,
  ): Promise<WorkbenchRecallEvidenceResult> {
    const input = workbenchRecallEvidenceInputSchema.parse(raw);
    if (input.mode === 'historical') {
      assertCurrent();
      abort.throwIfAborted();
      const result = readRetainedWorkbenchRecallEvidence(input);
      assertCurrent();
      abort.throwIfAborted();
      return result;
    }
    try {
      const selected = await contextFor(input.basis, abort, assertCurrent);
      const project = getProject(path.resolve(input.basis.projectPath));
      if (!project) throw new Error('project-not-registered');
      const scope = await NarrativeReadScope.open(project.projectId, selected.host);
      await scope.prepareEntries();
      const expanded = await expandEvidence(input.handle, scope, {
        total_tokens: input.totalTokens ?? 4096,
        output_reserve: 256,
      });
      await selected.validate();
      const result = workbenchRecallEvidenceResultSchema.parse({
        status: 'ok',
        identity: selected.historical.identity,
        mode: 'current',
        text: expanded.output,
        revision: input.handle.sourceRevision,
        handle: input.handle,
        stage: 'expanded',
        modelDelivery: 'not-observed',
        semanticVerification: 'unverified',
      });
      if (estimateTextTokens(JSON.stringify(result)) > (input.totalTokens ?? 4096))
        return { status: 'unavailable', reason: 'recall-evidence-response-budget-exceeded' };
      scope.assertSourcesCurrent();
      selected.bookend.assertCurrent();
      return result;
    } catch (error) {
      return { status: 'unavailable', reason: safeReason(error) };
    }
  }
  async function attachments(
    basisProject: string,
    sessionId: string,
    raw: readonly unknown[] | undefined,
    abort: AbortSignal,
    assertCurrent: () => void,
  ): Promise<unknown[] | undefined> {
    if (!raw) return undefined;
    if (raw.length > 200) throw new Error('recall-attachment-budget');
    const result: unknown[] = [];
    const sourceScopes: NarrativeReadScope[] = [];
    const originalAssertions: Array<() => void> = [];
    for (const value of raw) {
      const item = object.safeParse(value);
      if (!item.success || !Object.hasOwn(item.data, 'recallEvidence')) {
        result.push(value);
        continue;
      }
      if (item.data.type !== 'selection') throw new Error('recall-attachment-type-invalid');
      const operand = workbenchRecallAttachmentSchema.parse(item.data.recallEvidence);
      if (operand.basis.projectPath !== basisProject || operand.basis.sessionId !== sessionId)
        throw new Error('recall-attachment-foreign-session');
      const selected = await contextFor(operand.basis, abort, assertCurrent);
      const project = getProject(path.resolve(basisProject));
      if (!project) throw new Error('project-not-registered');
      const scope = await NarrativeReadScope.open(project.projectId, selected.host);
      await scope.prepareEntries();
      await expandEvidence(operand.handle, scope, { total_tokens: 4096, output_reserve: 256 });
      const source = readChapterSourceChecked(
        basisProject,
        operand.handle.sourceId,
        undefined,
        abort,
      );
      if (source.kind !== 'text') throw new Error('recall-attachment-source-unavailable');
      const quote = source.text.slice(operand.handle.charStart, operand.handle.charEnd);
      if (hash(quote) !== operand.handle.spanSha256)
        throw new Error('recall-attachment-anchor-changed');
      await scope.revalidate();
      await selected.validate();
      sourceScopes.push(scope);
      originalAssertions.push(selected.bookend.assertCurrent);
      // Replace only this operand. Renderer text/path/label/anchor never supply source truth.
      result.push({
        type: 'selection',
        id: typeof item.data.id === 'string' ? item.data.id : `recall:${operand.handle.spanSha256}`,
        label: operand.handle.sourceId,
        text: quote,
        sourceType: 'chapter',
        chapterId: operand.handle.sourceId,
        anchor: {
          quote,
          prefix: '',
          suffix: '',
          rangeHint: { from: operand.handle.charStart, to: operand.handle.charEnd },
        },
      });
    }
    assertCurrent();
    abort.throwIfAborted();
    for (const scope of sourceScopes) scope.assertSourcesCurrent();
    for (const assertOriginal of originalAssertions) assertOriginal();
    return result;
  }
  return { query, evidence, attachments };
}
export const workbenchRecallService = createWorkbenchRecallService();
