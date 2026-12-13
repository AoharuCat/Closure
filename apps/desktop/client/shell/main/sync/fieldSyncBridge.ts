import { prepareAuthorDomainField } from './authorDomainField';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import YAML from 'yaml';
import {
  assertScenePlanStateUnchanged,
  sceneGraphSchema,
  scenePlanSourceBasisSchema,
  type SceneGraph,
  type SourceRef,
} from '@closure/shared-contracts';
import type { CreativeFieldKey, WorkflowSyncEvent } from '@closure/shared-contracts';
import {
  createSyncEvent,
  markStaleFields,
  projectDocumentSchema,
  rippleDocumentWitness,
  changedRippleCardIds,
  assetCardsSchema,
} from '@closure/shared-contracts';
import {
  FIELD_TO_KEY,
  loadProjectWithQuarantine,
  saveProject,
  prepareProjectSave,
  bootstrapProjectFromMeta,
} from './localProjectRepository';
import type { ProjectQuarantineInfo } from './localProjectRepository';
import { assembleShardedProjectSync, isShardedProjectRecord } from './projectCanonShards';
import { quarantineProjectDir } from './corruptRecovery';

function loadProjectForFieldEdit(projectPath: string) {
  const filePath = path.join(projectPath, 'project.yaml');
  const existedBeforeLoad = existsSync(filePath);
  const loaded = loadProjectWithQuarantine(projectPath);
  if (loaded.document) return { project: loaded.document, quarantined: loaded.quarantined };
  if (loaded.quarantined || existedBeforeLoad) {
    throw new Error(
      `project-edit/recovery-required: ${loaded.quarantined?.backupPath ?? filePath}`,
      {
        cause: loaded.quarantined?.reason ?? 'Existing project could not be loaded',
      },
    );
  }
  const recoveryDir = quarantineProjectDir(projectPath);
  let recovery: string | undefined;
  try {
    recovery = readdirSync(recoveryDir).find((name) => name.startsWith('project.yaml.corrupt-'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (recovery)
    throw new Error(`project-edit/recovery-required: ${path.join(recoveryDir, recovery)}`);
  return { project: bootstrapProjectFromMeta(projectPath), quarantined: null };
}

export class FieldVersionConflictError extends Error {
  readonly code = 'field-version-conflict' as const;
  readonly field: CreativeFieldKey;
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(field: CreativeFieldKey, expectedVersion: number, actualVersion: number) {
    super(
      `field-version-conflict: ${field} expected v${expectedVersion}, actual v${actualVersion}`,
    );
    this.name = 'FieldVersionConflictError';
    this.field = field;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export function onFieldEdited(
  projectPath: string,
  field: CreativeFieldKey,
  newData: unknown,
  options?: {
    source?: 'user' | 'agent';
    reason?: string;
    replaceAssetCardIds?: readonly string[];
    expectedVersion?: number;
  },
): {
  syncEvent: WorkflowSyncEvent;
  staleFields: CreativeFieldKey[];
  quarantined: ProjectQuarantineInfo | null;
} {
  const { project, quarantined } = loadProjectForFieldEdit(projectPath);

  if (options?.expectedVersion !== undefined) {
    const actualVersion = project.field_metadata?.[field]?.version ?? 0;
    if (actualVersion !== options.expectedVersion) {
      throw new FieldVersionConflictError(field, options.expectedVersion, actualVersion);
    }
  }

  if (field === 'scene_graph') assertScenePlanStateUnchanged(project.scene_graph, newData);
  return prepareFieldEdit(projectPath, project, quarantined, field, newData, options).commit();
}

export function onScenePlanEdited(
  projectPath: string,
  graph: SceneGraph,
  expectedSource: SourceRef,
  options: { source: 'user' | 'agent'; reason: string },
) {
  return prepareScenePlanEdit(projectPath, graph, expectedSource, options).commit();
}

const sceneGraphCasVersions = new Map<string, number>();

function sceneGraphCasKey(projectPath: string): string {
  return path.resolve(projectPath);
}

function getSceneGraphCasVersion(projectPath: string): number {
  return sceneGraphCasVersions.get(sceneGraphCasKey(projectPath)) ?? 0;
}

function bumpSceneGraphCasVersion(projectPath: string): number {
  const key = sceneGraphCasKey(projectPath);
  const next = (sceneGraphCasVersions.get(key) ?? 0) + 1;
  sceneGraphCasVersions.set(key, next);
  return next;
}

export function prepareScenePlanEdit(
  projectPath: string,
  graph: SceneGraph,
  expectedSource: SourceRef,
  options: { source: 'user' | 'agent'; reason: string },
) {
  const project = readPlanBasis(projectPath, expectedSource);
  return qualifyPreparedSceneGraph(
    projectPath,
    expectedSource,
    project,
    options,
    prepareFieldEdit(
      projectPath,
      project,
      null,
      'scene_graph',
      sceneGraphSchema.parse(graph),
      options,
      { allowCrossTurn: true },
    ),
  );
}

function readPlanBasis(projectPath: string, expectedSource: SourceRef) {
  const expected = scenePlanSourceBasisSchema.parse(expectedSource);
  const bytes = readFileSync(path.join(projectPath, 'project.yaml'));
  const rootSha256 = createHash('sha256').update(bytes).digest('hex');
  const parsedRaw = YAML.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  let docInput: unknown = parsedRaw;
  let compositeSha256: string | null = null;
  if (isShardedProjectRecord(parsedRaw)) {
    const assembled = assembleShardedProjectSync(projectPath, parsedRaw, rootSha256);
    if (!assembled.ok) throw new Error('scene-plan-source-conflict');
    docInput = assembled.assembled;
    compositeSha256 = assembled.compositeSha256;
  }
  const project = projectDocumentSchema.parse(docInput);
  const hashMatches =
    expected.contentHash === rootSha256 ||
    (compositeSha256 !== null && expected.contentHash === compositeSha256);
  if (
    expected.work.namespace !== 'project' ||
    expected.work.workId !== project.meta.id ||
    expected.revision !== String(project.meta.version) ||
    !hashMatches
  ) {
    throw new Error('scene-plan-source-conflict');
  }
  return project;
}

function isPlanBasisCurrent(projectPath: string, expectedSource: SourceRef): boolean {
  try {
    readPlanBasis(projectPath, expectedSource);
    return true;
  } catch {
    return false;
  }
}

export function prepareSceneGraphStructureEdit(
  projectPath: string,
  graph: SceneGraph,
  expectedSource: SourceRef,
  options: { source: 'user' | 'agent'; reason: string },
) {
  const project = readPlanBasis(projectPath, expectedSource);
  const nextGraph = sceneGraphSchema.parse(graph);
  assertScenePlanStateUnchanged(project.scene_graph, nextGraph);
  return qualifyPreparedSceneGraph(
    projectPath,
    expectedSource,
    project,
    options,
    prepareFieldEdit(projectPath, project, null, 'scene_graph', nextGraph, options, {
      allowCrossTurn: true,
    }),
  );
}

export interface PreparedSceneGraphCommitResult {
  readonly syncEvent: WorkflowSyncEvent;
  readonly staleFields: CreativeFieldKey[];
  readonly quarantined: ProjectQuarantineInfo | null;
  readonly applied: boolean;
  readonly stale: boolean;
  readonly resyncRequired: boolean;
  readonly casVersion: number;
}

function qualifyPreparedSceneGraph(
  projectPath: string,
  expectedSource: SourceRef,
  baseProject: import('zod').z.infer<typeof projectDocumentSchema>,
  options: { source: 'user' | 'agent'; reason: string },
  prepared: ReturnType<typeof prepareFieldEdit>,
) {
  const preparedCasVersion = bumpSceneGraphCasVersion(projectPath);
  const baseFieldVersion = baseProject.field_metadata?.scene_graph?.version ?? 0;
  let committed = false;

  const makeStaleNoop = (staleReason: string): PreparedSceneGraphCommitResult => {
    const currentCasVersion = getSceneGraphCasVersion(projectPath);
    console.warn(
      '[fieldSyncBridge] stale scene-graph write skipped via monotonic version CAS (no-op/resync)',
      {
        projectPath: sceneGraphCasKey(projectPath),
        staleReason,
        preparedCasVersion,
        currentCasVersion,
      },
    );
    return {
      syncEvent: createSyncEvent({
        source: options.source,
        field: 'scene_graph',
        fromVersion: baseFieldVersion,
        toVersion: baseFieldVersion,
        reason: `stale-cas-noop:${staleReason}:${options.reason}`,
      }),
      staleFields: [],
      quarantined: null,
      applied: false,
      stale: true,
      resyncRequired: true,
      casVersion: currentCasVersion,
    };
  };

  return Object.freeze({
    byteLength: prepared.byteLength,
    casVersion: preparedCasVersion,
    commit(): PreparedSceneGraphCommitResult {
      if (committed) return makeStaleNoop('already-committed');
      if (getSceneGraphCasVersion(projectPath) !== preparedCasVersion) {
        committed = true;
        return makeStaleNoop('superseded-cas-version');
      }
      if (!isPlanBasisCurrent(projectPath, expectedSource)) {
        committed = true;
        return makeStaleNoop('source-basis-changed');
      }
      committed = true;
      const nextCasVersion = bumpSceneGraphCasVersion(projectPath);
      const result = prepared.commit();
      return {
        ...result,
        applied: true,
        stale: false,
        resyncRequired: false,
        casVersion: nextCasVersion,
      };
    },
  });
}

function prepareFieldEdit(
  projectPath: string,
  project: import('zod').z.infer<typeof projectDocumentSchema>,
  quarantined: ProjectQuarantineInfo | null,
  field: CreativeFieldKey,
  newData: unknown,
  options?: { source?: 'user' | 'agent'; reason?: string; replaceAssetCardIds?: readonly string[] },
  saveOptions?: { allowCrossTurn?: boolean },
) {
  newData = prepareAuthorDomainField(
    project,
    field,
    newData,
    options?.replaceAssetCardIds ? { replaceAssetCardIds: options.replaceAssetCardIds } : undefined,
  );
  const source = options?.source ?? 'user';
  const reason = options?.reason ?? `用户编辑了 ${field}`;

  const next = structuredClone(project) as Record<string, any>;

  if (!next.field_metadata) next.field_metadata = {};
  const currentMeta = next.field_metadata[field] ?? {
    version: 0,
    source: 'user',
    locked: false,
    dependsOn: [],
    stale: false,
  };

  if (currentMeta.locked) {
    throw new Error(`Field ${field} is locked and cannot be edited`);
  }

  const fromVersion = currentMeta.version;
  const toVersion = fromVersion + 1;

  const priorStale = Object.values(project.field_metadata ?? {}).filter(
    (meta) => meta?.stale || meta?.diagnosticBasis,
  );
  const priorWitness = rippleDocumentWitness(project);
  const priorBases = priorStale.map((meta) => meta?.diagnosticBasis);
  const trackedPrior = priorBases.every(
    (basis) =>
      basis &&
      basis.documentWitness === priorWitness &&
      !basis.coarse &&
      basis.sourceField === field &&
      basis.sourceVersion === project.field_metadata?.[field]?.version,
  );
  const parsedCards = field === 'asset_cards' ? assetCardsSchema.safeParse(newData) : undefined;
  let changed:
    | { changedCardIds: string[]; changedSceneIds?: string[]; changedLineIds?: string[] }
    | undefined;
  if (parsedCards?.success) {
    const ids = changedRippleCardIds(project.asset_cards ?? [], parsedCards.data);
    if (ids) changed = { changedCardIds: ids };
  } else if (field === 'relationship_graph') {
    const parsed = projectDocumentSchema.shape.relationship_graph.safeParse(newData);
    if (parsed.success && parsed.data) {
      const before = project.relationship_graph ?? { nodes: [], edges: [] };
      const after = parsed.data;
      const nodes = changedRippleCardIds(before.nodes, after.nodes);
      const edges = changedRippleCardIds(before.edges, after.edges);
      if (nodes && edges) {
        const ids = new Set<string>();
        let complete = true;
        for (const graph of [before, after]) {
          const byId = new Map(graph.nodes.map((node) => [node.id, node]));
          for (const id of nodes) {
            const node = byId.get(id);
            if (node) ids.add(node.assetCardId);
          }
          for (const edge of graph.edges)
            if (edges.includes(edge.id)) {
              for (const id of [edge.from, edge.to]) {
                const node = byId.get(id);
                if (node) ids.add(node.assetCardId);
                else complete = false;
              }
            }
        }
        if (complete) changed = { changedCardIds: [...ids].sort() };
      }
    }
  } else if (field === 'scene_graph') {
    const parsed = sceneGraphSchema.safeParse(newData);
    if (parsed.success) {
      const before = project.scene_graph ?? sceneGraphSchema.parse({});
      const after = parsed.data;
      const nodes = changedRippleCardIds(before.nodes, after.nodes);
      const edges = changedRippleCardIds(before.edges, after.edges);
      const lines = changedRippleCardIds(before.lines, after.lines);
      const other = (graph: SceneGraph) => ({
        ...graph,
        nodes: [],
        edges: [],
        lines: [],
        version: 0,
        updatedBy: 'agent',
      });
      if (
        nodes &&
        edges &&
        lines &&
        rippleDocumentWitness(other(before)) === rippleDocumentWitness(other(after))
      ) {
        const ids = new Set(nodes);
        const lineIds = new Set(lines);
        const oldNodes = new Map(before.nodes.map((node) => [node.id, node]));
        const newNodes = new Map(after.nodes.map((node) => [node.id, node]));
        for (const id of nodes) {
          const oldTags = oldNodes.get(id)?.lineTags ?? [],
            newTags = newNodes.get(id)?.lineTags ?? [];
          if (
            rippleDocumentWitness([...oldTags].sort()) !==
            rippleDocumentWitness([...newTags].sort())
          )
            for (const tag of [...oldTags, ...newTags]) lineIds.add(tag);
        }
        for (const graph of [before, after]) {
          for (const edge of graph.edges)
            if (edges.includes(edge.id)) {
              ids.add(edge.from);
              ids.add(edge.to);
            }
          for (const node of graph.nodes)
            if (node.lineTags.some((id) => lineIds.has(id))) ids.add(node.id);
        }
        changed = {
          changedCardIds: [],
          changedSceneIds: [...ids].sort(),
          changedLineIds: [...lineIds].sort(),
        };
      }
    }
  }
  const union = (key: 'changedCardIds' | 'changedSceneIds' | 'changedLineIds') =>
    [
      ...new Set([...priorBases.flatMap((basis) => basis?.[key] ?? []), ...(changed?.[key] ?? [])]),
    ].sort();
  const accumulated =
    changed && trackedPrior
      ? {
          changedCardIds: union('changedCardIds'),
          ...(field === 'scene_graph'
            ? { changedSceneIds: union('changedSceneIds'), changedLineIds: union('changedLineIds') }
            : {}),
        }
      : undefined;

  const docKey = FIELD_TO_KEY[field];
  if (docKey) {
    next[docKey] = newData;
  }

  next.field_metadata[field] = {
    ...currentMeta,
    version: toVersion,
    source,
    stale: false,
  };

  delete next.field_metadata[field].diagnosticBasis;

  const syncEvent = createSyncEvent({
    source,
    field,
    fromVersion,
    toVersion,
    reason,
  });

  const currentStale: CreativeFieldKey[] = [];
  const staleFields = markStaleFields(currentStale, field);

  for (const staleField of staleFields) {
    if (!next.field_metadata[staleField]) {
      next.field_metadata[staleField] = {
        version: 0,
        source: 'agent',
        locked: false,
        dependsOn: [],
        stale: true,
      };
    } else {
      next.field_metadata[staleField].stale = true;
    }
  }

  if (!next.meta || typeof next.meta !== 'object') {
    const now = new Date().toISOString();
    next.meta = {
      id: crypto.randomUUID(),
      name: typeof next.name === 'string' ? next.name : 'Untitled',
      type: next.type === 'script' ? 'script' : 'novel',
      version: 0,
      created_at: now,
      updated_at: now,
    };
  }
  if (typeof next.meta.version !== 'number') next.meta.version = 0;
  next.meta.version += 1;
  next.meta.updated_at = new Date().toISOString();

  const validated = projectDocumentSchema.parse(next);
  for (const meta of Object.values(validated.field_metadata ?? {}))
    if (meta) delete meta.diagnosticBasis;
  const changedCount =
    accumulated &&
    accumulated.changedCardIds.length +
      (accumulated.changedSceneIds?.length ?? 0) +
      (accumulated.changedLineIds?.length ?? 0);
  if (
    accumulated &&
    changedCount &&
    changedCount <= 128 &&
    (field === 'asset_cards' || field === 'relationship_graph' || field === 'scene_graph')
  ) {
    const basis = {
      sourceField: field,
      sourceVersion: toVersion,
      ...accumulated,
      documentWitness: rippleDocumentWitness(validated),
    };
    for (const diagnosticField of field === 'scene_graph' ? [field] : staleFields) {
      const meta = validated.field_metadata?.[diagnosticField];
      if (meta) meta.diagnosticBasis = basis;
    }
  } else if (field === 'scene_graph') {
    validated.field_metadata!.scene_graph!.diagnosticBasis = {
      sourceField: field,
      sourceVersion: toVersion,
      changedCardIds: [],
      coarse: true,
      documentWitness: rippleDocumentWitness(validated),
    };
  }
  const prepared = prepareProjectSave(projectPath, validated, saveOptions);
  return Object.freeze({
    byteLength: prepared.byteLength,
    commit() {
      prepared.commit();
      return { syncEvent, staleFields, quarantined };
    },
  });
}

export function toggleFieldLock(
  projectPath: string,
  field: CreativeFieldKey,
): ProjectQuarantineInfo | null {
  const { project, quarantined } = loadProjectForFieldEdit(projectPath);
  const next = structuredClone(project) as Record<string, any>;
  if (!next.field_metadata) next.field_metadata = {};
  const currentMeta = next.field_metadata[field] ?? {
    version: 0,
    source: 'user',
    locked: false,
    dependsOn: [],
    stale: false,
  };
  next.field_metadata[field] = { ...currentMeta, locked: !currentMeta.locked };
  if (!next.meta || typeof next.meta !== 'object') {
    const now = new Date().toISOString();
    next.meta = {
      id: crypto.randomUUID(),
      name: typeof next.name === 'string' ? next.name : 'Untitled',
      type: next.type === 'script' ? 'script' : 'novel',
      version: 0,
      created_at: now,
      updated_at: now,
    };
  }
  if (typeof next.meta.version !== 'number') next.meta.version = 0;
  next.meta.version += 1;
  next.meta.updated_at = new Date().toISOString();
  const validated = projectDocumentSchema.parse(next);
  saveProject(projectPath, validated);
  return quarantined;
}
