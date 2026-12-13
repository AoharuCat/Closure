import {
  createNativeAxisCompletionFixture,
  disposeNativeAxisCompletionFixtures,
} from '../fixtures/nativeAxisCompletionFixture';
import { withPackageBRegisteredStoryRead } from '../fixtures/packageBCaptureReadFixture';
import { createPackageBAutomaticFixture } from '../fixtures/packageBAutomaticFixture';
import { afterEach, expect, it } from 'vitest';
import { publishWorldGenerationRequestSchema } from '@closure/shared-contracts';
import {
  nativeSourceHash,
  parseNativeToolProducer,
  NATIVE_TOOL_PRODUCER_REVISION,
} from '../../main/runtime/piDurable/nativeOperationTool';

afterEach(async () => {
  await disposeNativeAxisCompletionFixtures();
});

it('runs a distinct registered Story tool through real handleToolExecute after its accepted author question and answer', async () => {
  const f = await createNativeAxisCompletionFixture();
  expect((await f.start()).state).toBe('completed');
  await f.host.close();
  const result = await withPackageBRegisteredStoryRead(
    f.root,
    'episode-1',
    { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    { query: 'Saved exact chapter prose', strategy: 'fts_only' },
  );
  expect(result.metadata?.ok, JSON.stringify(result)).toBe(true);
  expect(result.metadata?.readContext).toMatchObject({
    h: { kind: 'whole-book-author-plan' },
    pov: { kind: 'author' },
  });
  expect(result.metadata?.count).toBe(0); // fixture has saved prose, no fabricated retrieval index
  for (const privateKey of ['originalAnswers', 'packetHash', 'authority_json', 'originalRequestId'])
    expect(JSON.stringify(result)).not.toContain(privateKey);
});

it('publishes independent cognition acquisition and disclosure ordinal evidence from the actual new fixture action', async () => {
  const f = await createPackageBAutomaticFixture(true, undefined, {
    newClaimTarget: true,
    addTargetChapter: true,
    cognitionOrdinalTimes: true,
  });
  expect(f.completed.state, JSON.stringify(f.completed)).toBe('completed');
  expect(f.action.operation).not.toEqual(f.operation);
  expect(f.action.expectedPacketHash).not.toBe(f.prepared.packetHash);
  expect(f.prose).toContain('learned that the key was hidden at ordinal 5');
  expect(f.prose).toContain('disclosed that claim at ordinal 6');
  f.withNativeDb((db) => {
    const rows = db
      .prepare(
        "SELECT status,authority_json,evidence_json FROM closure_pi_occurrences WHERE tool_id='write_world_events' AND status='confirmed'",
      )
      .all() as { status: string; authority_json: string; evidence_json: string }[];
    const publications = rows
      .map((row) => ({
        row,
        producer: parseNativeToolProducer(
          JSON.parse(row.authority_json).revisions[NATIVE_TOOL_PRODUCER_REVISION],
        ),
      }))
      .filter(
        (value) =>
          nativeSourceHash(value.producer.operation) === nativeSourceHash(f.action.operation),
      );
    expect(publications).toHaveLength(1);
    const { row, producer } = publications[0],
      payload = publishWorldGenerationRequestSchema.parse(producer.params);
    expect(JSON.parse(row.evidence_json)).toMatchObject({
      kind: 'native-chapter-source-mutation',
      toolId: 'write_world_events',
      paramsHash: nativeSourceHash(payload),
    });
    expect(producer.sourceUpdateSource).toMatchObject({ packetHash: f.action.expectedPacketHash });
    const cognition = payload.sourceAnnotations!.find((annotation) => annotation.cognition)!
      .cognition!;
    expect(cognition.characterSubjectId).toBe('card-mira');
    expect(cognition.claim.subjectId).toBe('item:new-key');
    expect(cognition.acquisition?.time).toMatchObject({
      domain: f.ordinalDomain,
      original: { precision: 'ordinal' },
      value: { kind: 'exact', tick: '5' },
    });
    expect(cognition.disclosure?.time).toMatchObject({
      domain: f.ordinalDomain,
      original: { precision: 'ordinal' },
      value: { kind: 'exact', tick: '6' },
    });
    expect(cognition.acquisition?.source.span.bodyStart).not.toBe(
      cognition.disclosure?.source.span.bodyStart,
    );
    expect(
      payload.sourceAnnotations!.find((annotation) => annotation.promise)!.promise!.eventTime
        ?.value,
    ).toMatchObject({ kind: 'exact', tick: '9007199254740993' });
    expect(JSON.stringify(payload.sourceAnnotations)).not.toContain('777');
  });
});
