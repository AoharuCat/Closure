import {
  promiseArrangementSchema,
  promiseEntrySchema,
  promiseRegistrySchema,
} from '@closure/shared-contracts';
import type { PromiseArrangement, PromiseEntry } from '@closure/shared-contracts';
import {
  changePromiseArrangement,
  changePromiseAuthorControl,
  promiseAuthorControl,
  restorePromiseAuthorControl,
} from '@closure/shared-contracts';
import type { PromiseAuthorControl } from '@closure/shared-contracts';
import type { NormalizedPromiseRegistry, PromiseScene } from './promiseUiModel';
import {
  arrangementMergeGroups,
  mergePromiseFields,
  samePromiseValue,
  subjectMergeGroups,
} from './promiseUiModel';

export interface ArrangementInput {
  id: string;
  promiseId: string;
  episodeId: string;
  sceneRef: string;
  kind: PromiseArrangement['kind'];
  note: string;
}
export interface SubjectInput {
  title: string;
  summary: string;
  payoffExpectation: string;
}
export interface InputDraft<T> {
  value: T;
  baseline: T;
  generation: number;
  acknowledgedGeneration?: number;
}
export interface InputCheckpoint {
  projectKey: string;
  epoch: number;
  selection: number;
  promiseId: string;
  key: string;
  generation: number;
  value: ArrangementInput | SubjectInput;
}
type Inverse =
  | {
      type: 'arrangement';
      id: string;
      before?: PromiseArrangement;
      after?: PromiseArrangement;
      beforeIndex?: number;
    }
  | { type: 'control'; id: string; before: PromiseAuthorControl; after: PromiseAuthorControl }
  | { type: 'subject'; id: string; before?: PromiseEntry; after: PromiseEntry };
export interface ProjectDrafts {
  canonical: NormalizedPromiseRegistry;
  preview: NormalizedPromiseRegistry;
  previewBaseline: NormalizedPromiseRegistry;
  sourceStamp: string;
  sourceChanged: boolean;
  arrangements: Record<string, InputDraft<ArrangementInput>>;
  subjects: Record<string, InputDraft<SubjectInput>>;
  inverses: Inverse[];
  selectedId: string | null;
  editorId: string | null;
  sourceConflicts: DraftConflict[];
  sourceChoices: Record<string, 'local' | 'latest'>;
}
export interface DraftConflict {
  key: string;
  target: 'subject' | 'arrangement' | 'subjectInput' | 'arrangementInput';
  id: string;
  field: string;
  baseline: unknown;
  local: unknown;
  latest: unknown;
}
export interface PromiseDraftSnapshot {
  projectKey: string | null;
  epoch: number;
  selection: number;
  project?: ProjectDrafts;
  revision: number;
}

export function ownDraft<T>(drafts: Record<string, T>, id: string): T | undefined {
  return Object.hasOwn(drafts, id) ? drafts[id] : undefined;
}
const subjectInput = (row: PromiseEntry): SubjectInput => ({
  title: row.title,
  summary: row.summary,
  payoffExpectation: row.payoffExpectation ?? '',
});
const arrangementInput = (
  id: string,
  promiseId: string,
  row?: PromiseArrangement,
): ArrangementInput => ({
  id,
  promiseId,
  episodeId: row?.episodeId ?? '',
  sceneRef: row?.sceneRef ?? '',
  kind: row?.kind ?? 'plant',
  note: row?.note ?? '',
});

/** Reconciles local state only. No persistence, qualification, permission or source mutation. */
function reconcileDrafts(
  project: ProjectDrafts,
  choices: ProjectDrafts['sourceChoices'],
): ProjectDrafts {
  const sourceConflicts: DraftConflict[] = [];
  const choose = (
    target: DraftConflict['target'],
    id: string,
    field: string,
    baseline: unknown,
    local: unknown,
    latest: unknown,
  ) => {
    const key = JSON.stringify([target, id, field]),
      choice = ownDraft(choices, key);
    if (!choice) sourceConflicts.push({ key, target, id, field, baseline, local, latest });
    return choice;
  };
  function fields<T extends object>(
    target: DraftConflict['target'],
    id: string,
    baseline: T,
    local: T,
    latest: T,
    groups: readonly (readonly (keyof T)[])[] = [],
  ) {
    return mergePromiseFields(baseline, local, latest, groups, (field) => {
      const group = groups.find((keys) => String(keys[0]) === field);
      const show = (row: T) =>
        group ? Object.fromEntries(group.map((key) => [key, row[key]])) : row[field as keyof T];
      return choose(target, id, field, show(baseline), show(local), show(latest));
    }).value;
  }
  function rows<T extends { id: string }>(
    target: 'subject' | 'arrangement',
    before: T[],
    local: T[],
    latest: T[],
    groups: readonly (readonly (keyof T)[])[],
  ) {
    const result = [...latest];
    for (const id of new Set([...before, ...local].map((row) => row.id))) {
      const baseline = before.find((row) => row.id === id),
        next = local.find((row) => row.id === id);
      if (samePromiseValue(baseline, next)) continue;
      const index = result.findIndex((row) => row.id === id),
        fresh = index < 0 ? undefined : result[index];
      if (baseline && next && fresh)
        result[index] = fields(target, id, baseline, next, fresh, groups);
      else {
        const divergent = !samePromiseValue(fresh, baseline) && !samePromiseValue(fresh, next);
        if (divergent && choose(target, id, 'record', baseline, next, fresh) !== 'local') continue;
        if (next) {
          if (index < 0) result.push(next);
          else result[index] = next;
        } else if (index >= 0) result.splice(index, 1);
      }
    }
    return result;
  }
  const preview = {
    ...project.canonical,
    promises: rows(
      'subject',
      project.previewBaseline.promises,
      project.preview.promises,
      project.canonical.promises,
      subjectMergeGroups,
    ),
    arrangements: rows(
      'arrangement',
      project.previewBaseline.arrangements,
      project.preview.arrangements,
      project.canonical.arrangements,
      arrangementMergeGroups,
    ),
  };
  const subjects: ProjectDrafts['subjects'] = Object.create(null),
    arrangements: ProjectDrafts['arrangements'] = Object.create(null);
  const restoreOwner = (id: string) => {
    if (preview.promises.some((row) => row.id === id)) return;
    const old = project.preview.promises.find((row) => row.id === id);
    if (old) preview.promises.push(old);
  };
  for (const [id, draft] of Object.entries(project.subjects)) {
    let fresh = preview.promises.find((row) => row.id === id);
    if (!fresh) {
      if (choose('subjectInput', id, 'record', draft.baseline, draft.value, undefined) !== 'local')
        continue;
      restoreOwner(id);
      fresh = preview.promises.find((row) => row.id === id);
    }
    if (!fresh) continue;
    // The prior local preview already contains applied input; only the remainder
    // is rebased onto the freshly merged preview below.
    const previous = project.preview.promises.find((row) => row.id === id);
    const baseline = subjectInput(fresh),
      inputBaseline = previous ? subjectInput(previous) : draft.baseline;
    const value = fields('subjectInput', id, inputBaseline, draft.value, baseline);
    subjects[id] = { baseline, value, generation: draft.generation + 1 };
  }
  for (const [id, draft] of Object.entries(project.arrangements)) {
    let fresh = preview.arrangements.find((row) => row.id === id);
    const old = project.preview.arrangements.find((row) => row.id === id);
    if ((!fresh && old) || !preview.promises.some((row) => row.id === draft.value.promiseId)) {
      if (choose('arrangementInput', id, 'record', draft.baseline, draft.value, fresh) !== 'local')
        continue;
      restoreOwner(draft.value.promiseId);
      if (!fresh && old) {
        preview.arrangements.push(old);
        fresh = old;
      }
    }
    const baseline = arrangementInput(id, draft.value.promiseId, fresh);
    const inputBaseline = old ? arrangementInput(id, draft.value.promiseId, old) : draft.baseline;
    const value = fields(
      'arrangementInput',
      id,
      inputBaseline,
      draft.value,
      baseline,
      arrangementMergeGroups,
    );
    arrangements[id] = { baseline, value, generation: draft.generation + 1 };
  }
  if (sourceConflicts.length) return { ...project, sourceConflicts, sourceChoices: choices };
  const normalized = promiseRegistrySchema.parse(preview),
    inverses: Inverse[] = [];
  for (const after of normalized.promises) {
    const before = project.canonical.promises.find((row) => row.id === after.id);
    if (!samePromiseValue(before, after))
      inverses.push({ type: 'subject', id: after.id, before, after });
  }
  for (const id of new Set(
    [...project.canonical.arrangements, ...normalized.arrangements].map((row) => row.id),
  )) {
    const before = project.canonical.arrangements.find((row) => row.id === id),
      after = normalized.arrangements.find((row) => row.id === id);
    if (!samePromiseValue(before, after))
      inverses.push({
        type: 'arrangement',
        id,
        before,
        after,
        beforeIndex: project.canonical.arrangements.findIndex((row) => row.id === id),
      });
  }
  return {
    ...project,
    preview: normalized,
    previewBaseline: structuredClone(project.canonical),
    subjects,
    arrangements,
    inverses,
    sourceChanged: false,
    sourceConflicts: [],
    sourceChoices: {},
  };
}

/** In-memory local editor owned above list/detail. It has no transport, storage, source authority or ledger. */
export function createPromiseDraftController() {
  const projects = new Map<string, ProjectDrafts>();
  const listeners = new Set<() => void>();
  let state: PromiseDraftSnapshot = { projectKey: null, epoch: 0, selection: 0, revision: 0 };
  const publish = (project = state.project) => {
    if (project && state.projectKey) projects.set(state.projectKey, project);
    state = { ...state, project, revision: state.revision + 1 };
    listeners.forEach((listener) => listener());
  };
  const current = () => {
    if (!state.project) throw new Error('promise-draft/no-project');
    return state.project;
  };
  const editable = () => {
    const project = current();
    if (project.sourceChanged) throw new Error('promise-draft/source-changed');
    return project;
  };
  const update = (patch: Partial<ProjectDrafts>) => publish({ ...current(), ...patch });
  const apply = (preview: NormalizedPromiseRegistry, inverse: Inverse) =>
    update({ preview, inverses: [...current().inverses, inverse] });
  const controller = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    enterProject(projectKey: string, registry: unknown, sourceStamp: string) {
      const canonical = promiseRegistrySchema.parse(registry);
      const switched = state.projectKey !== projectKey;
      let project = projects.get(projectKey);
      if (!project)
        project = {
          canonical,
          preview: structuredClone(canonical),
          previewBaseline: structuredClone(canonical),
          sourceStamp,
          sourceChanged: false,
          arrangements: {},
          subjects: {},
          inverses: [],
          selectedId: null,
          editorId: null,
          sourceConflicts: [],
          sourceChoices: {},
        };
      else if (
        project.sourceStamp !== sourceStamp ||
        JSON.stringify(project.canonical) !== JSON.stringify(canonical)
      ) {
        const dirty =
          project.inverses.length > 0 ||
          [...Object.values(project.subjects), ...Object.values(project.arrangements)].some(
            (draft) => !samePromiseValue(draft.value, draft.baseline),
          );
        project = dirty
          ? {
              ...project,
              canonical,
              sourceStamp,
              sourceChanged: true,
              sourceConflicts: [],
              sourceChoices: {},
            }
          : {
              ...project,
              canonical,
              sourceStamp,
              preview: structuredClone(canonical),
              previewBaseline: structuredClone(canonical),
              sourceChanged: false,
              subjects: {},
              arrangements: {},
              editorId: null,
              sourceConflicts: [],
              sourceChoices: {},
            };
        if (!switched) state = { ...state, epoch: state.epoch + 1, selection: state.selection + 1 };
      }
      if (switched)
        state = { ...state, projectKey, epoch: state.epoch + 1, selection: state.selection + 1 };
      publish(project);
    },
    leaveProject() {
      state = {
        ...state,
        projectKey: null,
        project: undefined,
        epoch: state.epoch + 1,
        selection: state.selection + 1,
      };
      publish(undefined);
    },
    /** Called only after Main returns a confirmed author apply. Later local edits remain drafts. */
    acceptCommitted(
      expected: {
        projectKey: string;
        epoch: number;
        sourceStamp: string;
        preview: NormalizedPromiseRegistry;
      },
      registry: unknown,
      sourceStamp: string,
    ): boolean {
      if (
        state.projectKey !== expected.projectKey ||
        state.epoch !== expected.epoch ||
        state.project?.sourceStamp !== expected.sourceStamp ||
        state.project.sourceChanged
      )
        return false;
      const canonical = promiseRegistrySchema.parse(registry);
      publish(
        reconcileDrafts(
          {
            ...current(),
            canonical,
            sourceStamp,
            previewBaseline: structuredClone(expected.preview),
            sourceChanged: true,
            sourceConflicts: [],
            sourceChoices: {},
          },
          {},
        ),
      );
      return true;
    },
    forgetProject(projectKey: string) {
      projects.delete(projectKey);
      if (state.projectKey === projectKey) controller.leaveProject();
    },
    select(id: string | null) {
      state = { ...state, selection: state.selection + 1 };
      update({ selectedId: id, editorId: null });
    },
    close() {
      controller.select(null);
    },
    reconcileSource() {
      if (!current().sourceChanged) return;
      state = { ...state, epoch: state.epoch + 1, selection: state.selection + 1 };
      publish(reconcileDrafts(current(), current().sourceChoices));
    },
    resolveSourceConflict(key: string, choice: 'local' | 'latest') {
      const project = current();
      if (
        !project.sourceChanged ||
        !project.sourceConflicts.some((conflict) => conflict.key === key)
      )
        throw new Error('promise-draft/missing-conflict');
      state = { ...state, epoch: state.epoch + 1, selection: state.selection + 1 };
      publish(reconcileDrafts(project, { ...project.sourceChoices, [key]: choice }));
    },
    editArrangement(id: string, promiseId: string) {
      const project = editable();
      const existing = project.preview.arrangements.find((row) => row.id === id);
      if (existing && existing.promiseId !== promiseId) throw new Error('promise-draft/owner');
      if (!project.preview.promises.some((row) => row.id === promiseId))
        throw new Error('promise-draft/missing-subject');
      const value = arrangementInput(id, promiseId, existing);
      const draft = ownDraft(project.arrangements, id) ?? {
        generation: 0,
        value,
        baseline: structuredClone(value),
      };
      update({ editorId: id, arrangements: { ...project.arrangements, [id]: draft } });
    },
    closeEditor() {
      update({ editorId: null });
    },
    changeArrangement(id: string, patch: Partial<Omit<ArrangementInput, 'id' | 'promiseId'>>) {
      const project = current(),
        draft = ownDraft(project.arrangements, id);
      if (!draft) throw new Error('promise-draft/missing-input');
      update({
        sourceConflicts: [],
        sourceChoices: {},
        arrangements: {
          ...project.arrangements,
          [id]: { ...draft, generation: draft.generation + 1, value: { ...draft.value, ...patch } },
        },
      });
    },
    changeChapter(id: string, episodeId: string, scenes: readonly PromiseScene[]): boolean {
      const draft = ownDraft(current().arrangements, id);
      if (!draft) throw new Error('promise-draft/missing-input');
      const compatible =
        !draft.value.sceneRef ||
        scenes.some(
          (scene) => scene.id === draft.value.sceneRef && scene.episodeIds.includes(episodeId),
        );
      controller.changeArrangement(id, { episodeId, ...(!compatible ? { sceneRef: '' } : {}) });
      return !compatible;
    },
    captureInput(key: string, promiseId: string, type: 'arrangement' | 'subject'): InputCheckpoint {
      const project = current();
      const draft =
        type === 'arrangement'
          ? ownDraft(project.arrangements, key)
          : ownDraft(project.subjects, key);
      if (
        !draft ||
        (type === 'arrangement' && (draft.value as ArrangementInput).promiseId !== promiseId)
      )
        throw new Error('promise-draft/missing-input');
      return {
        projectKey: state.projectKey!,
        epoch: state.epoch,
        selection: state.selection,
        promiseId,
        key,
        generation: draft.generation,
        value: structuredClone(draft.value),
      };
    },
    /** Acknowledges only that exact input snapshot. This is not a native write receipt. */
    acknowledgeInput(checkpoint: InputCheckpoint, type: 'arrangement' | 'subject'): boolean {
      if (
        checkpoint.projectKey !== state.projectKey ||
        checkpoint.epoch !== state.epoch ||
        checkpoint.selection !== state.selection ||
        checkpoint.promiseId !== current().selectedId ||
        current().sourceChanged
      )
        return false;
      const project = current();
      if (type === 'arrangement') {
        const draft = ownDraft(project.arrangements, checkpoint.key);
        if (!draft || draft.generation !== checkpoint.generation) return false;
        update({
          arrangements: {
            ...project.arrangements,
            [checkpoint.key]: { ...draft, acknowledgedGeneration: checkpoint.generation },
          },
        });
      } else {
        const draft = ownDraft(project.subjects, checkpoint.key);
        if (!draft || draft.generation !== checkpoint.generation) return false;
        update({
          subjects: {
            ...project.subjects,
            [checkpoint.key]: { ...draft, acknowledgedGeneration: checkpoint.generation },
          },
        });
      }
      return true;
    },
    previewArrangement(id: string) {
      const project = editable(),
        draft = ownDraft(project.arrangements, id);
      if (!draft) throw new Error('promise-draft/missing-input');
      const old = project.preview.arrangements.find((row) => row.id === id);
      const next = promiseArrangementSchema.parse({
        ...old,
        id,
        promiseId: draft.value.promiseId,
        episodeId: draft.value.episodeId,
        sceneRef: draft.value.sceneRef || undefined,
        kind: draft.value.kind,
        note: draft.value.note,
      });
      apply(promiseRegistrySchema.parse(changePromiseArrangement(project.preview, id, old, next)), {
        type: 'arrangement',
        id,
        before: old,
        after: next,
      });
    },
    removeArrangement(id: string) {
      const project = editable(),
        before = project.preview.arrangements.find((row) => row.id === id);
      if (!before) throw new Error('promise-draft/missing-arrangement');
      apply(
        promiseRegistrySchema.parse(
          changePromiseArrangement(project.preview, id, before, undefined),
        ),
        {
          type: 'arrangement',
          id,
          before,
          beforeIndex: project.preview.arrangements.findIndex((row) => row.id === id),
        },
      );
    },
    editSubject(id: string) {
      const project = editable(),
        subject = project.preview.promises.find((row) => row.id === id);
      if (!subject) throw new Error('promise-draft/missing-subject');
      if (ownDraft(project.subjects, id)) return;
      const value = subjectInput(subject);
      update({
        subjects: {
          ...project.subjects,
          [id]: { generation: 0, value, baseline: structuredClone(value) },
        },
      });
    },
    changeSubject(id: string, patch: Partial<SubjectInput>) {
      const project = current(),
        draft = ownDraft(project.subjects, id);
      if (!draft) throw new Error('promise-draft/missing-input');
      update({
        sourceConflicts: [],
        sourceChoices: {},
        subjects: {
          ...project.subjects,
          [id]: { ...draft, generation: draft.generation + 1, value: { ...draft.value, ...patch } },
        },
      });
    },
    previewSubject(id: string) {
      const project = editable(),
        before = project.preview.promises.find((row) => row.id === id),
        draft = ownDraft(project.subjects, id);
      if (!before || !draft) throw new Error('promise-draft/missing-subject');
      const after = promiseEntrySchema.parse({
        ...before,
        ...draft.value,
        summary: draft.value.summary.trim() || draft.value.title.trim(),
      });
      apply(
        promiseRegistrySchema.parse({
          ...project.preview,
          promises: project.preview.promises.map((row) => (row.id === id ? after : row)),
        }),
        { type: 'subject', id, before, after },
      );
    },
    createSubject(id: string, title: string, summary = '') {
      const project = editable();
      if (project.preview.promises.some((row) => row.id === id))
        throw new Error('promise-draft/duplicate-subject');
      const after = promiseEntrySchema.parse({
        id,
        title: title.trim(),
        summary: summary.trim() || title.trim(),
        status: 'open',
        statusOrigin: 'initial',
        paused: false,
        source_type: 'manual',
      });
      apply(
        promiseRegistrySchema.parse({
          ...project.preview,
          promises: [...project.preview.promises, after],
        }),
        { type: 'subject', id, after },
      );
      controller.select(id);
    },
    previewControl(id: string, operation: 'pause' | 'resume' | 'close' | 'abandon' | 'reopen') {
      const project = editable(),
        subject = project.preview.promises.find((row) => row.id === id);
      if (!subject) throw new Error('promise-draft/missing-subject');
      const before = promiseAuthorControl(subject);
      const result = changePromiseAuthorControl(project.preview, id, before, operation);
      const after = promiseAuthorControl(result.registry.promises.find((row) => row.id === id)!);
      apply(promiseRegistrySchema.parse(result.registry), { type: 'control', id, before, after });
    },
    undoPreview() {
      const project = current(),
        inverse = project.inverses.at(-1);
      if (!inverse) return;
      let preview = project.preview;
      if (inverse.type === 'arrangement') {
        preview = promiseRegistrySchema.parse(
          changePromiseArrangement(preview, inverse.id, inverse.after, inverse.before),
        );
        if (inverse.before && inverse.beforeIndex !== undefined) {
          const rows = preview.arrangements.filter((row) => row.id !== inverse.id);
          rows.splice(inverse.beforeIndex, 0, inverse.before);
          preview = promiseRegistrySchema.parse({ ...preview, arrangements: rows });
        }
      } else if (inverse.type === 'control')
        preview = promiseRegistrySchema.parse(
          restorePromiseAuthorControl(preview, inverse.id, inverse.after, inverse.before),
        );
      else {
        const present = preview.promises.find((row) => row.id === inverse.id);
        if (JSON.stringify(present) !== JSON.stringify(inverse.after))
          throw new Error('promise-draft/subject-conflict');
        preview = promiseRegistrySchema.parse({
          ...preview,
          promises: inverse.before
            ? preview.promises.map((row) => (row.id === inverse.id ? inverse.before! : row))
            : preview.promises.filter((row) => row.id !== inverse.id),
        });
      }
      update({
        preview,
        inverses: project.inverses.slice(0, -1),
        sourceConflicts: [],
        sourceChoices: {},
      });
    },
  };
  return controller;
}
export type PromiseDraftController = ReturnType<typeof createPromiseDraftController>;
