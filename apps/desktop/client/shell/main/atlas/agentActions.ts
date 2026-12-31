import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  atlasStoryChangeDescriptorSchema,
  atlasSyncStoryChangeEditParamsSchema,
  buildStoryPatchesFromDescriptor,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  applyStoryPatch,
  buildBootstrapAtlasCommand,
  buildEmptyAtlasWorkspace,
  cloneJson,
  collectionNames,
  isAuthorityRef,
  isAuthorityRefs,
  isId,
  isRecord,
  isStoryPatches,
  jsonDiagnostics,
  ownValue,
  readAtlasDocument,
  serializeAtlasDocument,
  stableStringify,
  type AtlasCommand,
  type AtlasWorkspace,
  type AuthorityRef,
  type CollectionName,
  type CommandReceipt,
  type StoryPatch,
} from '@closure/shared-contracts/atlas';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import type { ToolHandlerContext, ToolExecuteResponse } from '../ipc/toolHandlers/types';
import { workbenchEffectTargets } from '@closure/shell-core/core/workbenchEffects';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { NativeOriginalRequestBookend } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import {
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  parseNativeLiveToolOccurrence,
  qualifyNativeAuthorToolProducer,
  qualifyNativeWorkbenchToolProducer,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { currentNativeToolOccurrence } from '../runtime/piDurable/nativeOperationTool';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { assertWorkbenchInheritedEffect } from '../runtime/piDurable/workbenchInheritance';
import {
  WORKBENCH_ANSWER_KIND,
  WORKBENCH_QUESTION_KIND,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchAuthority';
import type { AtlasNativeDelivery } from './nativeActions';

export type AtlasAgentToolContext = ToolHandlerContext;
export interface AtlasNativeAgentResult {
  outcome: AtlasNativeDelivery;
  response: ToolExecuteResponse;
}
export type AtlasAgentParams =
  | (Pick<AtlasCommand, 'baseRevision' | 'preconditions' | 'deltas'> & {
      intent: 'design_revision';
    })
  | (Pick<AtlasCommand, 'baseRevision'> &
      Partial<Pick<AtlasCommand, 'preconditions' | 'deltas'>> & {
        intent: 'story_change';
        storyPatches?: StoryPatch[];
        descriptors?: z.infer<typeof atlasStoryChangeDescriptorSchema>[];
        eventRef: AuthorityRef;
        qualificationRef: AuthorityRef;
        sourceScope?: AuthorityRef[];
      });

export type AtlasAgentOrBootstrapParams =
  | AtlasAgentParams
  | {
      kind?: 'bootstrap_workspace';
      action?: 'bootstrap_workspace';
      intent?: 'bootstrap_workspace';
      baseRevision?: 0;
      title?: string;
      domainId?: string;
      frameId?: string;
      mapId?: string;
      layerId?: string;
      operationId?: string;
    };
const key = z.string().refine(isId),
  sha = z.string().regex(/^[a-f0-9]{64}$/);
const collection = z.custom<CollectionName>((value) =>
  collectionNames.some((name) => name === value),
);
const deltaEnvelope = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('put'),
      collection,
      id: key,
      value: z.custom<Record<string, unknown>>(isRecord),
    })
    .strict(),
  z.object({ op: z.literal('remove'), collection, id: key }).strict(),
]);
// As in the native generation boundary, parse the closed record envelope here;
// the shared command core owns collection identity and full workspace validation.
const delta = z.custom<AtlasCommand['deltas'][number]>(
  (value) => deltaEnvelope.safeParse(value).success,
);
const authorityRef = z.custom<AuthorityRef>(isAuthorityRef);
const authorityRefs = z.custom<AuthorityRef[]>(isAuthorityRefs);
const preconditionSchema = z
  .object({ collection, id: key, version: z.number().int().nonnegative().nullable() })
  .strict();
const storyPatchEnvelope = z.custom<StoryPatch>(
  (value) => isRecord(value) && isStoryPatches([value]),
);

export const atlasBootstrapWorkspaceParamsSchema = z
  .object({
    kind: z.literal('bootstrap_workspace').optional(),
    action: z.literal('bootstrap_workspace').optional(),
    intent: z.literal('bootstrap_workspace').optional(),
    baseRevision: z.literal(0).optional(),
    title: z.string().min(1).max(200).optional(),
    domainId: key.optional(),
    frameId: key.optional(),
    mapId: key.optional(),
    layerId: key.optional(),
    operationId: key.optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.kind === 'bootstrap_workspace' ||
      v.action === 'bootstrap_workspace' ||
      v.intent === 'bootstrap_workspace',
    { message: 'Expected kind, action, or intent "bootstrap_workspace"' },
  );

export const atlasAgentParamsSchema: z.ZodType<AtlasAgentParams> = z
  .object({
    intent: z.enum(['design_revision', 'story_change']),
    baseRevision: z.number().int().nonnegative(),
    preconditions: z.array(preconditionSchema).max(16_384).optional(),
    deltas: z.array(delta).max(16_384).optional(),
    storyPatches: z.array(storyPatchEnvelope).max(128).optional(),
    descriptors: z.array(atlasStoryChangeDescriptorSchema).min(1).max(32).optional(),
    eventRef: authorityRef.optional(),
    qualificationRef: authorityRef.optional(),
    sourceScope: authorityRefs.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      jsonDiagnostics(value).length !== 0 ||
      Buffer.byteLength(stableStringify(value)) > 1024 * 1024
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid JSON diagnostics or payload exceeds 1 MiB.',
      });
      return;
    }
    if (value.intent === 'design_revision') {
      if (!Array.isArray(value.preconditions) || !Array.isArray(value.deltas)) {
        ctx.addIssue({
          code: 'custom',
          message: 'design_revision requires preconditions and deltas.',
        });
      }
      if (
        value.storyPatches !== undefined ||
        value.descriptors !== undefined ||
        value.eventRef !== undefined ||
        value.qualificationRef !== undefined ||
        value.sourceScope !== undefined
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Unexpected story_change fields on design_revision.',
        });
      }
      return;
    }
    if (!value.eventRef || !value.qualificationRef) {
      ctx.addIssue({
        code: 'custom',
        message: 'story_change requires eventRef and qualificationRef.',
      });
    }
    const hasPatches = Array.isArray(value.storyPatches) && value.storyPatches.length > 0;
    const hasDescriptors = Array.isArray(value.descriptors) && value.descriptors.length > 0;
    if (!hasPatches && !hasDescriptors) {
      ctx.addIssue({
        code: 'custom',
        message: 'story_change requires non-empty storyPatches or descriptors.',
      });
    }
    if (hasPatches && !isStoryPatches(value.storyPatches)) {
      ctx.addIssue({ code: 'custom', message: 'Invalid storyPatches payload on story_change.' });
    }
  }) as unknown as z.ZodType<AtlasAgentParams>;

export const atlasAgentOrBootstrapParamsSchema: z.ZodType<AtlasAgentOrBootstrapParams> = z.union([
  atlasAgentParamsSchema,
  atlasBootstrapWorkspaceParamsSchema,
]);

const operationSchema = z
  .object({ projectPath: z.string().min(1), sessionId: key, originalRequestId: key })
  .strict();
const occurrenceSchema = z
  .object({
    kind: z.literal('live-tool'),
    sourceMessageId: z.string().regex(/^pi@[1-9][0-9]*$/),
    callId: z.string().min(1).max(4096),
    callIndex: z
      .number()
      .int()
      .min(0)
      .refine((n) => n < LIVE_TOOL_ORIGIN_SCAN_LIMIT),
    toolName: z.literal('atlas_edit'),
  })
  .strict();
export const atlasAgentProofSchema = z
  .object({
    kind: z.literal('native-atlas-agent-parent'),
    version: z.literal(1),
    operation: operationSchema,
    occurrence: occurrenceSchema,
    projectId: key,
    workId: key,
    actor: key,
    conversationId: key,
    submissionId: z.number().int().positive(),
    inputEntryId: z.number().int().positive(),
    generationTaskId: z.number().int().positive(),
    toolTaskId: z.number().int().positive(),
    paramsHash: sha,
    commandHash: sha,
    parentBindingHash: sha,
    approval: z
      .object({
        revision: z.number().int().positive(),
        questionEntryId: key,
        answerEntryId: key,
        stateHash: sha,
        questionHash: sha,
        answerHash: sha,
      })
      .strict(),
  })
  .strict();
export type AtlasAgentProof = z.infer<typeof atlasAgentProofSchema>;
export interface AtlasAgentDependencies {
  runtime: ClosurePiDurableRuntime;
  actor: string;
  projectPath: string;
  projectId: string;
  workId: string;
}
function requireAgent(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(`native-atlas-agent-${reason}`);
}
export function atlasAgentIdentity(
  ctx: AtlasAgentToolContext,
  input: Pick<AtlasAgentDependencies, 'projectPath' | 'projectId' | 'actor'>,
  workspace?: AtlasWorkspace,
) {
  requireAgent(ctx.projectDir === input.projectPath, 'project-mismatch');
  const ref = ctx.nativeTurnReference;
  requireAgent(ref?.originalRequestId && ref.toolOccurrence, 'current-tool-required');
  const occurrence = occurrenceSchema.parse(parseNativeLiveToolOccurrence(ref.toolOccurrence));
  const operation = operationSchema.parse({
    projectPath: input.projectPath,
    sessionId: ref.sessionId ?? ctx.sessionId,
    originalRequestId: ref.originalRequestId,
  });
  const params = atlasAgentParamsSchema.parse(ctx.params);
  // The occurrence, rather than mutable operands, owns identity. Changed
  // operands for the same native call must collide instead of creating a turn.
  const operationId = `atlas-ai:${nativeSourceHash({ operation, occurrence })}`;
  let command: AtlasCommand;
  if (params.intent === 'story_change') {
    if (workspace) {
      command = buildAtlasCommandFromAgentParams(workspace, params, {
        operationId,
        projectId: input.projectId,
        actorId: input.actor,
        actorKind: 'ai',
      });
    } else {
      command = {
        intent: 'story_change',
        baseRevision: params.baseRevision,
        preconditions: params.preconditions ?? [],
        deltas: params.deltas ?? [],
        operationId,
        projectId: input.projectId,
        actor: { id: input.actor, kind: 'ai' },
        eventRef: params.eventRef,
        qualificationRef: params.qualificationRef,
        ...(params.sourceScope ? { sourceScope: params.sourceScope } : {}),
        ...(params.storyPatches ? { storyPatches: params.storyPatches } : {}),
      };
    }
  } else {
    command = {
      ...params,
      operationId,
      projectId: input.projectId,
      actor: { id: input.actor, kind: 'ai' },
    };
  }
  return { operation, occurrence, params, command };
}
export type AtlasAgentIdentity = ReturnType<typeof atlasAgentIdentity>;

/** Compile an `AtlasAgentParams` or `bootstrap_workspace` payload against a concrete workspace into an `AtlasCommand`. */
export function buildAtlasCommandFromAgentParams(
  workspace: AtlasWorkspace,
  rawParams: unknown,
  identity: {
    operationId: string;
    projectId: string;
    actorId: string;
    actorKind?: 'ai' | 'author';
  },
): AtlasCommand {
  const params = atlasAgentOrBootstrapParamsSchema.parse(rawParams);
  const actor = { id: identity.actorId, kind: identity.actorKind ?? ('ai' as const) };
  if (params.intent !== 'design_revision' && params.intent !== 'story_change') {
    const boot = params as Exclude<AtlasAgentOrBootstrapParams, AtlasAgentParams>;
    const built = buildBootstrapAtlasCommand(identity.projectId, identity.actorId, boot.title, {
      operationId: identity.operationId,
      ...(boot.domainId ? { domainId: boot.domainId } : {}),
      ...(boot.frameId ? { frameId: boot.frameId } : {}),
      ...(boot.mapId ? { mapId: boot.mapId } : {}),
      ...(boot.layerId ? { layerId: boot.layerId } : {}),
    });
    return { ...built, actor };
  }
  if (params.intent === 'story_change') {
    let storyPatches: StoryPatch[] = params.storyPatches ? cloneJson(params.storyPatches) : [];
    if (params.descriptors?.length) {
      const checkedEdit = atlasSyncStoryChangeEditParamsSchema.parse({
        intent: 'story_change',
        baseRevision: params.baseRevision,
        descriptors: params.descriptors,
      });
      const builtFromDescriptors = checkedEdit.descriptors.flatMap((descriptor) =>
        buildStoryPatchesFromDescriptor(workspace, descriptor),
      );
      storyPatches = [...storyPatches, ...builtFromDescriptors];
    }
    if (!isStoryPatches(storyPatches)) {
      throw new Error('native-atlas-agent-invalid-story-patches');
    }
    for (const patch of storyPatches) {
      const target =
        patch.collection === 'objects'
          ? ownValue(workspace.objects, patch.id)
          : ownValue(workspace.connections, patch.id);
      if (
        !target ||
        target.version !== patch.version ||
        target.locks?.length ||
        !applyStoryPatch(target, patch)
      ) {
        throw new Error(
          `native-atlas-agent-story-patch-not-applicable:${patch.collection}:${patch.id}`,
        );
      }
    }
    return {
      intent: 'story_change',
      baseRevision: params.baseRevision,
      preconditions: params.preconditions ?? [],
      deltas: params.deltas ?? [],
      storyPatches,
      eventRef: params.eventRef,
      qualificationRef: params.qualificationRef,
      ...(params.sourceScope ? { sourceScope: params.sourceScope } : {}),
      operationId: identity.operationId,
      projectId: identity.projectId,
      actor,
    };
  }
  return { ...params, operationId: identity.operationId, projectId: identity.projectId, actor };
}

export interface BootstrapAtlasWorkspaceInput {
  projectPath: string;
  projectId: string;
  actorId: string;
  actorKind?: 'ai' | 'author';
  operationId?: string;
  title?: string;
  domainId?: string;
  frameId?: string;
  mapId?: string;
  layerId?: string;
}

export interface BootstrapAtlasWorkspaceResult {
  status: 'bootstrapped' | 'already-exists';
  workspace: AtlasWorkspace;
  command?: AtlasCommand;
  receipt?: CommandReceipt;
}

/**
 * 0-to-1 initialization when `<project>/maps/atlas.json` is absent.
 * Acquires `withProjectLock`, builds a revision-1 workspace using shared
 * `buildBootstrapAtlasCommand` + `applyAtlasCommand(buildEmptyAtlasWorkspace(...))`,
 * and writes atomically without overwriting an existing valid workspace.
 */
export async function bootstrapAtlasWorkspace(
  input: BootstrapAtlasWorkspaceInput,
): Promise<BootstrapAtlasWorkspaceResult> {
  const atlasPath = path.join(input.projectPath, 'maps', 'atlas.json');
  assertWithinProject(input.projectPath, atlasPath);
  return withProjectLock(input.projectPath, () => {
    const current = readNativeConsumedFile(atlasPath, input.projectPath);
    if (current.bytes !== null) {
      const parsed = readAtlasDocument(current.bytes.toString('utf-8'), input.projectId);
      if (parsed.status !== 'ok') {
        throw new Error(`atlas-bootstrap:corrupt-existing-workspace:${parsed.status}`);
      }
      return { status: 'already-exists' as const, workspace: parsed.workspace };
    }
    const baseCommand = buildBootstrapAtlasCommand(input.projectId, input.actorId, input.title, {
      ...(input.operationId ? { operationId: input.operationId } : {}),
      ...(input.domainId ? { domainId: input.domainId } : {}),
      ...(input.frameId ? { frameId: input.frameId } : {}),
      ...(input.mapId ? { mapId: input.mapId } : {}),
      ...(input.layerId ? { layerId: input.layerId } : {}),
    });
    const command: AtlasCommand = {
      ...baseCommand,
      actor: { id: input.actorId, kind: input.actorKind ?? 'author' },
    };
    const empty = buildEmptyAtlasWorkspace(input.projectId);
    // 0-to-1 bootstrap on an absent maps/atlas.json runs under projectWriteLock, so host policy permits AI seed creation.
    const applied = applyAtlasCommand(empty, command, { check: () => [] });
    if (applied.receipt.status !== 'applied') {
      const diag = applied.receipt.diagnostics[0];
      throw new Error(`atlas-bootstrap:command-${applied.receipt.status}:${diag?.code ?? ''}`);
    }
    if (!existsSync(path.dirname(atlasPath))) {
      mkdirSync(path.dirname(atlasPath), { recursive: true });
    }
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(applied.workspace), 'utf8');
    return {
      status: 'bootstrapped' as const,
      workspace: applied.workspace,
      command,
      receipt: applied.receipt,
    };
  });
}

const RESERVED_NON_FINITE_ROUTE_NAMESPACES = new Set(['closure:star', 'closure:backroom']);

/**
 * Builds an explicit `design_revision` command that upgrades legacy `compute: []`
 * plain `plane` / `topology` domains (with no `ruleRefs` and no reserved routing
 * extensions) to `compute: ['finite-route']` so Dijkstra `queryRoute` is unlocked.
 * Returns `null` when no eligible legacy domain needs upgrading.
 */
export function ensureAtlasFiniteRouteDomainCommand(
  workspace: AtlasWorkspace,
  identity: { operationId: string; actorId: string; actorKind?: 'author' | 'ai' },
): AtlasCommand | null {
  const deltas: AtlasCommand['deltas'] = [];
  const preconditions: AtlasCommand['preconditions'] = [];
  for (const domain of Object.values(workspace.domains)) {
    const alreadyEnabled = domain.capabilities.compute.some(
      (capability) => capability === 'route' || capability === 'finite-route',
    );
    if (alreadyEnabled) continue;
    if (domain.geometryKind !== 'plane' && domain.geometryKind !== 'topology') continue;
    if (domain.ruleRefs.length > 0) continue;
    if (domain.extensions?.some((ext) => RESERVED_NON_FINITE_ROUTE_NAMESPACES.has(ext.namespace)))
      continue;

    preconditions.push({ collection: 'domains', id: domain.domainId, version: domain.version });
    deltas.push({
      op: 'put',
      collection: 'domains',
      id: domain.domainId,
      value: {
        ...cloneJson(domain),
        capabilities: {
          ...cloneJson(domain.capabilities),
          compute: [...domain.capabilities.compute, 'finite-route'],
        },
      },
    });
  }
  if (!deltas.length) return null;
  return {
    operationId: identity.operationId,
    projectId: workspace.projectId,
    baseRevision: workspace.revision,
    actor: { id: identity.actorId, kind: identity.actorKind ?? 'author' },
    intent: 'design_revision',
    preconditions,
    deltas,
  };
}

function record(
  tx: BetterSqliteTransactionContext,
  table: 'entries' | 'tasks',
  id: number,
): unknown {
  return JSON.parse(
    tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ?? 'null',
  );
}
function authorEntry(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  entryId: string,
  kind: string,
  requestPrefix: string,
) {
  const value = z
    .object({
      id: z.number().int().positive(),
      conversationId: z.number().int().positive(),
      kind: z.literal(kind),
      data: z.record(z.string(), z.unknown()),
    })
    .passthrough()
    .parse(record(tx, 'entries', Number(entryId)));
  requireAgent(
    String(value.id) === entryId &&
      String(value.conversationId) === conversationId &&
      typeof value.data.requestId === 'string',
    'author-entry-mismatch',
  );
  const submission = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(conversationId),
      `${requestPrefix}:${value.data.requestId}`,
    )?.record ?? 'null',
  );
  requireAgent(
    isRecord(submission) &&
      submission.type === 'write' &&
      submission.status === 'done' &&
      submission.entry === value.id &&
      String(submission.conversationId) === conversationId,
    'author-submission-uncommitted',
  );
  return value;
}

/** Genuine current-tool + author-answer proof. A callback or read locator alone
 * cannot pass the independent native record/accepted-operand/workbench checks. */
export function readAtlasAgentProof(
  tx: BetterSqliteTransactionContext,
  input: AtlasAgentDependencies,
  identity: AtlasAgentIdentity,
  original: NativeOriginalRequestBookend,
): AtlasAgentProof {
  // The existing operation wrapper confirms chapter-specific evidence. Do not
  // enter it with Atlas data before an actual Atlas disposition seam exists.
  requireAgent(
    currentNativeToolOccurrence() === undefined,
    'native-operation-atlas-bridge-unavailable',
  );
  input.runtime.owner.guard(tx);
  original.assertCurrent();
  const parent = original.original,
    { operation, occurrence, command, params } = identity;
  requireAgent(
    parent.projectPath === input.projectPath &&
      parent.sessionId === operation.sessionId &&
      parent.originalRequestId === operation.originalRequestId &&
      parent.actor === input.actor &&
      parent.toolOccurrence &&
      nativeSourceHash(parent.toolOccurrence) === nativeSourceHash(occurrence),
    'parent-mismatch',
  );
  const mappings = tx.allSync<{ conversation_id: string }>(
    `SELECT conversation_id FROM closure_pi_session_map
    WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')`,
    input.projectPath,
    operation.sessionId,
  );
  requireAgent(
    mappings.length === 1 && mappings[0].conversation_id === parent.conversationId,
    'parent-map-mismatch',
  );
  const submission = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(parent.conversationId),
      operation.originalRequestId,
    )?.record ?? 'null',
  );
  const assistant = record(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)));
  requireAgent(
    isRecord(assistant) && Number.isSafeInteger(assistant.byTaskId),
    'assistant-unavailable',
  );
  const generation = record(tx, 'tasks', Number(assistant.byTaskId));
  const checkpoint =
    isRecord(generation) && isRecord(generation.state) ? generation.state.checkpoint : undefined;
  const ids = isRecord(checkpoint) ? checkpoint.tools : undefined;
  requireAgent(
    Array.isArray(ids) &&
      ids.length <= LIVE_TOOL_ORIGIN_SCAN_LIMIT &&
      ids.every((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0),
    'tool-window-unavailable',
  );
  const facts = {
    conversationId: parent.conversationId,
    originalRequestId: operation.originalRequestId,
    occurrence,
    submission,
    inputEntry: record(tx, 'entries', parent.inputEntryId),
    assistant,
    generation,
    tools: ids.map((id) => record(tx, 'tasks', id)),
  };
  const memo =
    isRecord(generation) && isRecord(generation.memos)
      ? generation.memos[PREPARATION_ORIGIN_MEMO]
      : undefined;
  const producer =
    isRecord(memo) && memo.kind === 'generic'
      ? qualifyNativeWorkbenchToolProducer(tx, facts, input.projectPath, nativeSourceHash(params))
      : qualifyNativeAuthorToolProducer({ ...facts, acceptedParamsHash: nativeSourceHash(params) });
  requireAgent(
    producer.taskId === parent.taskId &&
      producer.toolTaskId === parent.toolTaskId &&
      producer.submissionId === parent.submissionId &&
      producer.paramsHash === nativeSourceHash(params) &&
      producer.callArgumentsHash === producer.paramsHash,
    'accepted-tool-mismatch',
  );

  const targets = workbenchEffectTargets('atlas_edit', params, input.projectPath);
  requireAgent(
    targets.length === 1 && targets[0].domain === 'file' && targets[0].id === 'maps/atlas.json',
    'exact-target-required',
  );
  assertWorkbenchInheritedEffect(tx, input.runtime.authority, {
    ...operation,
    conversationId: parent.conversationId,
    workId: input.workId,
    actor: input.actor,
    effect: { taskId: operation.originalRequestId, toolId: 'atlas_edit', targets },
  });
  const state = input.runtime.authority.readWorkbenchInTx(tx, parent.conversationId);
  // First bounded lane consumes an explicit allow answer on this same parent.
  // Inherited-only or other semantic producer lanes remain unavailable.
  requireAgent(
    state?.state === 'execution' &&
      state.grant &&
      state.grant.revokedAtMs === undefined &&
      state.workId === input.workId &&
      state.sessionId === operation.sessionId,
    'same-parent-author-approval-required',
  );
  const grant = state.grant;
  const question = authorEntry(
    tx,
    parent.conversationId,
    grant.questionEntryId,
    WORKBENCH_QUESTION_KIND,
    'workbench-question',
  );
  const answer = authorEntry(
    tx,
    parent.conversationId,
    grant.answerEntryId,
    WORKBENCH_ANSWER_KIND,
    'workbench-answer',
  );
  requireAgent(
    question.data.workId === input.workId &&
      answer.data.workId === input.workId &&
      question.data.sessionId === operation.sessionId &&
      answer.data.sessionId === operation.sessionId &&
      question.data.requestId === grant.questionId &&
      answer.id > question.id &&
      answer.data.questionId === grant.questionId &&
      answer.data.allow === true &&
      answer.data.text === grant.answerText &&
      nativeSourceHash(answer.data.scope) === nativeSourceHash(grant.scope),
    'author-approval-evidence-mismatch',
  );
  const binding = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    parent.conversationId,
    operation.originalRequestId,
  );
  requireAgent(binding, 'parent-binding-unavailable');
  return atlasAgentProofSchema.parse({
    kind: 'native-atlas-agent-parent',
    version: 1,
    operation,
    occurrence,
    projectId: input.projectId,
    workId: input.workId,
    actor: input.actor,
    conversationId: parent.conversationId,
    submissionId: producer.submissionId,
    inputEntryId: parent.inputEntryId,
    generationTaskId: producer.taskId,
    toolTaskId: producer.toolTaskId,
    paramsHash: nativeSourceHash(params),
    commandHash: nativeSourceHash(command),
    parentBindingHash: nativeSourceHash(JSON.parse(binding.binding_json)),
    approval: {
      revision: state.revision,
      questionEntryId: grant.questionEntryId,
      answerEntryId: grant.answerEntryId,
      stateHash: nativeSourceHash(state),
      questionHash: nativeSourceHash(question),
      answerHash: nativeSourceHash(answer),
    },
  });
}
