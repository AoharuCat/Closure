import { disposeNativeAxisCompletionFixtures } from '../fixtures/nativeAxisCompletionFixture';
import { createPackageBAutomaticFixture } from '../fixtures/packageBAutomaticFixture';
import { afterEach, expect, it } from 'vitest';
import { publishWorldGenerationRequestSchema } from '@closure/shared-contracts';
import {
  parseNativeToolProducer,
  NATIVE_TOOL_PRODUCER_REVISION,
} from '../../main/runtime/piDurable/nativeOperationTool';
import { resolveReadCharacterSubject } from '@closure/storage-engine/db/retrievalIdentity';
import { getWorldSubject } from '../../main/db/worldStateRepository';
import { getDb } from '@closure/storage-engine/db';
import { readNativeSourceUpdateInTx } from '../../main/runtime/piDurable/sourceUpdateActions';
import { reconstructNativeSourceUpdateWorld } from '../../main/runtime/piDurable/sourceUpdateWorld';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';

afterEach(async () => {
  await disposeNativeAxisCompletionFixtures();
});
function acceptedPayload(f: Awaited<ReturnType<typeof createPackageBAutomaticFixture>>) {
  return f.withNativeDb((db) => {
    const row = db
      .prepare(
        "SELECT status,authority_json,evidence_json,result_json FROM closure_pi_occurrences WHERE tool_id='write_world_events'",
      )
      .get() as {
      status: string;
      authority_json: string;
      evidence_json: string;
      result_json: string;
    };
    expect(row.status).toBe('confirmed');
    expect(JSON.parse(row.evidence_json)).toMatchObject({
      kind: 'native-chapter-source-mutation',
      toolId: 'write_world_events',
    });
    expect(JSON.parse(row.result_json).metadata).toMatchObject({
      published: true,
      generationStatus: 'published',
      episodeId: 'episode-1',
    });
    const producer = parseNativeToolProducer(
      JSON.parse(row.authority_json).revisions[NATIVE_TOOL_PRODUCER_REVISION],
    );
    expect(producer.operation).toEqual(f.action.operation);
    expect(producer.role).toBe('source-update-world-generation');
    return publishWorldGenerationRequestSchema.parse(producer.params);
  });
}
it('NV1 publishes a genuine registered non-card cognition claim and calendarless source-supported actual tick', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, { calendarless: true });
  expect(f.completed.state).toBe('completed');
  expect(resolveReadCharacterSubject(f.projectId, 'card-mira')).toBe('character:mira-world');
  const annotations = acceptedPayload(f).sourceAnnotations!;
  expect(annotations.find((row) => row.cognition)?.cognition).toMatchObject({
    characterSubjectId: 'card-mira',
    claim: { subjectId: 'item:key-world', path: '/hidden', value: true },
  });
  expect(annotations.find((row) => row.promise)?.promise?.eventTime).toMatchObject({
    domain: { domainId: 'actual-clock' },
    value: { kind: 'exact', tick: '9007199254740993' },
  });
  expect(annotations.find((row) => row.promise)?.promise?.eventTime?.calendar).toBeUndefined();
  expect(JSON.stringify(annotations)).not.toContain('777');
});
it('NV1 refuses an unknown claim subject without borrowing card names or registering an annotation-only subject', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, { unknownClaim: true });
  expect(f.completed.state).toBe('recovery');
  expect(
    f.withNativeDb((db) =>
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM closure_pi_occurrences WHERE tool_id='write_world_events' AND status='confirmed'",
        )
        .get(),
    ),
  ).toEqual({ n: 0 });
});
it('NV1 accepts a non-card subject explicitly registered by the same genuine original world publication', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, { newClaimTarget: true });
  expect(f.completed.state).toBe('completed');
  expect(getWorldSubject(f.projectId, 'item:new-key')).toMatchObject({
    id: 'item:new-key',
    type: 'item',
  });
  expect(
    acceptedPayload(f).sourceAnnotations!.find((row) => row.cognition)?.cognition?.claim.subjectId,
  ).toBe('item:new-key');
});
it('NV1 refuses an unregistered time domain even when its quote and calendarless source locator are exact', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, {
    calendarless: true,
    foreignDomain: true,
  });
  expect(f.completed.state).toBe('recovery');
  expect(
    f.withNativeDb((db) =>
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM closure_pi_occurrences WHERE tool_id='write_world_events' AND status='confirmed'",
        )
        .get(),
    ),
  ).toEqual({ n: 0 });
});
it('NV1 keeps absent actual-time evidence unknown despite a registered author domain and precise author anchor value', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, {
    calendarless: true,
    omitEventTime: true,
  });
  expect(f.completed.state).toBe('completed');
  const annotations = acceptedPayload(f).sourceAnnotations!;
  expect(annotations.find((row) => row.promise)?.promise?.eventTime).toBeUndefined();
  expect(annotations.find((row) => row.cognition)?.cognition?.acquisition?.time).toBeUndefined();
  expect(annotations.find((row) => row.cognition)?.cognition?.disclosure?.time).toBeUndefined();
});

it('reconstructs the accepted original payload without treating current DB identities as original extraction input', async () => {
  const f = await createPackageBAutomaticFixture();
  expect(f.completed.state).toBe('completed');
  const payload = acceptedPayload(f);
  const original = withNativeReadonlySnapshot(f.root, (tx) =>
    readNativeSourceUpdateInTx(tx, {
      operation: f.action.operation,
      actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
    }),
  );
  const entries = payload.generation.recipe?.detail?.answerEntries;
  if (!Array.isArray(entries)) throw new Error('TEST actual accepted answer recipe missing');
  const answers = f.withNativeDb((db) =>
    entries.map((entry) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        typeof entry.stepId !== 'string' ||
        typeof entry.entryId !== 'string'
      )
        throw new Error('TEST actual answer locator invalid');
      const row = db
        .prepare('SELECT record FROM entries WHERE id=?')
        .get(Number(entry.entryId)) as { record: string };
      const saved = JSON.parse(row.record);
      const raw = saved.model[0].content.find(
        (part: { type: string }) => part.type === 'text',
      ).text;
      if (typeof raw !== 'string') throw new Error('TEST actual original answer text missing');
      return { stepId: entry.stepId, entryId: entry.entryId, raw };
    }),
  );
  expect(reconstructNativeSourceUpdateWorld(original.artifact, f.chapterId, answers)).toEqual(
    payload,
  );
  // Controlled negative in the private DB only. This may make a present-day
  // cognition consumer refuse the target; it must not rewrite A's old input.
  getDb()
    .prepare('DELETE FROM closure_world_subject WHERE project_id=? AND id=?')
    .run(f.projectId, 'item:key-world');
  expect(getWorldSubject(f.projectId, 'item:key-world')).toBeUndefined();
  expect(reconstructNativeSourceUpdateWorld(original.artifact, f.chapterId, answers)).toEqual(
    payload,
  );
});

it('binds legal maximum local IDs to stable bounded distinct axis and occurrence identities without truncating originals', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, { maxLocalIds: true });
  expect(f.completed.state).toBe('completed');
  const payload = acceptedPayload(f),
    annotations = payload.sourceAnnotations!;
  expect(annotations).toHaveLength(2);
  expect(new Set(annotations.map((row) => row.id)).size).toBe(2);
  for (const row of annotations) {
    expect(row.id).toMatch(/^annotation:[0-9a-f]{64}$/);
    expect(row.id.length).toBeLessThanOrEqual(256);
  }
  const occurrenceId = annotations.find((row) => row.promise)!.promise!.occurrenceId;
  expect(occurrenceId).toMatch(/^occurrence:[0-9a-f]{64}$/);
  expect(annotations.map((row) => row.id)).not.toContain(occurrenceId);
  const original = withNativeReadonlySnapshot(f.root, (tx) =>
    readNativeSourceUpdateInTx(tx, {
      operation: f.action.operation,
      actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
    }),
  );
  const entries = payload.generation.recipe?.detail?.answerEntries;
  if (!Array.isArray(entries)) throw new Error('TEST actual accepted answer recipe missing');
  const answers = f.withNativeDb((db) =>
    entries.map((entry) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        typeof entry.stepId !== 'string' ||
        typeof entry.entryId !== 'string'
      )
        throw new Error('TEST actual answer locator invalid');
      const row = db
        .prepare('SELECT record FROM entries WHERE id=?')
        .get(Number(entry.entryId)) as { record: string };
      const raw = JSON.parse(row.record).model[0].content.find(
        (part: { type: string }) => part.type === 'text',
      ).text;
      if (typeof raw !== 'string') throw new Error('TEST actual original answer text missing');
      return { stepId: entry.stepId, entryId: entry.entryId, raw };
    }),
  );
  const rawAnnotations = answers.flatMap(
    (answer) => JSON.parse(answer.raw).sourceAnnotations ?? [],
  );
  expect(rawAnnotations.map((row) => row.id)).toEqual(['x'.repeat(256), 'x'.repeat(256)]);
  expect(rawAnnotations.find((row) => row.promise).promise.occurrenceId).toBe('x'.repeat(256));
  expect(reconstructNativeSourceUpdateWorld(original.artifact, f.chapterId, answers)).toEqual(
    payload,
  );
});
