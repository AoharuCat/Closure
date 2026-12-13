import { describe, expect, it } from 'vitest';
import type { ResearchBrief } from '@closure/shared-contracts';
import {
  archiveReadHash,
  createResearchArchiveDependencyCapture,
  linkResearchArchiveDispatchResult,
  researchArchiveDispatchSource,
} from '../src/nodes/research-archive-dependencies';
import type { ToolResult } from '../src/types';

// Domain bookkeeping only. No fabricated native receipts, completed deliveries,
// persisted completeness, or verification permission is established by these cases.
const brief: ResearchBrief = {
  entries: [],
  issues: [],
  execution_plan: [],
  deviations: [],
  plan: 'No prose citations.',
};
function produce(
  capture: ReturnType<typeof createResearchArchiveDependencyCapture>,
  toolId = 'query_arc',
  params = {},
) {
  let current = true;
  const proof = {
    version: 1 as const,
    toolId,
    recipe: 'domain-fixture',
    paramsSha256: archiveReadHash(params),
    basisSha256: archiveReadHash('fixture source'),
    responseSha256: archiveReadHash('actual result'),
  };
  const result: ToolResult = {
    title: toolId,
    output: 'actual result',
    metadata: { researchArchiveRead: proof },
  };
  capture.produce(
    { toolId, params, proof },
    () => {
      if (!current) throw new Error('actual-source-changed');
    },
    result,
  );
  return {
    result,
    change: () => {
      current = false;
    },
  };
}

describe('ACQ5 domain phase capture, pending native attestation', () => {
  it('keeps an opaque dispatch edge tied to its actual tool, parameters and unchanged source/result objects', () => {
    const source: ToolResult = {
      title: 'query_arc',
      output: 'actual returned output',
      metadata: { count: 1 },
    };
    const result = {
      output: source.output,
      metadata: { ...source.metadata, nativeLeafDisposition: { status: 'failed-no-effect' } },
    };
    linkResearchArchiveDispatchResult('query_arc', { view: 'ledger' }, source, result);
    expect(researchArchiveDispatchSource('query_arc', { view: 'ledger' }, result)).toBe(source);
    expect(() => researchArchiveDispatchSource('query_arc', { view: 'other' }, result)).toThrow(
      'research-archive-dependency-closure-unavailable',
    );
    expect(() =>
      researchArchiveDispatchSource('query_mentions', { view: 'ledger' }, result),
    ).toThrow('research-archive-dependency-closure-unavailable');
    expect(
      researchArchiveDispatchSource('query_arc', { view: 'ledger' }, structuredClone(result)),
    ).toBeUndefined();
    result.output = 'changed adapter output';
    expect(() => researchArchiveDispatchSource('query_arc', { view: 'ledger' }, result)).toThrow(
      'research-archive-dependency-closure-unavailable',
    );
    result.output = source.output;
    source.output = 'changed producer output';
    expect(() => researchArchiveDispatchSource('query_arc', { view: 'ledger' }, result)).toThrow(
      'research-archive-dependency-closure-unavailable',
    );
  });
  it('an actual registered chapter_read cannot disappear from an otherwise zero-read phase', () => {
    const capture = createResearchArchiveDependencyCapture();
    capture.begin();
    capture.beginPhase('research', {});
    capture.record([
      {
        id: 'actual-read',
        role: 'assistant',
        content: '',
        createdAt: 0,
        toolCalls: [{ id: 'read', name: 'chapter_read', arguments: '{"chapterId":"one"}' }],
      },
    ]);
    capture.completePhase(brief);
    expect(() => capture.domainCompletion('research')).toThrow(
      'research-archive-dependency-closure-unavailable',
    );
  });
  it('requires an explicit research begin and completion before exposing a zero-read domain result', () => {
    const capture = createResearchArchiveDependencyCapture();
    capture.begin();
    expect(capture.domainCompletion('research')).toBeUndefined();
    capture.beginPhase('research', { episodeId: 'ep' });
    expect(capture.domainCompletion('research')).toBeUndefined();
    capture.completePhase(brief);
    expect(capture.domainCompletion('research')).toMatchObject({
      phase: 'research',
      reads: [],
      output: brief,
    });
    expect(capture.domainCompletion('verification')).toBeUndefined();
  });
  it('observes a direct read before its await and preserves inputs absent from brief prose', () => {
    const capture = createResearchArchiveDependencyCapture();
    capture.begin();
    capture.beginPhase('research', {});
    const complete = capture.beginPreparedRead('query_arc', { arcRef: 'used' })!;
    expect(() => capture.snapshot()).toThrow('research-archive-dependency-closure-unavailable');
    const produced = produce(capture, 'query_arc', { arcRef: 'used' });
    complete(produced.result);
    capture.completePhase(brief);
    const closed = capture.domainCompletion('research')!;
    expect(closed.reads.map((read) => read.dependency.params)).toEqual([{ arcRef: 'used' }]);
    expect(closed.reads[0]!.result).toBe(produced.result);
    produced.change();
    expect(closed.assertCurrent).toThrow('actual-source-changed');
  });
  it('cannot close a pending read or repair a closed phase with its late result', () => {
    const capture = createResearchArchiveDependencyCapture();
    capture.begin();
    capture.beginPhase('research', {});
    const complete = capture.beginPreparedRead('query_arc', {})!;
    const produced = produce(capture);
    capture.completePhase(brief);
    expect(() => capture.domainCompletion('research')).toThrow(
      'research-archive-dependency-closure-unavailable',
    );
    expect(() => complete(produced.result)).toThrow(
      'research-archive-dependency-closure-unavailable',
    );
    expect(() => capture.domainCompletion('research')).toThrow(
      'research-archive-dependency-closure-unavailable',
    );
  });
  it('a late callback from an old capture cannot supply a new capture with an old result', () => {
    const capture = createResearchArchiveDependencyCapture();
    capture.begin();
    capture.beginPhase('research', {});
    const complete = capture.beginPreparedRead('query_arc', {})!;
    const produced = produce(capture);
    capture.begin();
    capture.beginPhase('research', {});
    capture.completePhase(brief);
    expect(() => complete(produced.result)).toThrow(
      'research-archive-dependency-closure-unavailable',
    );
    expect(capture.domainCompletion('research')!.reads).toEqual([]);
  });
  it('retains research separately when prepared ammo or verification cannot complete', () => {
    const capture = createResearchArchiveDependencyCapture();
    capture.begin();
    capture.beginPhase('research', {});
    capture.completePhase(brief);
    capture.beginPhase('verification', { brief });
    capture.beginPreparedAmmo({ episodeId: 'ep' });
    capture.completePhase({ kind: 'pass', degraded: true });
    expect(() => capture.domainCompletion('verification')).toThrow(
      'research-archive-dependency-closure-unavailable',
    );
    expect(capture.domainCompletion('research')!.output).toEqual(brief);
  });
  it('requires actual default ammo completion and clears an earlier verification on new research', () => {
    const capture = createResearchArchiveDependencyCapture();
    capture.begin();
    capture.beginPhase('research', {});
    capture.completePhase(brief);
    capture.beginPhase('verification', { brief });
    const completeAmmo = capture.beginPreparedAmmo({ episodeId: 'ep' })!;
    const completeRead = capture.beginPreparedRead('query_arc', {})!;
    const produced = produce(capture);
    completeRead(produced.result);
    const ammo = { intervals: [], stagnantArcs: [], degradedReasons: [] };
    completeAmmo(ammo);
    capture.completePhase({ kind: 'pass', degraded: true });
    const verification = capture.domainCompletion('verification')!;
    expect(verification).toMatchObject({
      phase: 'verification',
      output: { kind: 'pass', degraded: true },
      preparedAmmo: { result: ammo },
    });
    expect(verification.reads).toHaveLength(1);
    capture.beginPhase('research', {});
    expect(capture.domainCompletion('verification')).toBeUndefined();
  });
  it('binds the final returned metadata object and rejects mutation after production', () => {
    const capture = createResearchArchiveDependencyCapture();
    capture.begin();
    capture.beginPhase('research', {});
    const complete = capture.beginPreparedRead('query_arc', {})!;
    const produced = produce(capture);
    complete(produced.result);
    capture.completePhase(brief);
    produced.result.metadata!.detached = 'replacement';
    expect(() => capture.domainCompletion('research')).toThrow(
      'research-archive-dependency-closure-unavailable',
    );
  });
});
