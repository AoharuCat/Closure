import {
  canonicalSourceRefJson,
  promiseEntrySchema,
  promiseRegistrySchema,
} from '@closure/shared-contracts';
import type {
  PromiseArrangement,
  PromiseEntry,
  PromiseOccurrence,
  PromiseRegistry,
  SourceRef,
} from '@closure/shared-contracts';
import type {
  PromiseBinding,
  PromiseProjectedEntry,
  PromiseProjection,
  PromiseReadonly,
  PromiseWorkDisposition,
} from '@closure/shared-contracts';
import type { PromiseAuthorProgress } from '@closure/shared-contracts/contracts/promise-author-workspace';

/** These labels describe an already supplied author read. They never qualify a source. */
export interface PromiseChapter {
  id: string;
  title: string;
  index: number;
}
export interface PromiseScene {
  id: string;
  title: string;
  episodeIds: readonly string[];
}
export type PromiseRead =
  | { status: 'loading' | 'absent' | 'unavailable' | 'corrupt'; message?: string }
  | { status: 'error'; message: string }
  | {
      status: 'available';
      registry: unknown;
      sourceLabel: string;
      scopeLabel: string;
      authorPlans: boolean;
      chapters: readonly PromiseChapter[];
      scenes: readonly PromiseScene[];
      /** Only the native integration supplies a projection; this adapter never constructs qualifications. */
      projection?: PromiseReadonly<PromiseProjection>;
      /** Exact admitted document identity for author draft reconciliation, independent of display labels. */
      authorSource?: SourceRef;
      /** Main's fixed author overview, separate from a model's request-local H/T/POV. */
      authorProgress?: PromiseAuthorProgress;
    };
export type NormalizedPromiseRegistry = ReturnType<typeof promiseRegistrySchema.parse>;
export interface PromiseUiRow {
  id: string;
  subject: PromiseReadonly<PromiseEntry>;
  disposition: PromiseWorkDisposition;
  progress: PromiseReadonly<PromiseProjectedEntry['progress']>;
  arrangements: { arrangement: PromiseArrangement; binding: PromiseBinding }[];
  occurrences: readonly PromiseReadonly<PromiseOccurrence>[];
  history: PromiseOccurrence[];
  legacyCount: number;
  arrangementLinks: PromiseReadonly<PromiseProjectedEntry['arrangementLinks']>;
  localPreview: boolean;
  sourceLabel: string;
}
export interface PromiseUiModel {
  status: PromiseRead['status'];
  message?: string;
  rows: PromiseUiRow[];
  sourceLabel: string;
  scopeLabel: string;
  gaps: readonly string[];
  latestAttempt?: PromiseProjection['latestAttempt']['status'];
  omittedEligible?: number;
  registry?: NormalizedPromiseRegistry;
  chapters: readonly PromiseChapter[];
  scenes: readonly PromiseScene[];
  authorPlans: boolean;
}

export const subjectMergeGroups = [['status', 'statusOrigin', 'paused']] as const;
export const arrangementMergeGroups = [['episodeId', 'sceneRef']] as const;
export const samePromiseValue = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

/** Three-way local overlay. Divergent fields keep the latest read until explicitly resolved. */
export function mergePromiseFields<T extends object>(
  baseline: T,
  local: T,
  latest: T,
  groups: readonly (readonly (keyof T)[])[] = [],
  choose?: (field: string) => 'local' | 'latest' | undefined,
) {
  const value = { ...latest },
    conflicts: string[] = [];
  const keys = new Set([...Object.keys(baseline), ...Object.keys(local)] as (keyof T)[]);
  const fields = [
    ...groups,
    ...[...keys].filter((key) => !groups.some((group) => group.includes(key))).map((key) => [key]),
  ];
  for (const group of fields) {
    if (group.every((key) => samePromiseValue(baseline[key], local[key]))) continue;
    const divergent =
      group.some((key) => !samePromiseValue(latest[key], baseline[key])) &&
      group.some((key) => !samePromiseValue(latest[key], local[key]));
    const field = String(group[0]),
      choice = divergent ? choose?.(field) : 'local';
    if (divergent && !choice) conflicts.push(field);
    if (choice !== 'local') continue;
    for (const key of group) {
      if (Object.hasOwn(local, key)) value[key] = local[key];
      else delete value[key];
    }
  }
  return { value, conflicts };
}

/** Read identity only; all scope/selection facts are supplied by the qualified producer. */
export function promiseReadStamp(read: Extract<PromiseRead, { status: 'available' }>): string {
  return JSON.stringify([
    read.authorSource ? canonicalSourceRefJson(read.authorSource) : read.sourceLabel,
    read.authorPlans,
    read.projection?.captureId,
    read.projection?.scope,
    read.projection?.availability,
    read.projection?.entries.map((entry) => entry.subject.id),
  ]);
}

function authorDisposition(subject: PromiseReadonly<PromiseEntry>): PromiseWorkDisposition {
  if (subject.status === 'abandoned') return 'abandoned';
  if (subject.status === 'fulfilled')
    return subject.statusOrigin === 'author' ? 'manual-closed' : 'legacy-closure-unverified';
  return subject.paused ? 'paused' : 'active';
}
export function arrangementBinding(
  plan: PromiseArrangement,
  chapters: readonly PromiseChapter[],
  scenes: readonly PromiseScene[],
): PromiseBinding {
  if (!chapters.some((chapter) => chapter.id === plan.episodeId)) return 'unresolved';
  if (!plan.sceneRef) return 'chapter-only';
  return scenes.some(
    (scene) => scene.id === plan.sceneRef && scene.episodeIds.includes(plan.episodeId),
  )
    ? 'bound'
    : 'unresolved';
}
const unknownProgress: PromiseProjectedEntry['progress'] = {
  stage: 'unknown',
  fulfillment: 'unknown',
  supportOccurrenceIds: [],
  extent: 'unknown',
  coverage: 'unknown',
};

/** Detached renderer view. Schema validity, grounding and payoff kind never raise actual progress. */
export function buildPromiseUiModel(
  read: PromiseRead,
  local?: PromiseRegistry,
  localBaseline?: PromiseRegistry,
): PromiseUiModel {
  const empty: PromiseUiModel = {
    status: read.status,
    rows: [],
    sourceLabel: '',
    scopeLabel: '',
    gaps: [],
    chapters: [],
    scenes: [],
    authorPlans: false,
  };
  if (read.status !== 'available') return { ...empty, message: read.message };
  if (!read.projection && !read.authorPlans)
    return { ...empty, status: 'unavailable', gaps: ['selection-unavailable'] };
  const parsed = promiseRegistrySchema.safeParse(read.registry);
  if (!parsed.success) return { ...empty, status: 'corrupt' };
  const canonical = parsed.data;
  const projection = read.projection ?? read.authorProgress;
  const plansAllowed =
    read.authorPlans &&
    (!read.projection ||
      (read.projection.scope?.h.kind === 'whole-book-author-plan' &&
        read.projection.scope.pov.kind === 'author'));
  const common = {
    ...empty,
    sourceLabel: read.sourceLabel,
    scopeLabel: read.scopeLabel,
    registry: canonical,
    chapters: read.chapters,
    scenes: read.scenes,
    authorPlans: plansAllowed,
    gaps: projection?.gaps ?? ['actual-progress-unverified'],
    latestAttempt:
      read.projection?.latestAttempt.status ??
      (read.authorProgress
        ? read.authorProgress.status === 'partial'
          ? 'partial'
          : 'unrun'
        : undefined),
    omittedEligible: read.projection?.omittedEligible,
  };
  if (read.projection && read.projection.availability !== 'available')
    return { ...common, status: read.projection.availability };
  // A supplied projection is the visibility boundary. Never fill omitted subjects from the raw registry.
  const subjects = projection
    ? projection.entries.map((entry) => entry.subject)
    : canonical.promises;
  const preview = plansAllowed && local ? promiseRegistrySchema.parse(local) : canonical;
  const baseline =
    plansAllowed && localBaseline ? promiseRegistrySchema.parse(localBaseline) : canonical;
  const rows = subjects.map((subject) => {
    const actual = projection?.entries.find((entry) => entry.subject.id === subject.id);
    const candidate = plansAllowed
      ? preview.promises.find((entry) => entry.id === subject.id)
      : undefined;
    const baseSubject = baseline.promises.find((entry) => entry.id === subject.id);
    const { payoffExpectation: _payoff, notes: _notes, ...boundedSubject } = subject;
    let localSubject: PromiseReadonly<PromiseEntry> = plansAllowed ? subject : boundedSubject;
    if (candidate && local) {
      localSubject = promiseEntrySchema.parse(
        baseSubject
          ? mergePromiseFields<PromiseReadonly<PromiseEntry>>(
              baseSubject,
              candidate,
              subject,
              subjectMergeGroups,
            ).value
          : candidate,
      );
    }
    const plans = plansAllowed
      ? [...canonical.arrangements.filter((plan) => plan.promiseId === subject.id)]
      : [];
    if (plansAllowed && local) {
      const before = baseline.arrangements.filter((plan) => plan.promiseId === subject.id);
      const after = preview.arrangements.filter((plan) => plan.promiseId === subject.id);
      for (const id of new Set([...before, ...after].map((plan) => plan.id))) {
        const old = before.find((plan) => plan.id === id),
          next = after.find((plan) => plan.id === id);
        if (JSON.stringify(old) === JSON.stringify(next)) continue;
        const index = plans.findIndex((plan) => plan.id === id);
        const fresh = index < 0 ? undefined : plans[index];
        if (old && next && fresh)
          plans[index] = mergePromiseFields(old, next, fresh, arrangementMergeGroups).value;
        else if (samePromiseValue(fresh, old) || samePromiseValue(fresh, next)) {
          if (next) {
            if (index < 0) plans.push(next);
            else plans[index] = next;
          } else if (index >= 0) plans.splice(index, 1);
        }
      }
    }
    const canonicalPlans = plansAllowed
      ? canonical.arrangements.filter((plan) => plan.promiseId === subject.id)
      : [];
    const changed =
      plansAllowed &&
      (JSON.stringify(localSubject) !==
        JSON.stringify(canonical.promises.find((entry) => entry.id === subject.id)) ||
        JSON.stringify(plans) !== JSON.stringify(canonicalPlans));
    const controlsChanged =
      localSubject.status !== subject.status ||
      (localSubject.statusOrigin ?? 'legacy-unknown') !==
        (subject.statusOrigin ?? 'legacy-unknown') ||
      !!localSubject.paused !== !!subject.paused;
    const definitionChanged =
      localSubject.summary !== subject.summary ||
      (localSubject.payoffExpectation ?? '') !==
        (plansAllowed ? (subject.payoffExpectation ?? '') : '');
    const eligibleIds = new Set(actual?.occurrences.map((row) => row.id) ?? []);
    return {
      id: subject.id,
      subject: structuredClone(localSubject),
      disposition:
        controlsChanged || definitionChanged
          ? authorDisposition(localSubject)
          : (actual?.disposition ?? authorDisposition(subject)),
      progress: definitionChanged ? unknownProgress : (actual?.progress ?? unknownProgress),
      arrangements: plans.map((arrangement) => ({
        arrangement: structuredClone(arrangement),
        binding: arrangementBinding(arrangement, read.chapters, read.scenes),
      })),
      occurrences: actual?.occurrences ?? [],
      // Unqualified claims are retained as labelled history only on an explicit author read.
      history: plansAllowed
        ? canonical.occurrences.filter(
            (row) => row.promiseId === subject.id && !eligibleIds.has(row.id),
          )
        : [],
      legacyCount: plansAllowed
        ? canonical.beats.filter((row) => row.promiseId === subject.id).length
        : 0,
      arrangementLinks: actual?.arrangementLinks ?? [],
      localPreview: changed,
      sourceLabel: read.sourceLabel,
    };
  });
  // New local subjects are previews; they have no actual progress and cannot enter a qualified selection.
  if (!projection && plansAllowed)
    for (const subject of preview.promises) {
      if (
        rows.some((row) => row.id === subject.id) ||
        baseline.promises.some((row) => row.id === subject.id)
      )
        continue;
      rows.push({
        id: subject.id,
        subject: structuredClone(subject),
        disposition: authorDisposition(subject),
        progress: unknownProgress,
        arrangements: (preview.arrangements ?? [])
          .filter((plan) => plan.promiseId === subject.id)
          .map((arrangement) => ({
            arrangement,
            binding: arrangementBinding(arrangement, read.chapters, read.scenes),
          })),
        occurrences: [],
        history: [],
        legacyCount: 0,
        arrangementLinks: [],
        localPreview: true,
        sourceLabel: read.sourceLabel,
      });
    }
  return { ...common, status: 'available', rows };
}
export function filterPromiseRows(
  rows: readonly PromiseUiRow[],
  search: string,
  disposition: string,
): PromiseUiRow[] {
  const query = search.trim().toLocaleLowerCase();
  return rows.filter(
    (row) =>
      (!query ||
        [row.subject.title, row.subject.summary, row.subject.category ?? '', ...row.subject.tags]
          .join(' ')
          .toLocaleLowerCase()
          .includes(query)) &&
      (disposition === 'all' || row.disposition === disposition),
  );
}
export function promiseSceneAssociations(rows: readonly PromiseUiRow[], sceneId: string) {
  return rows.flatMap((row) => [
    ...row.arrangements
      .filter((plan) => plan.binding === 'bound' && plan.arrangement.sceneRef === sceneId)
      .map((plan) => ({
        promiseId: row.id,
        title: row.subject.title,
        id: plan.arrangement.id,
        type: 'plan' as const,
        kind: plan.arrangement.kind,
        local: row.localPreview,
      })),
    ...row.occurrences
      .filter((occurrence) => occurrence.sceneRef === sceneId)
      .map((occurrence) => ({
        promiseId: row.id,
        title: row.subject.title,
        id: occurrence.id,
        type: 'actual' as const,
        kind: occurrence.kind,
        local: false,
      })),
  ]);
}
