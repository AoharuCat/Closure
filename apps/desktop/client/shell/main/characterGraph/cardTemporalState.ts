import { canonicalSourceRefJson, estimateTextTokens } from '@closure/shared-contracts';
import type {
  CardTemporalScope,
  CardTemporalStateRequest,
  CardTemporalStateResult,
} from '@closure/shared-contracts';
import type { GraphEvidence } from '@closure/shared-contracts/contracts/character-graph';
import { getDb } from '@closure/storage-engine/db';
import { readQualifiedActualWorld } from './qualifiedActualWorldRead';
import type { CharacterGraphContext, GraphWorkBudget } from './context';
import { graphContextKey } from './context';
import { graphSourceRevision, type createCharacterGraphNavigation } from './navigation';
import type { CharacterGraphNativeHost } from './producer';

/** Same selected native read and actual-state consumer as query_world_state.
 * The card-to-subject bridge is independent of relationship graph admission. */
export async function readCardTemporalState(
  current: CharacterGraphContext,
  request: CardTemporalStateRequest,
  readActualTimes: CharacterGraphNativeHost['readActualTimes'],
  navigation: ReturnType<typeof createCharacterGraphNavigation>,
): Promise<{
  result: CardTemporalStateResult;
  assertCurrent(): void;
}> {
  const { scope, work } = current;
  const actualScope: CardTemporalScope = {
    workId: scope.context.workId,
    h: scope.context.h,
    t: scope.context.t,
    pov: scope.context.pov,
  };
  const base = {
    requestId: request.requestId,
    context: { ...current.context },
    scope: actualScope,
  };
  const unavailable = async (
    reason: string,
    assertProducerCurrent = () => scope.assertSourcesCurrent(),
  ) => {
    await current.assertCurrent();
    return {
      result: { ...base, status: 'unavailable' as const, reason, work: { ...work.work } },
      assertCurrent: assertProducerCurrent,
    };
  };
  if (scope.context.t.kind !== 'actual-ordinal-bound') return unavailable('actual-time-required');
  if (!readActualTimes) return unavailable('actual-time-native-publisher-unavailable');
  const cards = current.cards.filter((card) => card.id === request.cardId);
  if (cards.length !== 1) return unavailable('card-identity-unavailable');
  const card = cards[0]!;
  // A declared stable subject ID may supply the bridge only when it does not
  // disagree with an existing card link. Names are never identity evidence.
  const sql = `SELECT id,type,source_card_id AS sourceCardId FROM closure_world_subject
    WHERE project_id=? AND (source_card_id=? OR id=?) ORDER BY id LIMIT 3`;
  const bindings = [current.context.projectId, card.id, card.identity?.subjectId ?? ''];
  const subjects = work.read(() =>
    getDb()
      .prepare(sql)
      .all(...bindings),
  ) as Array<{ id: string; type: string; sourceCardId: string | null }>;
  scope.pinWorldSelection(sql, bindings, subjects);
  const subject = subjects.length === 1 ? subjects[0] : undefined;
  if (
    !subject ||
    subject.type !== card.type ||
    (subject.sourceCardId !== null && subject.sourceCardId !== card.id) ||
    (card.identity?.subjectId !== undefined && card.identity.subjectId !== subject.id)
  )
    return unavailable('card-subject-identity-unavailable');
  const readAt = async (opened: CharacterGraphContext, meter: GraphWorkBudget) => {
    const actualTime = await readActualTimes(opened, meter);
    return readQualifiedActualWorld(
      opened.host,
      opened.scope,
      { subjectIds: [subject.id] },
      { work: meter, actualTime, maxPatches: request.budget.maxAssertions },
    );
  };
  const read = await readAt(current, work);
  const history = read.assertions;
  if (!history.length) {
    return unavailable('qualified-card-state-unavailable', read.assertCurrent);
  }
  const gaps = [
    ...new Set([
      ...read.narrativeState.gaps,
      ...Object.keys(read.qualified.diagnostics.exclusions).filter(
        (reason) => reason !== 'event-outside-published-h',
      ),
    ]),
  ];
  if (read.qualified.truncated) gaps.push('card-history-truncated');
  // A cap can omit a later remove or replacement. Retained records remain
  // inspectable evidence, but cannot establish the current folded fields.
  const fields = read.qualified.truncated ? [] : read.narrativeState.fields;
  if (fields.some((field) => field.conflicts.length || field.issueCount))
    gaps.push('card-state-conflict-or-reduce-issue');
  const counterIds = new Set(history.flatMap((row) => [...row.contradicts]));
  for (const field of fields) for (const row of field.conflicts) counterIds.add(row.id);
  const evidence: Array<{ assertionId: string; evidence: GraphEvidence }> = [];
  for (const assertion of history) {
    work.charge('sourceReads');
    const source = assertion.evidence.sourceRef;
    const role =
      assertion.patch.op === 'remove' ||
      counterIds.has(assertion.id) ||
      counterIds.has(assertion.patch.id)
        ? ('counterevidence' as const)
        : ('support' as const);
    const item = { id: assertion.id, role };
    const projected: GraphEvidence =
      source.domain === 'chapter-file' && scope.context.pov.kind !== 'character'
        ? await navigation.issueEvidence(
            current,
            source,
            item,
            read.assertCurrent,
            async (reopened) => (await readAt(reopened, reopened.work)).assertCurrent,
          )
        : {
            ...item,
            sourceRef: canonicalSourceRefJson(source),
            sourceRevision: graphSourceRevision(source),
            qualificationKey: graphContextKey(current.context),
            status: 'current',
            reason: 'qualified-span-navigation-unavailable',
          };
    evidence.push({ assertionId: assertion.id, evidence: projected });
  }
  if (evidence.some((item) => !item.evidence.navigationRef))
    gaps.push('qualified-span-navigation-unavailable');
  await current.assertCurrent();
  read.assertCurrent();
  work.signal.throwIfAborted();
  const result: CardTemporalStateResult = {
    ...base,
    status:
      gaps.length || read.qualified.completeness !== 'qualified-sources' ? 'partial' : 'available',
    identity: {
      cardId: card.id,
      cardType: card.type,
      subjectId: subject.id,
      subjectType: subject.type,
    },
    fields,
    history,
    evidenceOnly: read.narrativeState.evidenceOnly,
    evidence,
    gaps,
    truncated: read.qualified.truncated,
    work: { ...work.work },
  };
  return estimateTextTokens(JSON.stringify(result)) <= request.budget.maxTokens
    ? { result, assertCurrent: read.assertCurrent }
    : unavailable('card-response-budget', read.assertCurrent);
}
