import { readSourceUpdateActionHistoryInTx } from './sourceUpdateResumeFacts';
import { createHash } from 'node:crypto';
import {
  loadAgentPrompt,
  renderTemplate,
  worldExtractionPromptVariables,
  registerBuiltinTools,
  registry,
  projectToolSpecForNative,
} from '@closure/desktop-agent';
import {
  worldPatchAxisSchema,
  worldSubjectSchema,
  sceneGraphSchema,
  isCliProtocol,
  type ModelRef,
  type ResolvedModel,
  type PiNativeChapterSourceBasis,
  type PiNativeOperationCapture,
  type PiNativeOperationRef,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';
import { resolveModel } from '../../ipc/modelGatewayIpc';
import {
  workbenchSourceUpdatePacketSchema,
  workbenchSourceUpdatePrepareInputSchema,
  type WorkbenchSourceUpdatePacket,
  type WorkbenchSourceUpdatePrepareInput,
} from '@closure/shared-contracts';
import {
  resolveProjectWorkIdentity,
  observeSourceLive,
  validateExpectedSources,
} from '../../fs/sourceObserver';
import { withProjectLock } from '../../fs/projectWriteLock';
import { readChapterSource, resolveEpisodeMetaForChapter } from '../../db/chapterChunkIndexer';
import { assertWithinProject } from '../../core/pathGuard';
import { readNativeConsumedFile } from '../../fs/nativeConsumedFiles';
import {
  createNativeChapterSourceValidator,
  nativeChapterWorldSource,
} from '../nativeChapterSourceReceipt';
import { readWorldSourceProjection } from '../../db/worldStateRepository';
import { captureNativeSourceBasis } from './nativeOrdinarySource';
import {
  readNativeOperationCapture,
  parseNativeConfiguredRole,
  type NativeOperationCapture,
} from './nativeOperation';
import { nativeSourceHash, nativeSourceJson } from './nativeOperationTool';
import { isPlainObject } from './runBudget';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import path from 'node:path';

export const SOURCE_UPDATE_ACTION_KIND = 'closure.source-update-action';
export const SOURCE_UPDATE_CLAIM_KIND = 'closure.source-update-claim';
export const SOURCE_UPDATE_RESULT_KIND = 'closure.source-update-result';
export const SOURCE_UPDATE_REVISION = 'closure.source-update-action';
const fail = (reason: string): never => {
  throw new Error(`native-source-update-${reason}`);
};
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export interface SourceUpdateAnnotationIdentities {
  worldSourceSha256: string;
  subjects: { id: string; type: string; name?: string; sourceCardId?: string }[];
}
const annotationSubjectSchema = worldSubjectSchema
  .pick({ id: true, type: true, name: true, sourceCardId: true })
  .strict();

export interface NativeSourceUpdateArtifact {
  version: 1;
  packet: WorkbenchSourceUpdatePacket;
  basis: PiNativeChapterSourceBasis;
  files: { chapterId: string; source: ReturnType<typeof readNativeConsumedFile>['source'] }[];
  modelCapture: NativeOperationCapture | null;
  worldManifest: PiNativeToolSpec | null;
  modelConfigSha256?: string;
  annotationIdentities?: SourceUpdateAnnotationIdentities;
}
const captures = new WeakMap<object, NativeSourceUpdateArtifact>();

/** Private evidence for configured routing and supported model controls.
 * Keep this projection explicit: future resolver metadata and credential fields
 * must not silently enter persisted proofs. An injected execution resolver may
 * represent the same configuration, but cannot replace the configured route. */
export function sourceUpdateModelConfigSha256(
  capture: NativeOperationCapture,
  resolve: (ref: ModelRef) => ResolvedModel = resolveModel,
): string {
  const fingerprint = (resolver: (ref: ModelRef) => ResolvedModel) =>
    nativeSourceHash({
      version: 1,
      roles: Object.keys(capture.roles)
        .sort()
        .map((role) => {
          const selection = capture.roles[role];
          return {
            role,
            selection,
            targets: [selection.modelRef, ...selection.fallbacks.map((item) => item.ref)].map(
              (ref) => {
                const model = resolver(ref);
                if (
                  model.keyId !== ref.keyId ||
                  model.modelId !== ref.modelId ||
                  model.capability === 'image'
                )
                  return fail('model-config-changed');
                return {
                  keyId: model.keyId,
                  modelId: model.modelId,
                  protocol: model.protocol,
                  capability: model.capability,
                  thinkingKind: model.thinkingKind ?? null,
                  vision: model.vision ?? null,
                  limits: {
                    contextWindow: model.limits?.contextWindow ?? null,
                    maxOutputTokens: model.limits?.maxOutputTokens ?? null,
                  },
                  transport: isCliProtocol(model.protocol)
                    ? {
                        cliExecutable: model.cliExecutable ?? null,
                        cliConfigRef: model.cliConfigRef ?? null,
                        configuredMaxOutputTokens: model.configuredMaxOutputTokens ?? null,
                      }
                    : {
                        baseUrl: model.baseUrl,
                        clientUserAgent: model.clientUserAgent ?? null,
                        extraBody: model.extraBody ?? {},
                        defaultTemperature: model.defaultTemperature ?? null,
                        defaultTopP: model.defaultTopP ?? null,
                        defaultFrequencyPenalty: model.defaultFrequencyPenalty ?? null,
                        defaultPresencePenalty: model.defaultPresencePenalty ?? null,
                        timeoutSeconds: model.timeoutSeconds ?? null,
                        verifySsl: model.verifySsl === true,
                        streamingDisabled: model.streamingDisabled === true,
                      },
                };
              },
            ),
          };
        }),
    });
  const configured = fingerprint(resolveModel);
  if (resolve !== resolveModel && fingerprint(resolve) !== configured)
    return fail('model-config-changed');
  return configured;
}

/** Main author endpoint, before extraction or host creation. The argument object
 * itself is the opaque process-local carrier; IPC/model JSON cannot mint it. */
export async function captureNativeSourceUpdateAction(
  input: WorkbenchSourceUpdatePrepareInput,
  captureModels: () => PiNativeOperationCapture,
  now: () => number = Date.now,
): Promise<void> {
  workbenchSourceUpdatePrepareInputSchema.parse(input);
  if (captures.has(input)) return fail('capture-already-used');
  const frozen = structuredClone(input);
  const artifact = await withProjectLock(
    input.projectPath,
    async (): Promise<NativeSourceUpdateArtifact> => {
      const identity = resolveProjectWorkIdentity(frozen.projectPath);
      if (!identity.ok) return fail(`work-${identity.errorKind}`);
      const basis = captureNativeSourceBasis(frozen.projectPath);
      let annotationIdentities: SourceUpdateAnnotationIdentities | undefined;
      if (frozen.stages.includes('world') && basis.world.state === 'present') {
        const snapshot = readWorldSourceProjection(basis.world.projectId);
        if (nativeChapterWorldSource(snapshot).valueSha256 !== basis.world.valueSha256)
          return fail('annotation-identities-source-drift');
        annotationIdentities = {
          worldSourceSha256: basis.world.valueSha256,
          subjects: snapshot.subjects.map((subject) => ({
            id: subject.id,
            type: subject.type,
            ...(subject.name === undefined ? {} : { name: subject.name }),
            ...(subject.sourceCardId === undefined ? {} : { sourceCardId: subject.sourceCardId }),
          })),
        };
      }
      const selections: WorkbenchSourceUpdatePacket['selections'] = [];
      const files: NativeSourceUpdateArtifact['files'] = [];
      for (const chapterId of frozen.chapterIds) {
        if (chapterId === '.' || chapterId === '..' || /[/\\]/.test(chapterId))
          return fail('chapter-target-invalid');
        const absolute = path.join(frozen.projectPath, 'chapters', `${chapterId}.md`);
        assertWithinProject(frozen.projectPath, absolute);
        const file = readNativeConsumedFile(absolute);
        if (file.source.sha256 === null) return fail('chapter-unavailable');
        let observedBytes: Buffer | undefined;
        const prose = readChapterSource(frozen.projectPath, chapterId, (bytes) => {
          observedBytes = bytes;
        });
        if (prose === undefined || !observedBytes || sha(observedBytes) !== file.source.sha256)
          return fail('chapter-capture-drift');
        const mapping = await resolveEpisodeMetaForChapter(frozen.projectPath, chapterId);
        if (!mapping.episodeId || mapping.episodeIndex === null)
          return fail('chapter-mapping-unavailable');
        const chapter = observeSourceLive(frozen.projectPath, {
          work: identity.identity,
          domain: 'chapter-file',
          sourceId: chapterId,
        });
        const document = observeSourceLive(frozen.projectPath, {
          work: identity.identity,
          domain: 'project-document',
          sourceId: 'project.yaml',
        });
        if (!chapter.ok || !document.ok || chapter.observation.ref.revision !== file.source.sha256)
          return fail('source-capture-unavailable');
        selections.push({
          chapterId,
          episodeId: mapping.episodeId,
          episodeIndex: mapping.episodeIndex,
          sourceRefs: [document.observation.ref, chapter.observation.ref],
          rawChapterSha256: file.source.sha256,
          draftSha256: sha(prose),
        });
        files.push({ chapterId, source: file.source });
      }
      const modelCapture = frozen.stages.includes('world')
        ? readNativeOperationCapture(captureModels(), frozen.projectPath)
        : null;
      if (
        modelCapture &&
        (Object.keys(modelCapture.roles).some(
          (role) => role !== 'source-update-world' && role !== 'vision',
        ) ||
          !modelCapture.roles['source-update-world'] ||
          modelCapture.roles['source-update-world'].permissionMode !== 'readonly' ||
          (modelCapture.roles['source-update-world'].toolCandidates?.length ?? 0) !== 0)
      )
        return fail('model-purpose-invalid');
      // No vision/image preparation belongs to a source-update action.
      if (modelCapture) delete (modelCapture.roles as Record<string, unknown>).vision;
      const modelConfigSha256 = modelCapture
        ? sourceUpdateModelConfigSha256(modelCapture)
        : undefined;
      const steps: WorkbenchSourceUpdatePacket['steps'] = [];
      const recipes: Record<string, { system: string; userTemplate: string }> = {};
      if (modelCapture)
        for (const axis of worldPatchAxisSchema.options) {
          const prompt = await loadAgentPrompt(`event-extractor-${axis}`);
          if (!prompt.system || !prompt.userTemplate) return fail('recipe-unavailable');
          recipes[axis] = prompt;
          for (const selected of selections) {
            const prose = readChapterSource(frozen.projectPath, selected.chapterId);
            if (prose === undefined || sha(prose) !== selected.draftSha256)
              return fail('chapter-capture-drift');
            const user = renderTemplate(
              prompt.userTemplate,
              sourceUpdatePromptVariables(prose, selected.episodeId, basis, annotationIdentities),
            );
            const stepId = `${sha(selected.chapterId).slice(0, 32)}:${axis}`;
            steps.push({
              id: stepId,
              chapterId: selected.chapterId,
              episodeId: selected.episodeId,
              stage: 'world',
              axis,
              role: 'source-update-world',
              invocationKey: `source-update:${sha(frozen.actionId)}:${stepId}`,
              attempt: 1,
              systemSha256: sha(prompt.system),
              inputSha256: sha(user),
            });
          }
        }
      const selection = modelCapture?.roles['source-update-world'];
      const packet = workbenchSourceUpdatePacketSchema.parse({
        version: 1,
        purpose: 'source-update',
        actionId: frozen.actionId,
        projectPath: frozen.projectPath,
        work: identity.identity,
        selections,
        stages: frozen.stages,
        recipe: {
          id: 'world-extractor-v1',
          parser: 'axis-extraction-v1',
          sha256: nativeSourceHash(recipes),
        },
        steps,
        models: selection
          ? [
              {
                role: 'source-update-world',
                modelRef: selection.modelRef,
                fallbacks: selection.fallbacks,
                selectionSha256: nativeSourceHash(selection),
              },
            ]
          : [],
        budget: modelCapture
          ? { planId: modelCapture.planId, ceilingTokens: modelCapture.ceilingTokens }
          : null,
        sourceBasisSha256: nativeSourceHash(basis),
        capturedAtMs: now(),
        unavailableStages: [],
      });
      let worldManifest: PiNativeToolSpec | null = null;
      if (modelCapture) {
        registerBuiltinTools();
        const tool = registry.get('write_world_events');
        if (!tool) return fail('publication-manifest-unavailable');
        worldManifest = projectToolSpecForNative(tool);
      }
      const result: NativeSourceUpdateArtifact = {
        version: 1,
        packet,
        basis,
        files,
        modelCapture,
        worldManifest,
        ...(annotationIdentities === undefined ? {} : { annotationIdentities }),
        ...(modelConfigSha256 === undefined ? {} : { modelConfigSha256 }),
      };
      await validateNativeSourceUpdateArtifact(result);
      return result;
    },
  );
  if (nativeSourceHash(input) !== nativeSourceHash(frozen)) return fail('intake-changed');
  captures.set(input, artifact);
}

/** No original prose cache: prompts are reproduced from the still-exact selected
 * saved source, then compared to the immutable pre-extraction hashes. */
export function sourceUpdatePromptVariables(
  prose: string,
  episodeId: string,
  basis: PiNativeChapterSourceBasis,
  annotationIdentities?: SourceUpdateAnnotationIdentities,
): Record<string, string> {
  const graph = sceneGraphSchema.safeParse(basis.project.scene_graph ?? {});
  const project = basis.project;
  const ledger = isPlainObject(project.promise_registry) ? project.promise_registry : {};
  const promises = Array.isArray(ledger.promises)
    ? ledger.promises.filter(isPlainObject).map((row) => ({
        id: row.id,
        title: row.title,
        summary: row.summary,
        payoffExpectation: row.payoffExpectation,
      }))
    : [];
  const arrangements = Array.isArray(ledger.arrangements)
    ? ledger.arrangements
        .filter(isPlainObject)
        .filter((row) => row.episodeId === episodeId)
        .map((row) => ({
          id: row.id,
          promiseId: row.promiseId,
          episodeId: row.episodeId,
          sceneRef: row.sceneRef,
          kind: row.kind,
          note: row.note,
        }))
    : [];
  const authorEntities = Array.isArray(project.asset_cards)
    ? project.asset_cards
        .filter(isPlainObject)
        .map((card) => ({ id: card.id, type: card.type, name: card.name, identity: card.identity }))
    : [];
  const characters = Array.isArray(project.asset_cards)
    ? project.asset_cards
        .filter(isPlainObject)
        .filter((card) => card.type === 'character')
        .map((card) => ({ id: card.id, name: card.name }))
    : [];
  return {
    ...worldExtractionPromptVariables(
      prose,
      episodeId,
      graph.success ? graph.data : sceneGraphSchema.parse({}),
    ),
    sourceAnnotationContext: JSON.stringify({
      promises,
      arrangements,
      characters,
      authorEntities,
      worldSubjects: annotationIdentities?.subjects,
      // Domain registration only. Author values/plans never supply actual time.
      timeDomains: graph.success
        ? [
            ...new Map(
              [
                ...(graph.data.narrativeTime?.calendars.map((calendar) => calendar.domain) ?? []),
                ...(graph.data.narrativeTime?.anchors.map((anchor) => anchor.domain) ?? []),
              ].map((domain) => [nativeSourceHash(domain), domain]),
            ).values(),
          ]
        : [],
      coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
      rule: 'Only exact registered IDs and explicit source assertions. Event, acquisition and disclosure times are independent; omit unsupported dimensions.',
    }),
  };
}

export function consumeNativeSourceUpdateCapture(
  input: WorkbenchSourceUpdatePrepareInput,
): NativeSourceUpdateArtifact {
  const artifact = captures.get(input);
  if (
    !artifact ||
    nativeSourceHash({
      projectPath: artifact.packet.projectPath,
      actionId: artifact.packet.actionId,
      chapterIds: artifact.packet.selections.map((item) => item.chapterId),
      stages: artifact.packet.stages,
    }) !== nativeSourceHash(input)
  )
    return fail('capture-unqualified');
  captures.delete(input);
  return structuredClone(artifact);
}

export function parseNativeSourceUpdateArtifact(value: unknown): NativeSourceUpdateArtifact {
  if (
    !isPlainObject(value) ||
    Object.keys(value)
      .filter((key) => key !== 'modelConfigSha256' && key !== 'annotationIdentities')
      .sort()
      .join(',') !== 'basis,files,modelCapture,packet,version,worldManifest' ||
    value.version !== 1
  )
    return fail('artifact-corrupt');
  if (
    'modelConfigSha256' in value &&
    (typeof value.modelConfigSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.modelConfigSha256))
  )
    return fail('artifact-config-proof-corrupt');
  const packet = workbenchSourceUpdatePacketSchema.parse(value.packet);
  if (
    !isPlainObject(value.basis) ||
    value.basis.version !== 1 ||
    !isPlainObject(value.basis.project)
  )
    return fail('artifact-source-mismatch');
  const basis = value.basis as unknown as PiNativeChapterSourceBasis;
  if ('annotationIdentities' in value) {
    const identities = value.annotationIdentities;
    if (
      !isPlainObject(identities) ||
      Object.keys(identities).sort().join(',') !== 'subjects,worldSourceSha256' ||
      !isPlainObject(value.basis.world) ||
      basis.world.state !== 'present' ||
      typeof identities.worldSourceSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(identities.worldSourceSha256) ||
      identities.worldSourceSha256 !== basis.world.valueSha256 ||
      !Array.isArray(identities.subjects)
    )
      return fail('artifact-annotation-identities-corrupt');
    const subjects = identities.subjects.map((subject) => annotationSubjectSchema.parse(subject));
    if (new Set(subjects.map((subject) => subject.id)).size !== subjects.length)
      return fail('artifact-annotation-identities-corrupt');
  }
  if (
    nativeSourceHash(basis) !== packet.sourceBasisSha256 ||
    !Array.isArray(value.files) ||
    value.files.length !== packet.selections.length
  )
    return fail('artifact-source-mismatch');
  for (let index = 0; index < value.files.length; index++) {
    const file = value.files[index];
    if (
      !isPlainObject(file) ||
      file.chapterId !== packet.selections[index].chapterId ||
      !isPlainObject(file.source) ||
      file.source.sha256 !== packet.selections[index].rawChapterSha256 ||
      !isPlainObject(file.source.fingerprint)
    )
      return fail('artifact-file-mismatch');
  }
  if (packet.budget === null) {
    if (
      value.modelCapture !== null ||
      value.worldManifest !== null ||
      value.modelConfigSha256 !== undefined
    )
      return fail('artifact-model-mismatch');
  } else {
    const capture = value.modelCapture;
    if (
      !isPlainObject(capture) ||
      capture.projectPath !== packet.projectPath ||
      capture.planId !== packet.budget.planId ||
      capture.ceilingTokens !== packet.budget.ceilingTokens ||
      !isPlainObject(capture.roles) ||
      Object.keys(capture.roles).length !== 1
    )
      return fail('artifact-model-mismatch');
    for (const model of packet.models) {
      const selection = parseNativeConfiguredRole(capture.roles[model.role]);
      if (
        selection.permissionMode !== 'readonly' ||
        (selection.toolCandidates?.length ?? 0) !== 0 ||
        nativeSourceHash(selection) !== model.selectionSha256 ||
        nativeSourceHash(selection.modelRef) !== nativeSourceHash(model.modelRef) ||
        nativeSourceHash(selection.fallbacks) !== nativeSourceHash(model.fallbacks)
      )
        return fail('artifact-model-mismatch');
    }
    if (
      !isPlainObject(value.worldManifest) ||
      value.worldManifest.id !== 'write_world_events' ||
      typeof value.worldManifest.description !== 'string' ||
      !isPlainObject(value.worldManifest.parametersJson)
    )
      return fail('artifact-publication-manifest-mismatch');
  }
  return structuredClone(value) as unknown as NativeSourceUpdateArtifact;
}

export async function validateNativeSourceUpdateArtifact(
  artifact: NativeSourceUpdateArtifact,
  own?: {
    operation: PiNativeOperationRef;
    readReceipts: Parameters<typeof createNativeChapterSourceValidator>[0]['readReceipts'];
  },
  resolve: (ref: ModelRef) => ResolvedModel = resolveModel,
): Promise<void> {
  const { packet } = artifact;
  if (
    artifact.modelCapture &&
    artifact.modelConfigSha256 !== undefined &&
    sourceUpdateModelConfigSha256(artifact.modelCapture, resolve) !== artifact.modelConfigSha256
  )
    return fail('model-config-changed');
  const identity = resolveProjectWorkIdentity(packet.projectPath);
  if (!identity.ok || nativeSourceHash(identity.identity) !== nativeSourceHash(packet.work))
    return fail('work-drift');
  // A derived world output is not a consumed dependency on its own previous
  // projection. The separate native world guard may advance only by exact
  // adjacent confirmed own receipts; every other consumed fact remains frozen.
  const current = captureNativeSourceBasis(packet.projectPath);
  const compared = own ? { ...current, world: artifact.basis.world } : current;
  if (nativeSourceHash(compared) !== packet.sourceBasisSha256) return fail('source-drift');
  if (own) {
    const source = await createNativeChapterSourceValidator({
      projectPath: packet.projectPath,
      basis: artifact.basis,
      readReceipts: own.readReceipts,
    });
    source.bindOperation(own.operation);
    await source.validateSource();
  }
  for (const file of artifact.files) {
    const absolute = path.join(packet.projectPath, 'chapters', `${file.chapterId}.md`);
    assertWithinProject(packet.projectPath, absolute);
    if (nativeSourceHash(readNativeConsumedFile(absolute).source) !== nativeSourceHash(file.source))
      return fail('chapter-drift');
  }
  const result = await validateExpectedSources({
    projectPath: packet.projectPath,
    expected: packet.selections.flatMap((item) => item.sourceRefs),
  });
  if (result.some((item) => !item.ok)) return fail('source-qualification-changed');
}

/** Exact original native write, binding and map. Safe for a detached read
 * transaction; this function never opens a host or grants/cancels work. */
export function readNativeSourceUpdateInTx(
  tx: Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>,
  input: { operation: PiNativeOperationRef; actor: string },
) {
  const { operation } = input;
  const rows = tx.allSync<{ conversation_id: string }>(
    "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND business_id=? LIMIT 2",
    operation.projectPath,
    operation.sessionId,
  );
  if (rows.length !== 1) return fail('map-unavailable');
  const conversationId = rows[0].conversation_id;
  const binding: unknown = JSON.parse(
    tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      operation.originalRequestId,
    )?.binding_json ?? 'null',
  );
  const submission: unknown = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(conversationId),
      operation.originalRequestId,
    )?.record ?? 'null',
  );
  if (
    !isPlainObject(binding) ||
    binding.conversationId !== conversationId ||
    binding.requestId !== operation.originalRequestId ||
    !isPlainObject(binding.authority) ||
    binding.authority.actor !== input.actor ||
    binding.authority.projectPath !== operation.projectPath ||
    !isPlainObject(binding.authority.revisions) ||
    !isPlainObject(submission) ||
    submission.type !== 'write' ||
    !positive(submission.id) ||
    !positive(submission.entry) ||
    submission.requestId !== operation.originalRequestId ||
    String(submission.conversationId) !== conversationId
  )
    return fail('original-unavailable');
  const entry: unknown = JSON.parse(
    tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.entry)
      ?.record ?? 'null',
  );
  if (
    !isPlainObject(entry) ||
    entry.kind !== SOURCE_UPDATE_ACTION_KIND ||
    entry.id !== submission.entry ||
    String(entry.conversationId) !== conversationId
  )
    return fail('original-entry-mismatch');
  const artifact = parseNativeSourceUpdateArtifact(entry.data);
  const packetHash = nativeSourceHash(artifact);
  if (
    artifact.packet.projectPath !== operation.projectPath ||
    binding.authority.revisions[SOURCE_UPDATE_REVISION] !== packetHash ||
    operation.sessionId !== `source-update:${sha(artifact.packet.actionId)}` ||
    operation.originalRequestId !== `${operation.sessionId}:original` ||
    binding.payloadHash !==
      nativeSourceHash({
        type: 'write',
        requestId: operation.originalRequestId,
        entry: { kind: SOURCE_UPDATE_ACTION_KIND, data: nativeSourceJson(artifact) },
      })
  )
    return fail('original-packet-mismatch');
  if (artifact.modelCapture === null && binding.runBudget !== undefined)
    return fail('no-model-budget-forged');
  return { artifact, packetHash, conversationId, binding, entry, submission };
}

export function sourceUpdateOperation(projectPath: string, actionId: string): PiNativeOperationRef {
  const sessionId = `source-update:${sha(actionId)}`;
  return { projectPath, sessionId, originalRequestId: `${sessionId}:original` };
}

export function assertNativeSourceUpdateCurrentInTx(
  tx: Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>,
  input: { operation: PiNativeOperationRef; actor: string; expectedPacketHash: string },
) {
  const original = readNativeSourceUpdateInTx(tx, input);
  if (original.packetHash !== input.expectedPacketHash) return fail('packet-conflict');
  const current = tx.getSync<{
    actor: string;
    project_path: string;
    cancelled: number;
    input_revision: number;
    cancel_generation: number;
    permissions_json: string;
    revisions_json: string;
  }>(
    "SELECT actor,project_path,cancelled,input_revision,cancel_generation,permissions_json,revisions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    original.conversationId,
  );
  const frozen = original.binding.authority;
  if (
    !current ||
    !isPlainObject(frozen) ||
    current.actor !== input.actor ||
    current.project_path !== input.operation.projectPath ||
    current.cancelled ||
    current.input_revision !== frozen.inputRevision ||
    current.cancel_generation !== frozen.cancelGeneration ||
    nativeSourceHash(JSON.parse(current.permissions_json)) !== nativeSourceHash(['readonly']) ||
    nativeSourceHash(JSON.parse(current.revisions_json)) !== nativeSourceHash(frozen.revisions)
  )
    return fail('authority-stale');
  return original;
}

/** Admission over the existing native facts, in the actual author-write commit.
 * A different client action cannot spend again while an intersecting original
 * is prepared, claimed, or has unknown effects/usage. No second lock ledger. */
export function assertNativeSourceUpdateNoOverlapInTx(
  tx: Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>,
  artifact: NativeSourceUpdateArtifact,
  actor: string,
): void {
  const packet = artifact.packet;
  const chapters = packet.selections.map((item) => item.chapterId),
    stages = packet.stages;
  const rows = tx.allSync<{ record: string; business_id: string; request_id: string }>(
    `SELECT e.record,m.business_id,b.request_id FROM entries e
    JOIN closure_pi_session_map m ON m.conversation_id=CAST(e.conversation_id AS TEXT) AND m.map_kind='oneshot'
    JOIN closure_pi_bindings b ON b.conversation_id=m.conversation_id AND json_extract(b.binding_json,'$.authority.revisions."closure.source-update-action"') IS NOT NULL
    WHERE m.project_path=? AND json_extract(e.record,'$.kind')=? AND json_extract(e.record,'$.data.packet.actionId')!=?
      AND EXISTS(SELECT 1 FROM json_each(e.record,'$.data.packet.selections') c WHERE json_extract(c.value,'$.chapterId') IN (${chapters.map(() => '?').join(',')}))
      AND EXISTS(SELECT 1 FROM json_each(e.record,'$.data.packet.stages') s WHERE s.value IN (${stages.map(() => '?').join(',')})) LIMIT 32769`,
    packet.projectPath,
    SOURCE_UPDATE_ACTION_KIND,
    packet.actionId,
    ...chapters,
    ...stages,
  );
  if (rows.length > 32768) return fail('overlap-window-exhausted');
  for (const row of rows) {
    const operation = {
      projectPath: packet.projectPath,
      sessionId: row.business_id,
      originalRequestId: row.request_id,
    };
    const previous = readNativeSourceUpdateInTx(tx, { operation, actor });
    const authority = tx.getSync<{ cancelled: number }>(
      "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      previous.conversationId,
    );
    const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
    const resultData = history.terminal?.data;
    let unknown =
      resultData?.state === 'recovery' ||
      (history.latest !== undefined && history.terminal === undefined);
    const members = tx.allSync<{ conversation_id: string; binding_json: string }>(
      'SELECT conversation_id,binding_json FROM closure_pi_bindings LIMIT 32769',
    );
    if (members.length > 32768) return fail('overlap-membership-window-exhausted');
    const ids = new Set([previous.conversationId]);
    for (const member of members) {
      const binding: unknown = JSON.parse(member.binding_json);
      const refs =
        isPlainObject(binding) &&
        isPlainObject(binding.authority) &&
        isPlainObject(binding.authority.revisions)
          ? binding.authority.revisions
          : undefined;
      const snapshot: unknown =
        typeof refs?.['closure.operation'] === 'string'
          ? JSON.parse(refs['closure.operation'])
          : undefined;
      if (
        isPlainObject(snapshot) &&
        isPlainObject(snapshot.parentOperation) &&
        nativeSourceHash(snapshot.parentOperation.operation) === nativeSourceHash(operation)
      )
        ids.add(member.conversation_id);
    }
    for (const id of ids) {
      const attempts = tx.allSync<{ status: string; outcome_json: string | null }>(
        "SELECT status,outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND status!='denied' LIMIT 32769",
        id,
      );
      if (attempts.length > 32768) return fail('overlap-attempt-window-exhausted');
      if (
        attempts.some((item) => {
          const outcome: unknown = JSON.parse(item.outcome_json ?? 'null');
          return (
            item.status !== 'settled' ||
            !isPlainObject(outcome) ||
            !isPlainObject(outcome.runBudget) ||
            typeof outcome.runBudget.settledTokens !== 'number' ||
            outcome.runBudget.violation !== undefined
          );
        })
      )
        unknown = true;
    }
    const effects = tx.allSync<{ status: string; authority_json: string }>(
      "SELECT status,authority_json FROM closure_pi_occurrences WHERE origin='native-operation-tool' AND status NOT IN ('confirmed','failed-no-effect') LIMIT 32769",
    );
    if (effects.length > 32768) return fail('overlap-effect-window-exhausted');
    if (
      effects.some((item) => {
        const authority = JSON.parse(item.authority_json);
        const text = authority?.revisions?.['closure.native-tool-producer'];
        const producer = typeof text === 'string' ? JSON.parse(text) : undefined;
        return (
          isPlainObject(producer) &&
          nativeSourceHash(producer.operation) === nativeSourceHash(operation)
        );
      })
    )
      unknown = true;
    if (!authority || unknown || (!authority.cancelled && resultData === undefined))
      return fail(`overlapping-operation:${operation.sessionId}:${operation.originalRequestId}`);
  }
}
