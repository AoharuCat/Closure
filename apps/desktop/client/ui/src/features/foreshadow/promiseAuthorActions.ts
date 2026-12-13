import {
  promiseAuthorControl,
  promiseRegistrySchema,
  type PromiseLifecycleAction,
} from '@closure/shared-contracts';
import type { ProjectDrafts } from './promiseDraftState';
import { samePromiseValue } from './promiseUiModel';
type AuthorAction = Extract<
  PromiseLifecycleAction,
  { type: 'add_promise' | 'set_arrangement' | 'author_control' }
>;

/** Only author intent crosses this boundary. Accepted occurrences and legacy beats stay in Main. */
export function promiseAuthorActions(project: ProjectDrafts): AuthorAction[] {
  if (project.sourceChanged) throw new Error('promise-draft/source-changed');
  const before = promiseRegistrySchema.parse(project.canonical),
    next = promiseRegistrySchema.parse(project.preview);
  const actions: AuthorAction[] = [];
  for (const subject of next.promises) {
    const old = before.promises.find((row) => row.id === subject.id);
    const definition = {
      id: subject.id,
      title: subject.title,
      summary: subject.summary,
      ...(subject.payoffExpectation !== undefined
        ? { payoffExpectation: subject.payoffExpectation }
        : {}),
    };
    const oldDefinition = old && {
      id: old.id,
      title: old.title,
      summary: old.summary,
      ...(old.payoffExpectation !== undefined ? { payoffExpectation: old.payoffExpectation } : {}),
    };
    if (!samePromiseValue(definition, oldDefinition))
      actions.push({
        type: 'add_promise',
        promise: {
          ...definition,
          ...(!old ? { source_type: 'manual' as const } : {}),
        },
      });
    const expected = promiseAuthorControl(
      old ?? { ...subject, status: 'open', statusOrigin: 'initial', paused: false },
    );
    const control = promiseAuthorControl(subject);
    if (samePromiseValue(expected, control)) continue;
    const operation =
      control.status === 'fulfilled'
        ? 'close'
        : control.status === 'abandoned'
          ? 'abandon'
          : control.paused
            ? 'pause'
            : expected.status !== 'open' || !expected.paused
              ? 'reopen'
              : 'resume';
    // A paused reopened item needs the same two explicit author transitions as the domain API.
    if (control.status === 'open' && control.paused && expected.status !== 'open') {
      actions.push({
        type: 'author_control',
        promiseId: subject.id,
        expected,
        operation: 'reopen',
      });
      actions.push({
        type: 'author_control',
        promiseId: subject.id,
        expected: { status: 'open', statusOrigin: 'author', paused: false },
        operation: 'pause',
      });
    } else actions.push({ type: 'author_control', promiseId: subject.id, expected, operation });
  }
  for (const id of new Set([...before.arrangements, ...next.arrangements].map((row) => row.id))) {
    const expected = before.arrangements.find((row) => row.id === id) ?? null;
    const replacement = next.arrangements.find((row) => row.id === id) ?? null;
    if (!samePromiseValue(expected, replacement))
      actions.push({ type: 'set_arrangement', arrangementId: id, expected, next: replacement });
  }
  return actions;
}
