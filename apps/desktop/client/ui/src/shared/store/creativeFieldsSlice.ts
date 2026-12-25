import {
  createLocationCardActions,
  locationHistoryChanged,
  type LocationCardSlice,
  type LocationCardHistory,
} from './locationCardActions';
import type { StateCreator } from 'zustand';
import type { z } from 'zod';
import type {
  CreativeFieldKey,
  fieldMetadataSchema,
  projectFieldPatchSchema,
  projectDocumentSchema,
} from '@closure/shared-contracts';
import type { AuthorSessionCandidate } from '@closure/shared-contracts';
import {
  fetchAuthorSessionPending,
  reviseAuthorDraftChoices,
  decideAuthorProposal,
  applyAuthorProposal,
  readAuthorAppliedDocument,
} from '../api/researchAuthorApplication';
import { randomUUID } from '../util/id';
import type { ProjectMetaRead } from './projectSlice';
import {
  creativeFieldKeys,
  sceneGraphSchema,
  validateSceneGraph,
  type FieldPatchEntry,
  type SceneGraph,
  type SceneGraphIssue,
} from '@closure/shared-contracts';
import type { ProjectMeta } from './types';
import { useToastStore } from './toastStore';
import { translate } from '../i18n/useI18n';
import { registerProjectReset } from './resetRegistry';
import { getSessionProject } from './agentEvents';
import {
  structureOnlyProjection,
  assertScenePlanStateUnchanged,
  sameSourceIdentity,
  sameSourceRevision,
  canonical,
  episodeOutlinesSchema,
  applySceneGraphActions,
  type SourceRef,
  type ScenePlanChangeInput,
  type EpisodeOutline,
  type PromiseRegistry,
} from '@closure/shared-contracts';
import {
  readScenePlanDocument,
  commitSceneGraphStructure,
  commitScenePlanChange,
  persistSceneGraphEpisodes,
} from '../api/scenePlans';
import { sameProjectPath } from './projectRunBusy';
import { creativeFieldsApi } from '../api/creativeFields';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../features/tour/sandboxGuard';
import { hasDesktopMethod } from '../api/callDesktop';

export type SceneGraphSnapshot = {
  source: SourceRef;
  graph?: SceneGraph;
  episodeOutlines?: EpisodeOutline[];
  promiseRegistry?: PromiseRegistry;
};
type SceneGraphDraft = { graph: SceneGraph; generation: number };
type SceneGraphChapterDraft = {
  episodeOutlines: EpisodeOutline[];
  beforeEpisodeOutlines?: EpisodeOutline[];
  phase: 'episodes-pending' | 'structure-pending';
};
const sameValue = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);
// Feedback only: the physical write remains pending until its real promise settles.
export const SCENE_GRAPH_WRITE_FEEDBACK_MS = 15_000;
const sameBasis = (a: SourceRef, b: SourceRef): boolean =>
  sameSourceIdentity(a, b) && sameSourceRevision(a, b);

/** Surface a field-sync failure instead of swallowing it (was `.catch(()=>{})`). */
function reportSyncFailure(locale: string, field: CreativeFieldKey, err: unknown): void {
  const reason = err instanceof Error ? err.message : String(err);
  useToastStore
    .getState()
    .showToast(translate(locale, 'creative.field.syncFailed', { field, reason }), 'error');
}

type FieldMetadata = z.infer<typeof fieldMetadataSchema>;
type ProjectFieldPatch = z.infer<typeof projectFieldPatchSchema>;
type ProjectDocument = z.infer<typeof projectDocumentSchema>;

/** CR-4.1-05: dedup chapter_candidate by (field, chapterId); other fields by field name. */
function patchDedupKey(entry: FieldPatchEntry): string {
  if ((entry.field as string) === 'chapter_candidate') {
    const chapterId = (entry.data as { chapterId?: unknown } | null)?.chapterId;
    return typeof chapterId === 'string' && chapterId
      ? `${entry.field}::${chapterId}`
      : entry.field;
  }
  return entry.field;
}

export type PendingPatchEntry = {
  patch: ProjectFieldPatch;
  selections: Record<string, boolean>;
  issues: SceneGraphIssue[];
  nativeCandidates?: readonly AuthorSessionCandidate[];
  nativePatchRefs?: readonly {
    choiceKey: string;
    proposalId: string;
    targetId: string;
    state: AuthorSessionCandidate['targets'][number]['state'];
    reason?: string;
  }[];
  nativeBusy?: boolean;
  nativeError?: string;
};

export type NativeAuthorReadState =
  | { status: 'loading' | 'ready' }
  | { status: 'error'; reason: string };

const nativeRefreshTokens = new Map<string, symbol>();

function nativeReviewEntry(
  sessionId: string,
  candidates: readonly AuthorSessionCandidate[],
  existing?: PendingPatchEntry,
): PendingPatchEntry | undefined {
  const patches: FieldPatchEntry[] = [];
  const refs: NonNullable<PendingPatchEntry['nativePatchRefs']>[number][] = [];
  const selections: Record<string, boolean> = {};
  for (const candidate of candidates) {
    for (const status of candidate.targets) {
      if (status.state === 'applied' || status.state === 'rejected') continue;
      const target = candidate.proposal.targets.find((item) => item.targetId === status.targetId)!;
      const generatedBy = `${candidate.proposal.generatedBy} · ${candidate.proposal.proposalId} v${candidate.proposal.version}`;
      const entries: FieldPatchEntry[] =
        target.targetKind === 'creative-field'
          ? target.ops.map((op) => ({
              field: target.targetId,
              ...op,
              fieldVersion: target.outputFieldVersion,
              generatedBy,
            }))
          : target.targetKind === 'overview'
            ? [
                {
                  field: 'overview',
                  action: 'merge',
                  data: target.subset,
                  fieldVersion: target.outputMetaVersion,
                  generatedBy,
                },
              ]
            : target.targetKind === 'story-decision'
              ? [
                  {
                    field: 'story_decisions',
                    action: 'set',
                    data: { actions: target.ops },
                    fieldVersion: 0,
                    generatedBy,
                  },
                ]
              : [];
      if (!entries.length) continue;
      const choiceKey = `${candidate.proposal.proposalId}:${status.targetId}`;
      selections[choiceKey] = status.selected;
      for (const entry of entries) {
        patches.push(entry);
        refs.push({ choiceKey, proposalId: candidate.proposal.proposalId, ...status });
      }
    }
  }
  // Chapter candidates retain their separate writer and checkbox state.
  for (const entry of existing?.patch.patches ?? []) {
    if (entry.field !== 'chapter_candidate') continue;
    patches.push(entry);
    selections[entry.field] = existing?.selections[entry.field] ?? true;
  }
  if (!patches.length) return undefined;
  const issues = patches.flatMap((patch) => {
    if (patch.field !== 'scene_graph' || patch.action !== 'set') return [];
    const parsed = sceneGraphSchema.safeParse(patch.data);
    return parsed.success ? validateSceneGraph(parsed.data) : [];
  });
  return {
    patch: {
      runId: `native-author:${sessionId}`,
      createdAt: existing?.patch.createdAt ?? new Date().toISOString(),
      patches,
    },
    selections,
    issues,
    ...(refs.length
      ? {
          nativeCandidates: candidates.filter((candidate) =>
            refs.some((ref) => ref.proposalId === candidate.proposal.proposalId),
          ),
          nativePatchRefs: refs,
        }
      : {}),
  };
}

export type OutlineFocusTarget = {
  section: 'phase' | 'turningPoints' | 'core';
  id?: string;
};

export type PendingStructureHighlight = string[];

export type CreativeFieldsSlice = LocationCardSlice & {
  sceneGraphCommitted: SceneGraphSnapshot | null;
  sceneGraphReadback: SceneGraphSnapshot | null;
  sceneGraphDraft: SceneGraphDraft | null;
  scenePlanDraft: ScenePlanChangeInput['change'] | null;
  sceneGraphUnqualifiedProposal: FieldPatchEntry | null;
  sceneGraphChapterDraft: SceneGraphChapterDraft | null;
  sceneGraphWritePending: boolean;
  sceneGraphSaveError: string | null;
  sceneGraphReadError: string | null;
  sceneGraphEpoch: number;
  renewSceneGraphScope: () => void;
  refreshSceneGraph: () => Promise<boolean>;
  stageSceneGraph: (graph: SceneGraph) => boolean;
  stageSceneGraphText: (nodeId: string, title: string, summary: string) => void;
  saveSceneGraph: (graph: SceneGraph) => Promise<boolean>;
  flushSceneGraph: () => Promise<boolean>;
  hasPendingSceneGraph: () => boolean;
  discardSceneGraphDraft: () => boolean;
  commitAuthorScenePlan: (change: ScenePlanChangeInput['change']) => Promise<boolean>;
  saveSceneGraphChapterInsertion: (
    episodes: EpisodeOutline[],
    graph: SceneGraph,
  ) => Promise<boolean>;
  creativeFields: Partial<Record<CreativeFieldKey, unknown>>;
  fieldMetadata: Partial<Record<CreativeFieldKey, FieldMetadata>>;
  activeCreativeTab: CreativeFieldKey;
  pendingPatchBySession: Record<string, PendingPatchEntry | undefined>;
  nativeAuthorReadBySession: Record<string, NativeAuthorReadState | undefined>;
  fieldUndoStack: FieldStackEntry[];
  fieldRedoStack: FieldStackEntry[];
  outlineFocusTarget: OutlineFocusTarget | null;
  pendingStructureHighlight: PendingStructureHighlight;

  setActiveCreativeTab: (tab: CreativeFieldKey) => void;
  loadCreativeFields: (doc: ProjectDocument) => void;
  updateField: (field: CreativeFieldKey, data: unknown) => void;
  /**
   * 撤销一步字段写入。`scope` 缺省 = 全局栈顶（旧行为）；给出字段集时（W11c 大纲页只撤
   * `outline` + `episode_outlines`）只取栈里**最近一条属于该集合**的记录，其他字段的记录
   * 原位保留——各条记录只存自己字段的改前值，跨字段抽取不会互相污染。
   */
  undoField: (scope?: readonly CreativeFieldKey[]) => void;
  /** 重做一步；`scope` 语义同 undoField。 */
  redoField: (scope?: readonly CreativeFieldKey[]) => void;
  canUndoField: (scope?: readonly CreativeFieldKey[]) => boolean;
  canRedoField: (scope?: readonly CreativeFieldKey[]) => boolean;
  toggleFieldLock: (field: CreativeFieldKey) => void;
  /** sessionId = 挂起 patch 的属主会话（事件路由层 / resume 路由传入）。null = 清该会话。 */
  setPendingPatch: (sessionId: string, patch: ProjectFieldPatch | null) => void;
  /** 清某会话的挂起 patch 键（deleteAgentSession 用）。 */
  clearPendingPatchFor: (sessionId: string) => void;
  restoreNativeAuthorProposals: (sessionId: string) => Promise<boolean>;
  applyNativeSelectedPatches: (
    sessionId: string,
    excludeFields?: readonly string[],
  ) => Promise<ProjectFieldPatch | null>;
  rejectNativePatches: (
    sessionId: string,
    excludeFields?: readonly string[],
    choiceKey?: string,
  ) => Promise<boolean>;
  /** W4（D-g 切分）：尾参 sessionId?——写作页产物区按链会话挂载 chapter_candidate 审阅时传目标会话（缺省 = 视图会话）。 */
  togglePatchSelection: (field: string, sessionId?: string) => void;
  /**
   * W4（D-g 切分）：尾参 sessionId?（同上）+ excludeFields?——对话栏过滤挂载（chapter_candidate
   * 不渲染全尺寸卡）传排除集：隐藏的 chapter_candidate 不随「Apply Selected」静默落盘（把关面
   * 看不到内容不应用），且**继续挂起**（重 stage 进原键——写作页产物区审阅落盘，不清丢）。
   */
  applySelectedPatches: (sessionId?: string, excludeFields?: string[]) => ProjectFieldPatch | null;
  /** 写入 one-shot 跳转目标（null 等价清空）。 */
  setOutlineFocusTarget: (target: OutlineFocusTarget | null) => void;
  /** 消费后清空（幂等——OutlineEditor effect 清费，StrictMode 双跑无害）。 */
  clearOutlineFocusTarget: () => void;
  /**
   * 原子消费待消费结构高亮集：取走当前集并清空（CR-25）。空集调用为 no-op——
   * StrictMode 双跑/重复 effect 第二次拿到 []，天然幂等。
   */
  consumePendingStructureHighlight: () => string[];
};

const DEFAULT_METADATA: FieldMetadata = {
  version: 0,
  source: 'user',
  locked: false,
  dependsOn: [],
  stale: false,
};

export type FieldStackEntry = {
  field: CreativeFieldKey;
  data: unknown;
  expectedSource?: SourceRef;
  location?: LocationCardHistory;
};

/**
 * W11c：字段限定撤销 / 重做的取位——scope 缺省 = 栈顶（旧全局行为，下标 length-1，空栈 -1）；
 * 给出字段集 = 自顶向下第一条属于该集合的记录下标（无则 -1）。
 */
function lastIndexInScope(
  stack: readonly FieldStackEntry[],
  scope?: readonly CreativeFieldKey[],
): number {
  if (!scope) return stack.length - 1;
  for (let i = stack.length - 1; i >= 0; i--) {
    if (scope.includes(stack[i].field)) return i;
  }
  return -1;
}

function removeAt<T>(list: readonly T[], index: number): T[] {
  return [...list.slice(0, index), ...list.slice(index + 1)];
}

export const createCreativeFieldsSlice: StateCreator<
  CreativeFieldsSlice & {
    currentProject: ProjectMeta | null;
    saveProject: () => Promise<{ ok: boolean; error?: string }>;
    /** projectSlice 的 meta 更新入口——agent overview patch 经它落库以递增待存版本。 */
    updateProjectMeta: (patch: Partial<ProjectMeta>) => void;
    agentSessionId: string | null;
    beginProjectMetaRead: (projectPath: string) => ProjectMetaRead | null;
  },
  [],
  [],
  CreativeFieldsSlice
> = (set, get, store) => {
  let epoch = 0;
  let readEpoch = 0;
  let generation = 0;
  let scopePath: string | null = get()?.currentProject?.path ?? null;
  let flight: Promise<boolean> | null = null;
  const fieldSyncSeq = new Map<CreativeFieldKey, number>();
  const lockToggleSeq = new Map<CreativeFieldKey, number>();
  const scopeCurrent = (path: string, token: number) =>
    token === epoch && sameProjectPath(get().currentProject?.path, path);
  store.subscribe((state) => {
    const path = state.currentProject?.path ?? null;
    if (sameProjectPath(path, scopePath)) return;
    scopePath = path;
    epoch += 1;
    readEpoch += 1;
    flight = null;
    fieldSyncSeq.clear();
    lockToggleSeq.clear();
  });
  const readSnapshot = async (path: string, token: number): Promise<SceneGraphSnapshot | null> => {
    const request = ++readEpoch;
    try {
      const result = await readScenePlanDocument({ projectDir: path });
      if (!scopeCurrent(path, token) || request !== readEpoch) return null;
      if (!result.ok) throw new Error(result.message);
      return {
        source: result.source,
        ...(result.graph !== undefined ? { graph: result.graph } : {}),
        ...(result.episodeOutlines !== undefined
          ? { episodeOutlines: result.episodeOutlines }
          : {}),
        ...(result.promiseRegistry !== undefined
          ? { promiseRegistry: result.promiseRegistry }
          : {}),
      };
    } catch (error) {
      if (!scopeCurrent(path, token) || request !== readEpoch) return null;
      throw error;
    }
  };
  // Neither a pre-write read nor one started during a write can qualify after its
  // settlement. Failure readback and the chapter dependency read start afterwards.
  const observeWrite = async <T>(operation: () => Promise<T>): Promise<T> => {
    const writeScope = epoch;
    const path = get().currentProject?.path;
    let resultUnknown = false;
    readEpoch += 1;
    set({ sceneGraphReadback: null });
    const feedback = setTimeout(() => {
      resultUnknown = true;
      if (path && scopeCurrent(path, writeScope)) {
        set({ sceneGraphSaveError: 'scene-graph-write-result-unknown', sceneGraphReadback: null });
      }
    }, SCENE_GRAPH_WRITE_FEEDBACK_MS);
    try {
      const result = await operation();
      // A late response ends the physical flight, but does not discard the proposal
      // or retroactively claim timely acknowledgment. fail() obtains a fresh readback.
      if (resultUnknown) throw new Error('scene-graph-write-result-unknown');
      return result;
    } catch (error) {
      if (resultUnknown) throw new Error('scene-graph-write-result-unknown', { cause: error });
      throw error;
    } finally {
      clearTimeout(feedback);
      if (epoch === writeScope) {
        readEpoch += 1;
        if (resultUnknown && path && scopeCurrent(path, writeScope))
          set({ sceneGraphReadback: null });
      }
    }
  };
  const fail = async (path: string, token: number, message: string) => {
    if (!scopeCurrent(path, token)) return false;
    set({ sceneGraphSaveError: message });
    // A readback is a separate observation, never an acknowledgment or a retry.
    try {
      const request = readEpoch + 1;
      const snapshot = await readSnapshot(path, token);
      if (snapshot && request === readEpoch && scopeCurrent(path, token))
        set({ sceneGraphReadback: snapshot });
    } catch {
      /* Keep the original error and proposal when readback is unavailable. */
    }
    return false;
  };
  const commitDraft = async (history?: {
    direction: 'undo' | 'redo';
    at: number;
    entry: FieldStackEntry;
  }): Promise<boolean> => {
    const state = get();
    const path = state.currentProject?.path;
    const basis = state.sceneGraphCommitted;
    const draft = state.sceneGraphDraft;
    if (!path || !basis || !draft || state.sceneGraphSaveError) return false;
    const token = epoch;
    const sent = structuredClone(draft);
    const before = basis.graph;
    set({ sceneGraphWritePending: true });
    try {
      const result = await observeWrite(() =>
        commitSceneGraphStructure({
          projectDir: path,
          expectedSource: basis.source,
          next: structureOnlyProjection(sent.graph),
        }),
      );
      if (!scopeCurrent(path, token)) return false;
      if (!result.ok) return await fail(path, token, result.message);
      if (!sameValue(structureOnlyProjection(result.graph), structureOnlyProjection(sent.graph))) {
        return await fail(path, token, 'scene-graph-acknowledgment-mismatch');
      }
      const current = get();
      // Only an actual response advances the committed pair. Later edits stay draft.
      const newer =
        current.sceneGraphDraft && current.sceneGraphDraft.generation !== sent.generation;
      const pair: SceneGraphSnapshot = {
        graph: result.graph,
        source: result.source,
        ...(result.episodeOutlines !== undefined
          ? { episodeOutlines: result.episodeOutlines }
          : {}),
        ...(result.promiseRegistry !== undefined
          ? { promiseRegistry: result.promiseRegistry }
          : {}),
      };
      const undo = [...current.fieldUndoStack];
      const redo = [...current.fieldRedoStack];
      if (history) {
        const from = history.direction === 'undo' ? undo : redo;
        const to = history.direction === 'undo' ? redo : undo;
        if (from[history.at] !== history.entry)
          return await fail(path, token, 'scene-graph-history-changed');
        from.splice(history.at, 1);
        to.push({ field: 'scene_graph', data: before, expectedSource: result.source });
        // A second undo/redo is based on this acknowledged local history transition.
        const adjacent = lastIndexInScope(from, ['scene_graph']);
        if (adjacent >= 0) from[adjacent] = { ...from[adjacent], expectedSource: result.source };
      } else if (result.status === 'committed' && before !== undefined) {
        undo.push({ field: 'scene_graph', data: before, expectedSource: result.source });
        redo.length = 0;
      }
      set({
        sceneGraphCommitted: pair,
        sceneGraphReadback: null,
        sceneGraphDraft: newer ? current.sceneGraphDraft : null,
        creativeFields: {
          ...current.creativeFields,
          scene_graph: newer ? current.sceneGraphDraft!.graph : result.graph,
        },
        fieldUndoStack: undo.slice(-30),
        fieldRedoStack: redo,
        sceneGraphSaveError:
          newer || current.sceneGraphUnqualifiedProposal ? current.sceneGraphSaveError : null,
        sceneGraphChapterDraft: null,
      });
      return true;
    } catch (error) {
      return await fail(path, token, error instanceof Error ? error.message : String(error));
    } finally {
      if (scopeCurrent(path, token)) set({ sceneGraphWritePending: false });
    }
  };
  const startFlight = (operation: () => Promise<boolean>): Promise<boolean> => {
    if (flight) return flight;
    const promise = operation();
    flight = promise;
    void promise.finally(() => {
      if (flight === promise) flight = null;
    });
    return promise;
  };
  const reloadAuthorCanon = async (projectPath: string): Promise<void> => {
    const metaRead = get().beginProjectMetaRead?.(projectPath);
    const doc = await readAuthorAppliedDocument(projectPath);
    if (
      !sameProjectPath(get().currentProject?.path, projectPath) ||
      (metaRead && !metaRead.isCurrent())
    )
      return;
    get().loadCreativeFields(doc);
    metaRead?.hydrate(doc.meta);
    await get().refreshSceneGraph();
  };
  const syncFieldWithRollback = (
    targetPath: string,
    field: CreativeFieldKey,
    data: unknown,
    rollback: {
      hadData: boolean;
      prevData: unknown;
      hadMeta: boolean;
      prevMeta?: FieldMetadata;
      pushedUndo?: FieldStackEntry;
      poppedUndo?: { entry: FieldStackEntry; at: number; pushedRedo?: FieldStackEntry };
      poppedRedo?: { entry: FieldStackEntry; at: number; pushedUndo?: FieldStackEntry };
      prevRedo?: FieldStackEntry[];
    },
  ): void => {
    const fieldApi = creativeFieldsApi();
    if (!fieldApi?.syncField) return;
    const token = epoch;
    const seq = (fieldSyncSeq.get(field) ?? 0) + 1;
    fieldSyncSeq.set(field, seq);
    const locale = (get() as { resolvedLocale?: string }).resolvedLocale ?? 'en-US';
    void Promise.resolve<unknown>(fieldApi.syncField(targetPath, field, data))
      .then((res) => {
        if (res && typeof res === 'object' && (res as { ok?: unknown }).ok === false) {
          const r = res as { message?: string; error?: string; code?: string };
          throw new Error(r.message ?? r.error ?? r.code ?? 'field-sync-failed');
        }
      })
      .catch(async (err) => {
        reportSyncFailure(locale, field, err);
        if (!scopeCurrent(targetPath, token) || fieldSyncSeq.get(field) !== seq) return;
        const cur = get();
        const nextFields = { ...cur.creativeFields };
        if (rollback.hadData) nextFields[field] = rollback.prevData;
        else delete nextFields[field];
        const nextMeta = { ...cur.fieldMetadata };
        if (rollback.hadMeta && rollback.prevMeta) nextMeta[field] = rollback.prevMeta;
        else delete nextMeta[field];
        let nextUndo = cur.fieldUndoStack;
        let nextRedo = cur.fieldRedoStack;
        if (rollback.pushedUndo && nextUndo.includes(rollback.pushedUndo)) {
          nextUndo = nextUndo.filter((e) => e !== rollback.pushedUndo);
          if (rollback.prevRedo && nextRedo.length === 0) nextRedo = rollback.prevRedo;
        }
        if (rollback.poppedUndo) {
          if (rollback.poppedUndo.pushedRedo)
            nextRedo = nextRedo.filter((e) => e !== rollback.poppedUndo!.pushedRedo);
          if (!nextUndo.includes(rollback.poppedUndo.entry)) {
            const copy = [...nextUndo];
            copy.splice(
              Math.min(rollback.poppedUndo.at, copy.length),
              0,
              rollback.poppedUndo.entry,
            );
            nextUndo = copy;
          }
        }
        if (rollback.poppedRedo) {
          if (rollback.poppedRedo.pushedUndo)
            nextUndo = nextUndo.filter((e) => e !== rollback.poppedRedo!.pushedUndo);
          if (!nextRedo.includes(rollback.poppedRedo.entry)) {
            const copy = [...nextRedo];
            copy.splice(
              Math.min(rollback.poppedRedo.at, copy.length),
              0,
              rollback.poppedRedo.entry,
            );
            nextRedo = copy;
          }
        }
        set({
          creativeFields: nextFields,
          fieldMetadata: nextMeta,
          fieldUndoStack: nextUndo,
          fieldRedoStack: nextRedo,
        });
        if (
          typeof window !== 'undefined' &&
          hasDesktopMethod('project', 'loadProjectDocument')
        ) {
          try {
            const doc = await readAuthorAppliedDocument(targetPath);
            if (!scopeCurrent(targetPath, token) || fieldSyncSeq.get(field) !== seq) return;
            get().loadCreativeFields(doc);
          } catch {
            /* Keep immediate rollback when authoritative readback is unavailable. */
          }
        }
      });
  };
  registerProjectReset(() => {
    epoch += 1;
    readEpoch += 1;
    flight = null;
    fieldSyncSeq.clear();
    lockToggleSeq.clear();
    nativeRefreshTokens.clear();
    const nextPending: Record<string, PendingPatchEntry | undefined> = {};
    for (const sid of Object.keys(get().pendingPatchBySession)) {
      if (getSessionProject(sid) !== undefined) nextPending[sid] = get().pendingPatchBySession[sid];
    }
    set({
      creativeFields: {},
      fieldMetadata: {},
      pendingPatchBySession: nextPending,
      nativeAuthorReadBySession: {},
      fieldUndoStack: [],
      fieldRedoStack: [],
      outlineFocusTarget: null,
      pendingStructureHighlight: [],
      sceneGraphCommitted: null,
      sceneGraphReadback: null,
      sceneGraphDraft: null,
      scenePlanDraft: null,
      sceneGraphUnqualifiedProposal: null,
      sceneGraphChapterDraft: null,
      sceneGraphWritePending: false,
      sceneGraphSaveError: null,
      sceneGraphReadError: null,
      sceneGraphEpoch: epoch,
    });
  });

  return {
    ...createLocationCardActions(set, get, store.subscribe),
    sceneGraphCommitted: null,
    sceneGraphReadback: null,
    sceneGraphDraft: null,
    scenePlanDraft: null,
    sceneGraphUnqualifiedProposal: null,
    sceneGraphChapterDraft: null,
    sceneGraphWritePending: false,
    sceneGraphSaveError: null,
    sceneGraphReadError: null,
    sceneGraphEpoch: epoch,
    renewSceneGraphScope: () => {
      if (get().hasPendingSceneGraph()) return;
      epoch += 1;
      readEpoch += 1;
      flight = null;
      set({
        sceneGraphEpoch: epoch,
        sceneGraphCommitted: null,
        sceneGraphReadback: null,
        sceneGraphReadError: null,
        sceneGraphWritePending: false,
        fieldUndoStack: get().fieldUndoStack.filter((x) => x.field !== 'scene_graph'),
        fieldRedoStack: get().fieldRedoStack.filter((x) => x.field !== 'scene_graph'),
      });
    },
    refreshSceneGraph: async () => {
      const path = get().currentProject?.path;
      if (!path) return false;
      const token = epoch;
      const startedGeneration = generation;
      const request = readEpoch + 1;
      try {
        const pair = await readSnapshot(path, token);
        // Qualification is checked at adoption too: a write may settle between
        // the inner read continuation and this caller's continuation.
        if (!pair || request !== readEpoch || !scopeCurrent(path, token)) return false;
        if (get().hasPendingSceneGraph() || generation !== startedGeneration) {
          set({ sceneGraphReadback: pair, sceneGraphReadError: null });
        } else {
          const fields = { ...get().creativeFields };
          if (pair.graph === undefined) delete fields.scene_graph;
          else fields.scene_graph = pair.graph;
          set({
            sceneGraphCommitted: pair,
            sceneGraphReadback: null,
            sceneGraphSaveError: null,
            sceneGraphReadError: null,
            creativeFields: fields,
          });
        }
        return true;
      } catch (error) {
        if (
          scopeCurrent(path, token) &&
          request === readEpoch &&
          generation === startedGeneration
        ) {
          const message = error instanceof Error ? error.message : String(error);
          set({
            sceneGraphReadError: message,
            ...(get().hasPendingSceneGraph()
              ? { sceneGraphSaveError: get().sceneGraphSaveError ?? message }
              : {}),
          });
        }
        return false;
      }
    },
    stageSceneGraph: (graph) => {
      if (isSandboxShowcaseMeta(get().currentProject)) {
        notifySandboxReadonly((get() as { resolvedLocale?: string }).resolvedLocale);
        return false;
      }
      const parsed = sceneGraphSchema.safeParse(graph);
      if (!parsed.success || !get().currentProject?.path) return false;
      const state = get();
      const base = state.sceneGraphDraft?.graph ?? state.sceneGraphCommitted?.graph;
      // Proposals cannot carry plan mutations through an unrelated graph action.
      try {
        assertScenePlanStateUnchanged(state.sceneGraphCommitted?.graph, parsed.data);
      } catch (error) {
        generation += 1;
        set({
          sceneGraphDraft: { graph: parsed.data, generation },
          sceneGraphSaveError: String(error),
        });
        const path = state.currentProject?.path;
        if (path) void fail(path, epoch, String(error));
        return false;
      }
      if (sameValue(base, parsed.data)) return true;
      generation += 1;
      const removesScenes = base?.nodes.some(
        (node) => !parsed.data.nodes.some((next) => next.id === node.id),
      );
      set({
        sceneGraphDraft: { graph: parsed.data, generation },
        // Keep selected objects mounted until a deletion is actually acknowledged.
        ...(!removesScenes
          ? { creativeFields: { ...state.creativeFields, scene_graph: parsed.data } }
          : {}),
      });
      return true;
    },
    stageSceneGraphText: (nodeId, title, summary) => {
      const state = get();
      if (isSandboxShowcaseMeta(state.currentProject)) {
        notifySandboxReadonly((state as { resolvedLocale?: string }).resolvedLocale);
        return;
      }
      let graph = state.sceneGraphDraft?.graph ?? state.sceneGraphCommitted?.graph;
      if (!graph) return;
      if (!graph.nodes.some((node) => node.id === nodeId)) {
        const shown = sceneGraphSchema.safeParse(state.creativeFields.scene_graph);
        const node = shown.success
          ? shown.data.nodes.find((item) => item.id === nodeId)
          : undefined;
        if (!node) return;
        // Typing into a still-visible scene while its deletion awaits acknowledgment is a
        // newer local proposal. Retain it; do not replay or compensate for the deletion.
        const nodes = [...graph.nodes, node];
        const endpoints = new Set(nodes.map((item) => item.id));
        const draftEdges = new Set(graph.edges.map((edge) => edge.id));
        // Restore only this scene's displayed incident edges with surviving endpoints.
        // Existing draft edges win by ID; unrelated intentional deletions stay deleted.
        const restoredEdges = shown.success
          ? shown.data.edges.filter(
              (edge) =>
                (edge.from === nodeId || edge.to === nodeId) &&
                endpoints.has(edge.from) &&
                endpoints.has(edge.to) &&
                !draftEdges.has(edge.id),
            )
          : [];
        graph = { ...graph, nodes, edges: [...graph.edges, ...restoredEdges] };
      }
      state.stageSceneGraph(
        applySceneGraphActions(graph, [
          {
            op: 'update_scene',
            scene: {
              id: nodeId,
              title: title.trim() ? title : undefined,
              summary: summary.trim() ? summary : undefined,
            },
          },
        ]),
      );
    },
    saveSceneGraph: async (graph) => {
      if (!get().stageSceneGraph(graph)) return false;
      // A gesture during a flight is retained; its caller cannot borrow that flight's acknowledgment.
      if (flight) return false;
      return get().flushSceneGraph();
    },
    flushSceneGraph: async () => {
      if (flight) await flight;
      if (
        get().sceneGraphSaveError ||
        get().scenePlanDraft ||
        get().sceneGraphUnqualifiedProposal ||
        get().sceneGraphChapterDraft
      )
        return false;
      if (!get().sceneGraphDraft) return !get().sceneGraphWritePending;
      if (!get().sceneGraphCommitted) {
        set({ sceneGraphSaveError: 'scene-graph-qualified-read-required' });
        return false;
      }
      return startFlight(() => commitDraft());
    },
    hasPendingSceneGraph: () =>
      !!get().sceneGraphDraft ||
      !!get().scenePlanDraft ||
      !!get().sceneGraphUnqualifiedProposal ||
      !!get().sceneGraphChapterDraft ||
      get().sceneGraphWritePending,
    discardSceneGraphDraft: () => {
      const state = get();
      if (state.sceneGraphWritePending || !state.sceneGraphReadback) return false;
      const pair = state.sceneGraphReadback;
      // Explicit canonical adoption ends the old editor/request scope as well as the
      // project draft. Mounted editors must not re-stage their discarded local text.
      epoch += 1;
      readEpoch += 1;
      generation += 1;
      const fields = { ...state.creativeFields };
      if (pair.graph === undefined) delete fields.scene_graph;
      else fields.scene_graph = pair.graph;
      if (
        state.sceneGraphChapterDraft &&
        (sameValue(fields.episode_outlines, state.sceneGraphChapterDraft.episodeOutlines) ||
          sameValue(fields.episode_outlines, state.sceneGraphChapterDraft.beforeEpisodeOutlines))
      ) {
        if (pair.episodeOutlines === undefined) delete fields.episode_outlines;
        else fields.episode_outlines = pair.episodeOutlines;
      }
      set({
        sceneGraphEpoch: epoch,
        sceneGraphCommitted: pair,
        sceneGraphReadback: null,
        sceneGraphDraft: null,
        scenePlanDraft: null,
        sceneGraphUnqualifiedProposal: null,
        sceneGraphChapterDraft: null,
        sceneGraphSaveError: null,
        sceneGraphReadError: null,
        creativeFields: fields,
        fieldUndoStack: state.fieldUndoStack.filter((x) => x.field !== 'scene_graph'),
        fieldRedoStack: state.fieldRedoStack.filter((x) => x.field !== 'scene_graph'),
      });
      return true;
    },
    commitAuthorScenePlan: async (change) => {
      const state = get();
      if (isSandboxShowcaseMeta(state.currentProject)) {
        notifySandboxReadonly((state as { resolvedLocale?: string }).resolvedLocale);
        return false;
      }
      const path = state.currentProject?.path;
      if (
        !path ||
        flight ||
        state.hasPendingSceneGraph() ||
        !state.sceneGraphCommitted ||
        !sameBasis(change.expectedSource, state.sceneGraphCommitted.source)
      )
        return false;
      const token = epoch;
      return startFlight(async () => {
        set({ sceneGraphWritePending: true, scenePlanDraft: structuredClone(change) });
        try {
          const result = await observeWrite(() =>
            commitScenePlanChange({ projectDir: path, change }),
          );
          if (!scopeCurrent(path, token)) return false;
          if (!result.ok) return await fail(path, token, result.message);
          if (result.status === 'preview')
            return await fail(path, token, 'scene-plan-preview-is-not-a-commit');
          const current = get();
          if (current.sceneGraphDraft)
            return await fail(path, token, 'scene-plan-newer-structure-draft');
          set({
            sceneGraphCommitted: {
              graph: result.graph,
              source: result.source,
              ...(result.episodeOutlines !== undefined
                ? { episodeOutlines: result.episodeOutlines }
                : {}),
              ...(result.promiseRegistry !== undefined
                ? { promiseRegistry: result.promiseRegistry }
                : {}),
            },
            scenePlanDraft: null,
            sceneGraphSaveError: null,
            creativeFields: { ...current.creativeFields, scene_graph: result.graph },
          });
          return true;
        } catch (error) {
          return await fail(path, token, error instanceof Error ? error.message : String(error));
        } finally {
          if (scopeCurrent(path, token)) set({ sceneGraphWritePending: false });
        }
      });
    },
    saveSceneGraphChapterInsertion: async (episodes, graph) => {
      const state = get();
      if (isSandboxShowcaseMeta(state.currentProject)) {
        notifySandboxReadonly((state as { resolvedLocale?: string }).resolvedLocale);
        return false;
      }
      const path = state.currentProject?.path;
      const basis = state.sceneGraphCommitted;
      if (!path || !basis || flight || state.hasPendingSceneGraph()) return false;
      const parsed = episodeOutlinesSchema.safeParse(episodes);
      if (!parsed.success) {
        set({ sceneGraphSaveError: 'scene-graph-episodes-invalid' });
        return false;
      }
      const intended = parsed.data;
      if (!state.stageSceneGraph(graph)) return false;
      const token = epoch;
      set({
        sceneGraphChapterDraft: {
          episodeOutlines: intended,
          ...(basis.episodeOutlines !== undefined
            ? { beforeEpisodeOutlines: basis.episodeOutlines }
            : {}),
          phase: 'episodes-pending',
        },
      });
      return startFlight(async () => {
        set({ sceneGraphWritePending: true });
        try {
          await observeWrite(() => persistSceneGraphEpisodes(path, intended));
          if (!scopeCurrent(path, token)) return false;
          // Step one is already persisted, even if the dependent structure later conflicts.
          set({
            creativeFields: { ...get().creativeFields, episode_outlines: intended },
            sceneGraphChapterDraft: {
              ...get().sceneGraphChapterDraft!,
              phase: 'structure-pending',
            },
          });
          const request = readEpoch + 1;
          const pair = await readSnapshot(path, token);
          if (!scopeCurrent(path, token)) return false;
          if (!pair || request !== readEpoch)
            return await fail(path, token, 'scene-graph-chapter-read-invalidated');
          if (!sameValue(pair.graph, basis.graph) || !sameValue(pair.episodeOutlines, intended)) {
            set({
              sceneGraphReadback: pair,
              sceneGraphSaveError: 'scene-graph-chapter-step-conflict',
            });
            return false;
          }
          set({ sceneGraphCommitted: pair });
          if (get().sceneGraphDraft) return await commitDraft();
          set({ sceneGraphChapterDraft: null });
          return true;
        } catch (error) {
          return await fail(path, token, error instanceof Error ? error.message : String(error));
        } finally {
          if (scopeCurrent(path, token)) set({ sceneGraphWritePending: false });
        }
      });
    },
    creativeFields: {},
    fieldMetadata: {},
    activeCreativeTab: 'world_setting',
    pendingPatchBySession: {},
    nativeAuthorReadBySession: {},
    fieldUndoStack: [],
    fieldRedoStack: [],
    outlineFocusTarget: null,
    pendingStructureHighlight: [],

    setActiveCreativeTab: (tab) => set({ activeCreativeTab: tab }),

    loadCreativeFields: (doc) => {
      const fields: Partial<Record<CreativeFieldKey, unknown>> = {};
      for (const key of creativeFieldKeys) {
        if (key === 'scene_graph') continue; // graph/source must come from the same qualified read
        // Map creative field key 'outline' → document key 'outline_v2'.
        // The old 'outline' schema in projectDocumentSchema is deprecated;
        // all new data uses outline_v2. See project.ts for details.
        const docKey = key === 'outline' ? 'outline_v2' : key;
        const value = (doc as Record<string, unknown>)[docKey];
        if (value !== undefined) {
          fields[key] = value;
        }
      }
      set({
        creativeFields: {
          ...fields,
          ...(get().creativeFields.scene_graph !== undefined
            ? { scene_graph: get().creativeFields.scene_graph }
            : {}),
        },
        fieldMetadata: doc.field_metadata ?? {},
      });
    },

    updateField: (field, data) => {
      if (isSandboxShowcaseMeta(get().currentProject)) {
        notifySandboxReadonly((get() as { resolvedLocale?: string }).resolvedLocale);
        return;
      }
      if (field === 'scene_graph') {
        const parsed = sceneGraphSchema.safeParse(data);
        if (parsed.success) void get().saveSceneGraph(parsed.data);
        return;
      }
      const { creativeFields, fieldMetadata, fieldUndoStack, currentProject } = get();
      if (field === 'asset_cards' && locationHistoryChanged(creativeFields.asset_cards, data)) {
        reportSyncFailure(
          (get() as any).resolvedLocale ?? 'en-US',
          field,
          new Error('location-native-author-required'),
        );
        return;
      }
      const hadData = Object.hasOwn(creativeFields, field);
      const previousData = creativeFields[field];
      const hadMeta = Object.hasOwn(fieldMetadata, field);
      const prevMeta = fieldMetadata[field];
      const meta = prevMeta ?? { ...DEFAULT_METADATA };
      const pushedUndo: FieldStackEntry = { field, data: previousData };
      const prevRedo = get().fieldRedoStack;
      set({
        creativeFields: { ...creativeFields, [field]: data },
        fieldMetadata: {
          ...fieldMetadata,
          [field]: { ...meta, version: meta.version + 1, source: 'user', stale: false },
        },
        fieldUndoStack: [...fieldUndoStack.slice(-29), pushedUndo],
        fieldRedoStack: [],
      });
      if (currentProject?.path) {
        syncFieldWithRollback(currentProject.path, field, data, {
          hadData,
          prevData: previousData,
          hadMeta,
          prevMeta,
          pushedUndo,
          prevRedo,
        });
      }
    },

    undoField: (scope) => {
      if (isSandboxShowcaseMeta(get().currentProject)) {
        notifySandboxReadonly((get() as { resolvedLocale?: string }).resolvedLocale);
        return;
      }
      const { fieldUndoStack, fieldRedoStack, creativeFields, fieldMetadata, currentProject } =
        get();
      const at = lastIndexInScope(fieldUndoStack, scope);
      if (at < 0) return;
      const entry = fieldUndoStack[at];
      if (entry.location) {
        void get().runLocationCardHistory('undo', entry);
        return;
      }
      if (entry.field === 'scene_graph') {
        if (flight || get().hasPendingSceneGraph()) return;
        if (
          !entry.expectedSource ||
          !get().sceneGraphCommitted ||
          !sameBasis(entry.expectedSource, get().sceneGraphCommitted!.source)
        ) {
          const path = currentProject?.path;
          if (path) void fail(path, epoch, 'scene-graph-history-source-conflict');
          return;
        }
        const parsed = sceneGraphSchema.safeParse(entry.data);
        if (parsed.success && get().stageSceneGraph(parsed.data))
          void startFlight(() => commitDraft({ direction: 'undo', at, entry }));
        return;
      }
      if (
        entry.field === 'asset_cards' &&
        locationHistoryChanged(creativeFields.asset_cards, entry.data)
      ) {
        reportSyncFailure(
          (get() as any).resolvedLocale ?? 'en-US',
          entry.field,
          new Error('location-native-history-required'),
        );
        return;
      }
      const hadData = Object.hasOwn(creativeFields, entry.field);
      const currentData = creativeFields[entry.field];
      const hadMeta = Object.hasOwn(fieldMetadata, entry.field);
      const prevMeta = fieldMetadata[entry.field];
      const meta = prevMeta ?? { ...DEFAULT_METADATA };
      const pushedRedo: FieldStackEntry = { field: entry.field, data: currentData };
      set({
        creativeFields: { ...creativeFields, [entry.field]: entry.data },
        fieldMetadata: {
          ...fieldMetadata,
          [entry.field]: { ...meta, version: meta.version + 1, source: 'user', stale: false },
        },
        fieldUndoStack: removeAt(fieldUndoStack, at),
        fieldRedoStack: [...fieldRedoStack, pushedRedo],
      });
      if (currentProject?.path) {
        syncFieldWithRollback(currentProject.path, entry.field, entry.data, {
          hadData,
          prevData: currentData,
          hadMeta,
          prevMeta,
          poppedUndo: { entry, at, pushedRedo },
        });
      }
    },

    redoField: (scope) => {
      if (isSandboxShowcaseMeta(get().currentProject)) {
        notifySandboxReadonly((get() as { resolvedLocale?: string }).resolvedLocale);
        return;
      }
      const { fieldUndoStack, fieldRedoStack, creativeFields, fieldMetadata, currentProject } =
        get();
      const at = lastIndexInScope(fieldRedoStack, scope);
      if (at < 0) return;
      const entry = fieldRedoStack[at];
      if (entry.location) {
        void get().runLocationCardHistory('redo', entry);
        return;
      }
      if (entry.field === 'scene_graph') {
        if (flight || get().hasPendingSceneGraph()) return;
        if (
          !entry.expectedSource ||
          !get().sceneGraphCommitted ||
          !sameBasis(entry.expectedSource, get().sceneGraphCommitted!.source)
        ) {
          const path = currentProject?.path;
          if (path) void fail(path, epoch, 'scene-graph-history-source-conflict');
          return;
        }
        const parsed = sceneGraphSchema.safeParse(entry.data);
        if (parsed.success && get().stageSceneGraph(parsed.data))
          void startFlight(() => commitDraft({ direction: 'redo', at, entry }));
        return;
      }
      if (
        entry.field === 'asset_cards' &&
        locationHistoryChanged(creativeFields.asset_cards, entry.data)
      ) {
        reportSyncFailure(
          (get() as any).resolvedLocale ?? 'en-US',
          entry.field,
          new Error('location-native-history-required'),
        );
        return;
      }
      const hadData = Object.hasOwn(creativeFields, entry.field);
      const currentData = creativeFields[entry.field];
      const hadMeta = Object.hasOwn(fieldMetadata, entry.field);
      const prevMeta = fieldMetadata[entry.field];
      const meta = prevMeta ?? { ...DEFAULT_METADATA };
      const pushedUndo: FieldStackEntry = { field: entry.field, data: currentData };
      set({
        creativeFields: { ...creativeFields, [entry.field]: entry.data },
        fieldMetadata: {
          ...fieldMetadata,
          [entry.field]: { ...meta, version: meta.version + 1, source: 'user', stale: false },
        },
        fieldUndoStack: [...fieldUndoStack, pushedUndo],
        fieldRedoStack: removeAt(fieldRedoStack, at),
      });
      if (currentProject?.path) {
        syncFieldWithRollback(currentProject.path, entry.field, entry.data, {
          hadData,
          prevData: currentData,
          hadMeta,
          prevMeta,
          poppedRedo: { entry, at, pushedUndo },
        });
      }
    },

    canUndoField: (scope) => {
      const entry = get().fieldUndoStack[lastIndexInScope(get().fieldUndoStack, scope)];
      const location = get().locationCardsByProject[get().currentProject?.path ?? ''];
      return (
        !!entry &&
        (!entry.location || (!!entry.location.action && !location?.busy && !location?.pending))
      );
    },
    canRedoField: (scope) => {
      const entry = get().fieldRedoStack[lastIndexInScope(get().fieldRedoStack, scope)];
      const location = get().locationCardsByProject[get().currentProject?.path ?? ''];
      return (
        !!entry &&
        (!entry.location || (!!entry.location.action && !location?.busy && !location?.pending))
      );
    },

    toggleFieldLock: (field) => {
      if (isSandboxShowcaseMeta(get().currentProject)) {
        notifySandboxReadonly((get() as { resolvedLocale?: string }).resolvedLocale);
        return;
      }
      // Story 3.1 WP5: optimistic store flip + persist via the lock-toggle IPC.
      // (no version bump / no stale — fieldSyncBridge.toggleFieldLock only flips
      // field_metadata[field].locked.)
      // CR-workbench-interaction-core-001: rollback the optimistic flip on IPC
      // failure, and DON'T flip when no preload/project means nothing persists —
      // otherwise store shows locked while disk stays unlocked, and the next agent
      // patch overwrites the field the author believes is locked (defeats WP5).
      const { fieldMetadata, currentProject } = get();
      const fieldApi = currentProject?.path ? creativeFieldsApi() : undefined;
      if (!currentProject?.path || !fieldApi?.toggleFieldLock) {
        return; // nothing persists — flipping the store would desync from disk.
      }
      const targetPath = currentProject.path;
      const token = epoch;
      const seq = (lockToggleSeq.get(field) ?? 0) + 1;
      lockToggleSeq.set(field, seq);
      const meta = fieldMetadata[field] ?? { ...DEFAULT_METADATA };
      const prevLocked = meta.locked;
      set({
        fieldMetadata: {
          ...fieldMetadata,
          [field]: { ...meta, locked: !prevLocked },
        },
      });
      const locale = (get() as any).resolvedLocale ?? 'en-US';
      fieldApi.toggleFieldLock(targetPath, field).catch((err) => {
        if (!scopeCurrent(targetPath, token) || lockToggleSeq.get(field) !== seq) return;
        // Rollback the optimistic flip so the store matches disk.
        const cur = get().fieldMetadata[field] ?? { ...DEFAULT_METADATA };
        set({
          fieldMetadata: {
            ...get().fieldMetadata,
            [field]: { ...cur, locked: prevLocked },
          },
        });
        reportSyncFailure(locale, field, err);
      });
    },

    setPendingPatch: (sessionId, patch) => {
      if (!patch) {
        set((s) => {
          if (!(sessionId in s.pendingPatchBySession)) return s;
          const next = { ...s.pendingPatchBySession };
          delete next[sessionId];
          return { pendingPatchBySession: next };
        });
        return;
      }
      const existingEntry = get().pendingPatchBySession[sessionId];
      if (existingEntry?.nativeCandidates?.length) {
        const chapters = new Map(
          existingEntry.patch.patches
            .filter((entry) => entry.field === 'chapter_candidate')
            .map((entry) => [patchDedupKey(entry), entry]),
        );
        for (const entry of patch.patches)
          if (entry.field === 'chapter_candidate') chapters.set(patchDedupKey(entry), entry);
        const next = nativeReviewEntry(sessionId, existingEntry.nativeCandidates, {
          ...existingEntry,
          patch: { ...patch, patches: [...chapters.values()] },
        });
        set({ pendingPatchBySession: { ...get().pendingPatchBySession, [sessionId]: next } });
        return;
      }
      const existing = existingEntry?.patch;
      const sameRun = existing?.runId === patch.runId;
      // CR-013 / CR-4.1-05: merge same-run patches by patchDedupKey (latest wins per key).
      const byField = new Map<string, FieldPatchEntry>();
      if (sameRun && existing) {
        for (const e of existing.patches) byField.set(patchDedupKey(e), e);
      }
      for (const e of patch.patches) byField.set(patchDedupKey(e), e);
      const mergedPatches = [...byField.values()];
      const mergedPatch: ProjectFieldPatch = {
        runId: sameRun && existing ? existing.runId : patch.runId,
        createdAt: sameRun && existing ? existing.createdAt : patch.createdAt,
        patches: mergedPatches,
      };

      const prevSelections = sameRun ? (existingEntry?.selections ?? {}) : {};
      const selections: Record<string, boolean> = {};
      for (const entry of mergedPatches) {
        selections[entry.field] = prevSelections[entry.field] ?? true;
      }

      const issues: SceneGraphIssue[] = [];
      for (const entry of mergedPatches) {
        if (entry.field !== 'scene_graph' || entry.action === 'delete') continue;
        try {
          issues.push(...validateSceneGraph(sceneGraphSchema.parse(entry.data)));
        } catch (err) {
          console.warn(
            '[creativeFields] scene_graph patch failed schema parse; validation skipped',
            err,
          );
        }
      }
      set({
        pendingPatchBySession: {
          ...get().pendingPatchBySession,
          [sessionId]: { patch: mergedPatch, selections, issues },
        },
      });
    },

    clearPendingPatchFor: (sessionId) =>
      set((s) => {
        if (!(sessionId in s.pendingPatchBySession) && !(sessionId in s.nativeAuthorReadBySession))
          return s;
        const next = { ...s.pendingPatchBySession };
        const reads = { ...s.nativeAuthorReadBySession };
        delete next[sessionId];
        delete reads[sessionId];
        nativeRefreshTokens.delete(sessionId);
        return { pendingPatchBySession: next, nativeAuthorReadBySession: reads };
      }),

    restoreNativeAuthorProposals: async (sessionId) => {
      const projectPath = get().currentProject?.path;
      if (!projectPath) return false;
      const token = Symbol();
      nativeRefreshTokens.set(sessionId, token);
      set({
        nativeAuthorReadBySession: {
          ...get().nativeAuthorReadBySession,
          [sessionId]: { status: 'loading' },
        },
      });
      try {
        const result = await fetchAuthorSessionPending(projectPath, sessionId);
        if (
          get().currentProject?.path !== projectPath ||
          nativeRefreshTokens.get(sessionId) !== token
        )
          return false;
        if (result.status !== 'accepted') throw new Error(result.reason);
        const existing = get().pendingPatchBySession[sessionId];
        const outstanding = result.candidates.filter((candidate) =>
          candidate.targets.some(
            (target) => target.state !== 'applied' && target.state !== 'rejected',
          ),
        );
        const next = nativeReviewEntry(sessionId, outstanding, existing);
        const bySession = { ...get().pendingPatchBySession };
        if (next) bySession[sessionId] = next;
        else delete bySession[sessionId];
        set({
          pendingPatchBySession: bySession,
          nativeAuthorReadBySession: {
            ...get().nativeAuthorReadBySession,
            [sessionId]: { status: 'ready' },
          },
        });
        return true;
      } catch (error) {
        if (
          get().currentProject?.path !== projectPath ||
          nativeRefreshTokens.get(sessionId) !== token
        )
          return false;
        const existing = get().pendingPatchBySession[sessionId];
        const reason = error instanceof Error ? error.message : String(error);
        set({
          nativeAuthorReadBySession: {
            ...get().nativeAuthorReadBySession,
            [sessionId]: { status: 'error', reason },
          },
          ...(existing
            ? {
                pendingPatchBySession: {
                  ...get().pendingPatchBySession,
                  [sessionId]: { ...existing, nativeBusy: false },
                },
              }
            : {}),
        });
        return false;
      }
    },

    applyNativeSelectedPatches: async (sessionId, excludeFields = []) => {
      const read = get().nativeAuthorReadBySession[sessionId];
      if (read && read.status !== 'ready') return null;
      const projectPath = get().currentProject?.path;
      const entry = get().pendingPatchBySession[sessionId];
      if (!projectPath || !entry?.nativeCandidates?.length || entry.nativeBusy) return null;
      const selectedFields = new Map<string, string>();
      const appliedPatches: FieldPatchEntry[] = [];
      let attemptedApply = false;
      try {
        for (const ref of entry.nativePatchRefs ?? []) {
          if (excludeFields.includes(ref.targetId) || !entry.selections[ref.choiceKey]) continue;
          if (
            selectedFields.has(ref.targetId) &&
            selectedFields.get(ref.targetId) !== ref.proposalId
          )
            throw new Error('competing-proposals: choose one complete proposal for each field');
          selectedFields.set(ref.targetId, ref.proposalId);
        }
        set({
          pendingPatchBySession: {
            ...get().pendingPatchBySession,
            [sessionId]: { ...entry, nativeBusy: true, nativeError: undefined },
          },
        });
        for (const candidate of entry.nativeCandidates) {
          const visible = candidate.targets.filter(
            (target) =>
              entry.nativePatchRefs?.some(
                (ref) =>
                  ref.proposalId === candidate.proposal.proposalId &&
                  ref.targetId === target.targetId,
              ) &&
              !excludeFields.includes(target.targetId) &&
              target.state !== 'applied' &&
              target.state !== 'rejected',
          );
          const selected = visible.filter(
            (target) => entry.selections[`${candidate.proposal.proposalId}:${target.targetId}`],
          );
          if (selected.some((target) => !['pending', 'approved'].includes(target.state)))
            throw new Error(
              selected.find((target) => !['pending', 'approved'].includes(target.state))?.reason ??
                'proposal-unqualified',
            );
          const declined = visible.filter(
            (target) => !selected.includes(target) && target.state !== 'reconciliation-waiting',
          );
          if (declined.length) {
            const rejected = await decideAuthorProposal({
              projectPath,
              proposalId: candidate.proposal.proposalId,
              proposalVersion: candidate.proposal.version,
              actionKey: randomUUID(),
              decision: 'rejected',
              selectedTargetIds: declined.map((target) => target.targetId),
            });
            if (rejected.status !== 'accepted') throw new Error(rejected.reason);
          }
          if (!selected.length) continue;
          const priorKeys = new Set(
            selected.flatMap((target) => (target.actionKey ? [target.actionKey] : [])),
          );
          if (
            priorKeys.size > 1 ||
            (priorKeys.size && selected.some((target) => target.state !== 'approved'))
          )
            throw new Error('proposal-approved-selection-mismatch');
          const actionKey = [...priorKeys][0] ?? randomUUID();
          if (!priorKeys.size) {
            const decision = await decideAuthorProposal({
              projectPath,
              proposalId: candidate.proposal.proposalId,
              proposalVersion: candidate.proposal.version,
              actionKey,
              decision: 'approved',
              selectedTargetIds: selected.map((target) => target.targetId),
            });
            if (decision.status !== 'accepted') throw new Error(decision.reason);
          }
          attemptedApply = true;
          const result = await applyAuthorProposal({
            projectPath,
            proposalId: candidate.proposal.proposalId,
            proposalVersion: candidate.proposal.version,
            actionKey,
          });
          if (result.status !== 'applied')
            throw new Error('reason' in result ? result.reason : 'proposal-partially-applied');
          for (let i = 0; i < entry.patch.patches.length; i++) {
            const ref = entry.nativePatchRefs?.[i];
            if (
              ref?.proposalId === candidate.proposal.proposalId &&
              selected.some((target) => target.targetId === ref.targetId)
            )
              appliedPatches.push(entry.patch.patches[i]);
          }
        }
        if (appliedPatches.length) {
          await reloadAuthorCanon(projectPath);
        }
        await get().restoreNativeAuthorProposals(sessionId);
        return appliedPatches.length ? { ...entry.patch, patches: appliedPatches } : null;
      } catch (error) {
        let reason = error instanceof Error ? error.message : String(error);
        if (attemptedApply) {
          try {
            await reloadAuthorCanon(projectPath);
          } catch (readError) {
            reason += `; canonical-refresh: ${readError instanceof Error ? readError.message : String(readError)}`;
          }
        }
        await get().restoreNativeAuthorProposals(sessionId);
        const current = get().pendingPatchBySession[sessionId];
        if (get().currentProject?.path === projectPath && current)
          set({
            pendingPatchBySession: {
              ...get().pendingPatchBySession,
              [sessionId]: { ...current, nativeBusy: false, nativeError: reason },
            },
          });
        else if (get().currentProject?.path === projectPath)
          useToastStore
            .getState()
            .showToast(
              translate(
                (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'en-US',
                'creative.patch.nativeActionFailed',
                { reason },
              ),
              'error',
            );
        return null;
      }
    },

    rejectNativePatches: async (sessionId, excludeFields = [], choiceKey) => {
      const read = get().nativeAuthorReadBySession[sessionId];
      if (read && read.status !== 'ready') return false;
      const projectPath = get().currentProject?.path;
      const entry = get().pendingPatchBySession[sessionId];
      if (!projectPath || !entry?.nativeCandidates?.length || entry.nativeBusy) return false;
      set({
        pendingPatchBySession: {
          ...get().pendingPatchBySession,
          [sessionId]: { ...entry, nativeBusy: true, nativeError: undefined },
        },
      });
      try {
        for (const candidate of entry.nativeCandidates) {
          const targets = candidate.targets.filter(
            (target) =>
              entry.nativePatchRefs?.some(
                (ref) =>
                  ref.proposalId === candidate.proposal.proposalId &&
                  ref.targetId === target.targetId &&
                  (choiceKey === undefined || ref.choiceKey === choiceKey),
              ) &&
              !excludeFields.includes(target.targetId) &&
              target.state !== 'applied' &&
              target.state !== 'rejected',
          );
          if (!targets.length) continue;
          const result = await decideAuthorProposal({
            projectPath,
            proposalId: candidate.proposal.proposalId,
            proposalVersion: candidate.proposal.version,
            actionKey: randomUUID(),
            decision: 'rejected',
            selectedTargetIds: targets.map((target) => target.targetId),
          });
          if (result.status !== 'accepted') throw new Error(result.reason);
        }
        return await get().restoreNativeAuthorProposals(sessionId);
      } catch (error) {
        await get().restoreNativeAuthorProposals(sessionId);
        const current = get().pendingPatchBySession[sessionId];
        if (current && get().currentProject?.path === projectPath)
          set({
            pendingPatchBySession: {
              ...get().pendingPatchBySession,
              [sessionId]: {
                ...current,
                nativeError: error instanceof Error ? error.message : String(error),
                nativeBusy: false,
              },
            },
          });
        return false;
      }
    },

    togglePatchSelection: async (field, sessionId) => {
      // 视图会话作用域（PatchReviewPanel 只渲染视图会话的键，toggle 从面板发出）。
      // W4（D-g 切分）：尾参 sessionId?——写作页产物区挂载时按目标会话键控 toggle。
      const sid = sessionId ?? get().agentSessionId;
      if (!sid) return;
      const entry = get().pendingPatchBySession[sid];
      if (!entry) return;
      const ref = entry.nativePatchRefs?.find((item) => item.choiceKey === field);
      if (ref) {
        const projectPath = get().currentProject?.path;
        const candidate = entry.nativeCandidates?.find(
          (item) => item.proposal.proposalId === ref.proposalId,
        );
        if (
          !projectPath ||
          !candidate ||
          entry.nativeBusy ||
          !['pending', 'approved'].includes(ref.state)
        )
          return;
        const selected = candidate.targets
          .filter((target) =>
            target.targetId === ref.targetId
              ? !entry.selections[field]
              : entry.selections[`${ref.proposalId}:${target.targetId}`],
          )
          .map((target) => target.targetId);
        set({
          pendingPatchBySession: {
            ...get().pendingPatchBySession,
            [sid]: { ...entry, nativeBusy: true, nativeError: undefined },
          },
        });
        try {
          const result = await reviseAuthorDraftChoices({
            projectPath,
            sessionId: sid,
            proposalId: candidate.proposal.proposalId,
            proposalVersion: candidate.proposal.version,
            manifestHash: candidate.proposal.manifestHash,
            selectedTargetIds: selected,
          });
          if (result.status !== 'accepted') throw new Error(result.reason);
          await get().restoreNativeAuthorProposals(sid);
        } catch (error) {
          const current = get().pendingPatchBySession[sid];
          if (current && get().currentProject?.path === projectPath)
            set({
              pendingPatchBySession: {
                ...get().pendingPatchBySession,
                [sid]: {
                  ...current,
                  nativeBusy: false,
                  nativeError: error instanceof Error ? error.message : String(error),
                },
              },
            });
        }
        return;
      }
      set({
        pendingPatchBySession: {
          ...get().pendingPatchBySession,
          [sid]: {
            ...entry,
            selections: { ...entry.selections, [field]: !entry.selections[field] },
          },
        },
      });
    },

    // ── dogfood R2 批次 D1（OE-5）：one-shot 跳转定位通道（纯 additive，不碰 undo/apply 区；
    // mirror focusIssueTargets 先例：写方 set，消费方 OutlineEditor 用后 clear）。──
    setOutlineFocusTarget: (target) => set({ outlineFocusTarget: target }),

    clearOutlineFocusTarget: () =>
      set((s) => (s.outlineFocusTarget === null ? s : { outlineFocusTarget: null })),

    // ── dogfood R2 批次 D2（CR-25）：待消费结构高亮集（写方在下方 applySelectedPatches）──
    consumePendingStructureHighlight: () => {
      const cur = get().pendingStructureHighlight;
      if (cur.length === 0) return [];
      set({ pendingStructureHighlight: [] });
      return cur;
    },

    applySelectedPatches: (sessionIdParam, excludeFields) => {
      // 视图会话作用域（PatchReviewPanel accept 从面板发出，owner 恒 = agentSessionId）。
      // W4（D-g 切分）：尾参 sessionId?（写作页产物区按链会话挂载）+ excludeFields?（对话栏
      // 过滤挂载排除 chapter_candidate——隐藏 patch 不静默落盘且继续挂起供写作页审阅）。
      const sessionId = sessionIdParam ?? get().agentSessionId;
      const entry = sessionId ? get().pendingPatchBySession[sessionId] : undefined;
      if (!entry || !sessionId) return null;
      const { patch: pendingPatch, selections: patchSelections } = entry;
      const { creativeFields, fieldMetadata, fieldUndoStack, currentProject } = get();

      const clearPending = () =>
        set((s) => {
          if (!(sessionId in s.pendingPatchBySession)) return s;
          const next = { ...s.pendingPatchBySession };
          delete next[sessionId];
          return { pendingPatchBySession: next };
        });

      // W4（D-g 切分）：被排除的 patch（对话栏过滤隐藏的 chapter_candidate——链产物）不随本批
      // 落盘清场——重 stage 进原键继续挂起（写作页产物区审阅落盘，防静默清丢），selections
      // 重置默认选中；排除集空 = 全批语义照旧清键。
      const excludedPatches = excludeFields
        ? pendingPatch.patches.filter((p) => excludeFields.includes(p.field as string))
        : [];
      const settlePending = () => {
        if (excludedPatches.length === 0) {
          clearPending();
          return;
        }
        const restagedSelections: Record<string, boolean> = {};
        for (const p of excludedPatches) restagedSelections[p.field] = true;
        set({
          pendingPatchBySession: {
            ...get().pendingPatchBySession,
            [sessionId]: {
              patch: { ...pendingPatch, patches: excludedPatches },
              selections: restagedSelections,
              issues: [],
            },
          },
        });
      };

      const selectedPatches = pendingPatch.patches.filter(
        (p) => patchSelections[p.field] && !(excludeFields ?? []).includes(p.field as string),
      );
      if (selectedPatches.length === 0) {
        settlePending();
        return null;
      }

      const structural = selectedPatches.find((patch) => patch.field === 'scene_graph');
      if (structural) {
        // These retained legacy envelopes have fieldVersion, but no original SourceRef.
        // Never attach the current source to an unqualified older proposal. The author
        // may explicitly discard it and make a new proposal through a modern producer.
        set({
          sceneGraphUnqualifiedProposal: structural,
          sceneGraphSaveError: 'scene-graph-unqualified-proposal',
        });
        const path = currentProject?.path;
        if (path) void fail(path, epoch, 'scene-graph-unqualified-proposal');
        return null;
      }

      const nextFields = { ...creativeFields };
      const nextMeta = { ...fieldMetadata };
      let overviewData: Record<string, unknown> | null = null;

      // Story 4.1 Step 5：chapter_candidate patches 单独路由。它们不是 creative field
      // （patchFieldSchema 不含 chapter_candidate），不能走 syncField（field:sync 会
      // creativeFieldKeySchema.parse('chapter_candidate') 抛错），也不该污染 creativeFields
      // 状态。分流到 chapterCandidatePatches —— 经 applyAgentFieldPatch IPC（→ applyFieldPatches
      // → acceptChapterCandidateCore）写 chapters/*.md + chapter 元数据 + story_decisions。
      const chapterCandidatePatches = selectedPatches.filter(
        (p) => (p.field as string) === 'chapter_candidate',
      );
      // Story 2.6：story_decisions patch（创作决策 ADR，register/supersede/drop）——非 creative field
      // （novel 段），走 applyAgentFieldPatch IPC 独立分支（applyFieldPatches story_decisions 分支重放
      // actions 落 novel.story_decisions），mirror chapter_candidate 路由模式。
      const storyDecisionPatches = selectedPatches.filter(
        (p) => (p.field as string) === 'story_decisions',
      );

      for (const patch of selectedPatches) {
        // chapter_candidate：跳过 creative-field mutation + syncField（下方单独持久化）。
        if ((patch.field as string) === 'chapter_candidate') continue;
        // Story 2.6：story_decisions 同 chapter_candidate——非 creative field，跳过 mutation + syncField
        // （parse 会抛：syncField 收窄 CreativeFieldKey），下方单独 IPC 持久化。
        if ((patch.field as string) === 'story_decisions') continue;
        // 'overview' targets project meta (name/logline/synopsis…), not a
        // creative field — persisted separately via saveProject below.
        if (patch.field === 'overview') {
          if (patch.action !== 'delete' && patch.data && typeof patch.data === 'object') {
            overviewData = patch.data as Record<string, unknown>;
          }
          continue;
        }
        const key = patch.field as CreativeFieldKey;
        if (patch.action === 'delete') {
          delete nextFields[key];
        } else {
          nextFields[key] = patch.data;
        }
        const existing = nextMeta[key] ?? { ...DEFAULT_METADATA };
        nextMeta[key] = {
          ...existing,
          version: patch.fieldVersion,
          source: 'agent',
          stale: false,
        };
      }

      const undoEntries: FieldStackEntry[] = [];
      const undoByField = new Map<CreativeFieldKey, FieldStackEntry>();
      for (const patch of selectedPatches) {
        if (
          (patch.field as string) === 'chapter_candidate' ||
          (patch.field as string) === 'story_decisions' ||
          patch.field === 'overview'
        )
          continue;
        const key = patch.field as CreativeFieldKey;
        if (undoByField.has(key)) continue;
        const entryObj: FieldStackEntry = { field: key, data: creativeFields[key] };
        undoByField.set(key, entryObj);
        undoEntries.push(entryObj);
      }

      const appliedPatch: ProjectFieldPatch = {
        runId: pendingPatch.runId,
        createdAt: pendingPatch.createdAt,
        patches: selectedPatches,
      };
      const prevRedo = get().fieldRedoStack;

      set({
        creativeFields: nextFields,
        fieldMetadata: nextMeta,
        ...(undoEntries.length > 0
          ? {
              fieldUndoStack: [...fieldUndoStack, ...undoEntries].slice(-30),
              fieldRedoStack: [],
            }
          : {}),
      });
      if (overviewData && currentProject) {
        get().updateProjectMeta(mergeOverviewIntoProject(currentProject, overviewData));
      }
      settlePending();

      const path = currentProject?.path;
      const fieldApi = path ? creativeFieldsApi() : undefined;
      if (path && fieldApi?.syncField) {
        for (const patch of selectedPatches) {
          if (
            (patch.field as string) === 'chapter_candidate' ||
            (patch.field as string) === 'story_decisions' ||
            patch.field === 'overview'
          )
            continue;
          const key = patch.field as CreativeFieldKey;
          const data = patch.action === 'delete' ? undefined : patch.data;
          syncFieldWithRollback(path, key, data, {
            hadData: Object.hasOwn(creativeFields, key),
            prevData: creativeFields[key],
            hadMeta: Object.hasOwn(fieldMetadata, key),
            prevMeta: fieldMetadata[key],
            pushedUndo: undoByField.get(key),
            prevRedo,
          });
        }
      }
      if (path && chapterCandidatePatches.length > 0 && fieldApi?.applyAgentFieldPatch) {
        const locale = (get() as any).resolvedLocale ?? 'en-US';
        fieldApi
          .applyAgentFieldPatch(path, {
            runId: pendingPatch.runId,
            createdAt: pendingPatch.createdAt,
            patches: chapterCandidatePatches,
          })
          .catch((err) => {
            const reason = err instanceof Error ? err.message : String(err);
            useToastStore.getState().showToast(
              translate(locale, 'creative.field.syncFailed', {
                field: 'chapter_candidate',
                reason,
              }),
              'error',
            );
          });
      }
      if (path && storyDecisionPatches.length > 0 && fieldApi?.applyAgentFieldPatch) {
        const locale = (get() as any).resolvedLocale ?? 'en-US';
        fieldApi
          .applyAgentFieldPatch(path, {
            runId: pendingPatch.runId,
            createdAt: pendingPatch.createdAt,
            patches: storyDecisionPatches,
          })
          .catch((err) => {
            const reason = err instanceof Error ? err.message : String(err);
            useToastStore.getState().showToast(
              translate(locale, 'creative.field.syncFailed', {
                field: 'story_decisions',
                reason,
              }),
              'error',
            );
          });
      }
      if (overviewData) {
        const locale = (get() as any).resolvedLocale ?? 'en-US';
        void get()
          .saveProject()
          .then((result) => {
            if (!result.ok)
              useToastStore.getState().showToast(translate(locale, 'topbar.saveFailed'), 'error');
          })
          .catch((err) => {
            console.warn('[overview] project metadata save failed:', err);
            useToastStore.getState().showToast(translate(locale, 'topbar.saveFailed'), 'error');
          });
      }

      return appliedPatch;
    },
  };
};

/**
 * Map an agent overview patch (snake_case meta subset) onto the camelCased
 * ProjectMeta the store holds. Only known fields are copied; unknown keys are
 * ignored so a stray field can't corrupt project state.
 */
function mergeOverviewIntoProject(
  project: ProjectMeta,
  data: Record<string, unknown>,
): ProjectMeta {
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  return {
    ...project,
    name: str(data.name) ?? project.name,
    logline: str(data.logline) ?? project.logline,
    synopsis: str(data.synopsis) ?? project.synopsis,
    genre: str(data.genre) ?? project.genre,
    theme: str(data.theme) ?? project.theme,
    writingStyle: str(data.writing_style) ?? project.writingStyle,
    tone: str(data.tone) ?? project.tone,
  };
}
