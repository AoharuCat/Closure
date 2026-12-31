import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import {
  promiseRegistrySchema,
  sceneGraphSchema,
  storyDecisionSchema,
  nativeReadContextSchema,
} from '@closure/shared-contracts';
import {
  chapterReviewContext,
  readChapterPromiseProgress,
} from '../../../../packages/shared-contracts/src/contracts/chapter-chain-artifacts';
import { createChapterChainNodes } from '../src/nodes/chapter-chain';
import { buildDraftWriterVars } from '../src/nodes/chapter-nodes';
import { formatCompactPromptKv } from '../src/utils/compactPromptKv';
import { runChain } from '../src/runtime/chainRunner';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { SessionState } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmBestEffort(root);
});

it.each([
  'textual',
  'missing',
  'changed-context',
  'actual-qualified',
  'actual-partial',
  'actual-mismatch',
] as const)('C-B actual assembled consumers retain %s source gaps through route', async (state) => {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'TEST-chapter-input-'));
  roots.push(projectPath);
  const session: SessionState = {
    id: 'TEST-consumer',
    agentName: 'chapter',
    projectPath,
    status: 'idle',
    messages: [],
    children: [],
    createdAt: 0,
    updatedAt: 0,
  };
  const sent: Array<{ system: string; prompt: string }> = [];
  const generate: GenerateFn = async (messages, system) => {
    sent.push({ system, prompt: messages.map((message) => message.content).join('\n') });
    const output = system.includes('路由判决')
      ? { decision: 'accept_as_truth', reason: 'Model claims success' }
      : system.includes('完整性审核')
        ? { findings: [], summary: 'Model claims no missing work', degraded: false }
        : { verdict: 'pass', summary: 'Complete draft read', dimensions: [], reasons: [] };
    return { content: JSON.stringify(output), finishReason: 'stop' };
  };
  const decision = (id: string, episode: string, status: 'open' | 'decided' | 'superseded') =>
    storyDecisionSchema.parse({
      id,
      summary: id,
      reason: `reason-${id}`,
      risk: 'Declared risk',
      source: 'user',
      status,
      relatedEpisodeId: episode,
      createdAt: '2026-11-03T00:00:00.000Z',
      ...(status === 'superseded' ? { supersededBy: 'current-decision' } : {}),
    });
  const actual = state.startsWith('actual-');
  const actualContext = nativeReadContextSchema.parse({
    version: 1,
    projectPath,
    sessionId: session.id,
    originalRequestId: 'TEST-original',
    workId: 'TEST-work',
    target: { episodeId: 'ep1', targetOrdinal: 0 },
    presentationOrder: { orderedEpisodeIds: ['ep1', 'future'], witnessSha256: 'b'.repeat(64) },
    h: { kind: 'whole-book-author-plan' },
    pov: { kind: 'author' },
    contextSha256: 'a'.repeat(64),
    provenance: { source: 'native-question', questionEntryId: 'q', answerEntryId: 'a' },
    t: {
      kind: 'actual-ordinal-bound',
      point: '9007199254740993',
      ordinalDomainRef: {
        workId: 'TEST-work',
        domainId: 'accepted-sequence',
        revision: '2',
        registrationSource: {
          work: { namespace: 'project', workId: 'TEST-work', registryId: '10001' },
          domain: 'project-document',
          sourceId: 'project.yaml',
          clock: 'project-document-version',
          revision: '7',
          contentHash: 'c'.repeat(64),
        },
      },
    },
  });
  const wire = {
    ok: true,
    projection: 'actual-progress',
    availability: 'available',
    captureId: 'TEST-actual-read',
    scope: {
      version: actualContext.version,
      workId: actualContext.workId,
      contextSha256: actualContext.contextSha256,
      h: actualContext.h,
      t: actualContext.t,
      pov: actualContext.pov,
      target: actualContext.target,
    },
    temporalMode: 'as-of-t',
    actualTimeSelection: state === 'actual-partial' ? 'partial' : 'qualified',
    entries: [
      {
        token: 'ACTUAL-OBSERVATION',
        history: ['TEST-plant', 'TEST-setback'],
        progress: { coverage: 'incomplete', fulfillment: 'unknown' },
      },
    ],
    basisRefs: [],
    latestAttempt: { status: 'partial' },
    gaps: ['actual-coverage-incomplete', 'semantic-unverified'],
    omittedEligible: state === 'actual-partial' ? 1 : 0,
    budget: { total_tokens: 4096, output_reserve: 512 },
  };
  const captured = readChapterPromiseProgress(wire, actualContext);
  const actualPromise =
    state === 'actual-mismatch'
      ? {
          ...captured,
          projection: {
            ...captured.projection,
            scope: { ...wire.scope, t: { ...actualContext.t, point: '9007199254740992' } },
          },
        }
      : captured;
  const initialArtifacts = {
    chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Keep the actual author plan' } },
    scene_graph: sceneGraphSchema.parse({ nodes: [] }),
    episode_outlines: [
      { id: 'ep1', index: 0, title: 'Current' },
      { id: 'future', index: 1, title: 'Unwritten future plan' },
    ],
    settings_context: 'Original project context',
    'draft.initial': {
      title: 'Complete draft',
      text: 'A complete current draft with its original author choice.',
    },
    promise_registry: promiseRegistrySchema.parse({
      promises: [{ id: 'p', title: 'Current promise', summary: 'Declared expectation' }],
      beats: [
        {
          id: 'old-beat',
          promiseId: 'p',
          sceneRef: 's1',
          episodeId: 'ep1',
          kind: 'payoff',
          grounding: 'Unverified old prose label',
        },
      ],
      arrangements: [{ id: 'chapter-only', promiseId: 'p', episodeId: 'ep1', kind: 'advance' }],
    }),
    story_decisions: [
      decision('current-decision', 'ep1', 'decided'),
      decision('old-decision', 'ep1', 'superseded'),
      decision('open-decision', 'ep1', 'open'),
      decision('foreign-decision', 'future', 'decided'),
    ],
    read_context: {
      context: actual
        ? actualContext
        : nativeReadContextSchema.parse({
            version: 1,
            projectPath,
            sessionId: session.id,
            originalRequestId: 'TEST-original',
            workId: 'TEST-work',
            target: { episodeId: 'ep1', targetOrdinal: 0 },
            presentationOrder: {
              orderedEpisodeIds: ['ep1', 'future'],
              witnessSha256: 'b'.repeat(64),
            },
            h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false },
            t: { kind: 'unknown', reason: 'textual-unverified' },
            pov: { kind: 'author' },
            contextSha256: 'a'.repeat(64),
            provenance: { source: 'native-question', questionEntryId: 'q', answerEntryId: 'a' },
          }),
    },
    ...(state === 'missing'
      ? {}
      : {
          chapter_actual_inputs: {
            version: 1,
            contextSha256: (state === 'changed-context' ? 'b' : 'a').repeat(64),
            promise: actual
              ? actualPromise
              : {
                  status: 'textual',
                  captureId: 'TEST-textual-read',
                  projection: { token: 'TEXTUAL-OBSERVATION', actualTimeSelection: 'unverified' },
                  gaps: ['actual-coverage-incomplete'],
                },
          },
        }),
  };
  // Real production assembly and runner; only model replies are controlled. No
  // native receipt, fulfillment or accepted source fact is supplied by this test.
  const selected = new Set([
    'brief-compiler-node',
    'multi-review-agent',
    'completeness-verify-node',
    'route-agent',
  ]);
  const chain = createChapterChainNodes(generate, undefined, session).filter((node) =>
    selected.has(node.id),
  );
  const snapshot = await runChain(
    { chain, initialArtifacts, requirement: 'ep1' },
    { generate, sessionContext: session, signal: new AbortController().signal },
  );
  expect(
    snapshot.artifacts.route_decision,
    JSON.stringify({ status: snapshot.status, errors: snapshot.errors }),
  ).toMatchObject({
    decision: 'accept_as_truth',
    completenessDegraded: true,
    inputGaps: expect.any(Array),
  });
  expect(snapshot.artifacts.completeness_verify_result).toMatchObject({
    findings: [],
    degraded: true,
  });
  expect(snapshot.artifacts.chapter_accept).toBeUndefined();
  expect(snapshot.artifacts.chapter_plan_inputs).toMatchObject({
    sceneTimes: [],
    promiseArrangements: [{ arrangement: { id: 'chapter-only' }, binding: 'chapter-only' }],
  });
  // Wave 19B parallel screenwriting-prose-auditor is a blind prose/plan auditor and does not receive story_decisions/compileReport.
  // Commit 65210147 refactored completeness-verify-node to a 0-LLM L1 light pulse sensor (so 2 source-aware LLM calls remain: multi-review + route).
  const sourceAwareSent = sent.filter(
    (input) => !input.system.includes('screenwriting-prose-auditor'),
  );
  expect(sourceAwareSent.length).toBeGreaterThanOrEqual(2);
  for (const sentInput of sourceAwareSent) {
    expect(sentInput.prompt).toContain('current-decision');
    expect(sentInput.prompt).toContain('old-decision');
    expect(sentInput.prompt).not.toContain('foreign-decision');
    expect(sentInput.prompt).toContain('compileReport');
    if (state === 'changed-context') expect(sentInput.prompt).not.toContain('TEXTUAL-OBSERVATION');
    if (state === 'actual-mismatch') expect(sentInput.prompt).not.toContain('ACTUAL-OBSERVATION');
    else if (actual) {
      expect(sentInput.prompt).toContain('ACTUAL-OBSERVATION');
      expect(sentInput.prompt).toContain('9007199254740993');
      expect(sentInput.prompt).toContain('TEST-setback');
      expect(sentInput.prompt).toContain('semantic-unverified');
    }
  }
  // Commit 65210147 refactored completeness-verify-node to a 0-LLM L1 pulse sensor (no LLM prompt sent);
  // verify written-chapter coverage gap in completeness_pulse_telemetry and author-plan origin in Reader-Audit.
  expect(snapshot.artifacts.completeness_pulse_telemetry).toMatchObject({
    writtenChapterCoverage: {
      reason: 'written-chapter-source-coverage-unavailable',
    },
  });
  const reader = sourceAwareSent.find((input) => !input.system.includes('路由判决'))!;
  expect(reader.prompt).toContain('origin: author-plan-reference');
  expect(reader.prompt).toContain(formatCompactPromptKv(snapshot.artifacts.writing_memory));
  expect(reader.prompt).toContain('未记录不等于不知道');
  const chapterTask = buildDraftWriterVars(snapshot).chapterTask;
  expect(chapterTask).toContain(
    formatCompactPromptKv({ writingMemory: snapshot.artifacts.writing_memory }),
  );
  expect(chapterTask).toContain('binding: chapter-only');
  const reviewCtx = chapterReviewContext(snapshot.artifacts);
  expect(reviewCtx.gaps.length).toBeGreaterThan(0);
  if (actual && state !== 'actual-mismatch') {
    expect(chapterTask).toContain('status: as-of-t');
    expect(reviewCtx.actualInputs.scope?.t).toEqual(actualContext.t);
    expect(chapterTask).toContain(formatCompactPromptKv(actualContext.t.point));
    expect(chapterTask).toContain('domainId: accepted-sequence');
    expect(chapterTask).not.toContain('promise-actual-time-unverified');
    if (state === 'actual-partial') {
      expect(chapterTask).toContain('promise-wire-range-incomplete');
      expect(chapterTask).toContain('promise-actual-time-selection-partial');
    }
  }
});
