import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildNativeReadContext,
  type Json,
  type NativeDialoguePorts,
  type PiNativeChapterSourceReceipt,
  type PiNativeOperationRef,
  type PiNativeResearchManifestProjection,
  type PiNativeResearchModelInput,
  type ResearchBrief,
  type VerificationVerdict,
} from '@closure/shared-contracts';
import {
  createWriterNode,
  WRITER_READONLY_TOOL_IDS,
  type ArchivedResearchBrief,
  type WriterArchiveIo,
  type WriterVerificationOutcome,
  type WriterVerifier,
} from './nativeWriterFixture';
import {
  createNativeChapterOperation,
  currentNativeChapterOperation,
  NATIVE_CHAPTER_OPERATION,
  runWithNativeChapterOperation,
} from '../src/nodes/native-chapter-operation';
import { currentResearchArchiveAttempt } from '../src/nodes/research-archive-dependencies';
import {
  createNativeChapterSourceValidator,
  nativeChapterCreativeMutations,
} from '../../client/shell/main/runtime/nativeChapterSourceReceipt';
import { closeDb } from '../../client/shell/main/db/index';
import type { RunSnapshot } from '../src/contracts/run';
import { createResearchVerifier } from './nativeVerifierFixture';
import { scriptedNativeLoop } from './scriptedNativeFixtures';
import type { GenerateFn } from '../src/nodes/llm-node';

afterAll(closeDb);
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const brief: ResearchBrief = {
  plan: 'current qualified plan',
  entries: [],
  issues: [],
  execution_plan: [],
  deviations: [],
};
const writerReadonlyIds: ReadonlySet<string> = new Set(WRITER_READONLY_TOOL_IDS);
const draft = { title: 'title', text: 'body', wordCount: 1, chapterId: 'target' };
function generator(reuse = false, tool?: string) {
  const generate = vi.fn<GenerateFn>();
  if (tool)
    generate.mockResolvedValueOnce({
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'read', name: tool, arguments: '{}' }],
    });
  if (!reuse)
    generate.mockResolvedValueOnce({
      finishReason: 'stop',
      content: JSON.stringify(brief) + '\n<RESEARCH_BRIEF_READY>',
    });
  return generate
    .mockResolvedValueOnce({
      finishReason: 'stop',
      content: JSON.stringify(draft) + '\n<DRAFT_READY>',
    })
    .mockResolvedValueOnce({
      finishReason: 'stop',
      content:
        JSON.stringify({ synopsis: 'summary', present: [], mentioned: [] }) +
        '\n<CAST_DECLARATION_READY>',
    });
}
async function fixture() {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'writer-archive-proof-'));
  const project = {
    meta: { version: 1, theme: 'theme' },
    world_setting: { premise: 'original' },
    field_metadata: { world_setting: { version: 1, locked: false } },
  };
  writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(project));
  mkdirSync(path.join(projectPath, 'chapters'));
  writeFileSync(path.join(projectPath, 'chapters/prior.md'), 'actual consumed source');
  const priorPath = path.join(projectPath, 'chapters/prior.md');
  const projectYamlPath = path.join(projectPath, 'project.yaml');
  const fileSha = (p: string) =>
    existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : undefined;
  const currentBasis = () => ({
    version: 1 as const,
    project: JSON.parse(readFileSync(projectYamlPath, 'utf8')) as typeof project,
    style: { state: 'absent' as const },
    world: { state: 'absent' as const },
    priorChapters: existsSync(priorPath)
      ? [{ chapterId: 'prior', relativePath: 'chapters/prior.md', sha256: fileSha(priorPath)! }]
      : [],
  });
  const basis = currentBasis();
  const original = { projectPath, sessionId: 'parent', originalRequestId: 'original' };
  const resolution = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    projectPath,
    sessionId: 'parent',
    workId: 'work',
    originalRequestId: 'original',
    targetEpisodeId: 'target',
    episodeOutlines: [
      { id: 'prior', index: 0 },
      { id: 'target', index: 1 },
    ],
    novelChapters: [],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: 'q', answerEntryId: 'a' },
    hash,
  });
  if (!resolution.ok) throw new Error(resolution.reason);
  const context = {
    ...resolution.context,
    binding: {
      originalBindingHash: hash(original),
      inputEntryId: 'input',
      inputSha256: hash('input'),
      sourceWitnessSha256: hash(basis),
      question: {
        projectPath,
        sessionId: 'parent',
        conversationId: '1',
        entryId: 'q',
        questionId: 'question',
        sha256: hash('question'),
      },
      answerEntryId: 'a',
    },
  };
  let archivedRevoked = false;
  const abort = new AbortController();
  let onReceipt: (() => void | Promise<void>) | undefined;
  let activeOperation: ReturnType<typeof createNativeChapterOperation> | undefined;
  const receipts: PiNativeChapterSourceReceipt[] = [];
  const guard = await createNativeChapterSourceValidator({
    projectPath,
    basis,
    readReceipts: async () => receipts,
  });
  const defaultVerdict: VerificationVerdict = {
    checklist: {
      entities_checked: true,
      sources_grounded: true,
      gaps_cleared: true,
      contradictions_zero: true,
    },
    pass: true,
    gaps: [],
    suggestions: [],
    archive_issues: [],
  };
  const manifests = new Map<
    string,
    {
      projection: Omit<PiNativeResearchManifestProjection, 'assertCurrent'>;
      priorSha?: string;
      projectSha?: string;
      receiptCount: number;
      contextSha: string;
    }
  >();
  let activeRecords: PiNativeResearchModelInput[] = [];
  let activePrepared: PiNativeResearchManifestProjection['prepared'] = [];
  let activeRunFailedClosure = false;
  const operands = {
    version: 1 as const,
    target: {
      provider: 'mock',
      protocol: 'openai-compatible' as const,
      endpoint: 'http://mock.invalid',
      modelId: 'm',
    },
    generation: {},
    tools: [],
  };
  const locatorFor = (phaseId: string) => ({
    operation: original,
    phaseOperation: { ...original, originalRequestId: phaseId },
  });
  const captureManifest = {
    run: async <T>(exec: () => Promise<T>) => exec(),
    reset: () => {
      activeRecords = [];
      activePrepared = [];
      activeRunFailedClosure = false;
    },
    prepareModelOperands: async () => ({ operands, assertCurrent: () => {} }),
    resumeResearch: () => {},
    query: async <T>(_toolId: string, _params: unknown, exec: () => Promise<T>) => exec(),
    prepare: async <T>(input: unknown, exec: () => Promise<T>) => {
      const res = await exec();
      const { brief: _b, ...rest } = input as Record<string, Json>;
      activePrepared.push({
        input: rest as Json,
        result: res as Json,
        directReads: [],
        inputEntryId: 99,
      });
      return res;
    },
    bindPreparedPrefix: () => {},
    sealResearch: async (sealedBrief: ResearchBrief) => {
      if (activeRunFailedClosure)
        throw new Error('research-archive-dependency-closure-unavailable');
      const loc = locatorFor(`research-${manifests.size + 1}`);
      manifests.set(hash(loc), {
        projection: {
          brief: structuredClone(sealedBrief),
          locator: loc,
          context: structuredClone(context),
          disposition: { coverage: 'research-only' },
          dependencies: [],
          prepared: structuredClone(activePrepared),
          modelInputs: structuredClone(activeRecords),
        },
        priorSha: fileSha(priorPath),
        projectSha: fileSha(projectYamlPath),
        receiptCount: receipts.length,
        contextSha: context.contextSha256,
      });
      return loc;
    },
    sealVerification: async (outcome: {
      kind: 'pass' | 'gaps' | 'escalate';
      degraded?: boolean;
      verdict?: VerificationVerdict;
    }) => {
      if (activeRunFailedClosure)
        throw new Error('research-archive-dependency-closure-unavailable');
      const loc = locatorFor(`verify-${manifests.size + 1}`);
      manifests.set(hash(loc), {
        projection: {
          brief: structuredClone(brief),
          locator: loc,
          context: structuredClone(context),
          disposition: outcome.degraded
            ? { coverage: 'research-only' }
            : {
                coverage: 'verified',
                outcome: outcome.kind,
                verdict: outcome.verdict ?? defaultVerdict,
              },
          dependencies: [],
          prepared: structuredClone(activePrepared),
          modelInputs: structuredClone(activeRecords),
        },
        priorSha: fileSha(priorPath),
        projectSha: fileSha(projectYamlPath),
        receiptCount: receipts.length,
        contextSha: context.contextSha256,
      });
      return loc;
    },
  };
  const ports = {
    readNativeOperation: async () => original,
    readNativeOperationSourceReceipts: async () => {
      await onReceipt?.();
      return receipts;
    },
    readNativeReadContext: async () => ({ status: 'qualified', context }),
    createNativeChapterSourceValidator: async (input: { basis?: typeof basis }) =>
      input.basis
        ? createNativeChapterSourceValidator({
            projectPath,
            basis: input.basis,
            readReceipts: async () => [],
          })
        : createNativeChapterSourceValidator({
            projectPath,
            operation: original,
            readOriginalSourceRevisions: async () => guard.sourceRevisions,
            readReceipts: async () => receipts,
          }),
    captureNativeResearchManifest: () => captureManifest,
    readNativeResearchManifest: async (loc: {
      operation: PiNativeOperationRef;
      phaseOperation: PiNativeOperationRef;
    }) => {
      await onReceipt?.();
      const found = manifests.get(hash(loc));
      if (!found) throw new Error('manifest-not-found');
      const assertCurrent = () => {
        if (archivedRevoked) throw new Error('research-archive-host-revoked');
        if (fileSha(priorPath) !== found.priorSha || fileSha(projectYamlPath) !== found.projectSha)
          throw new Error('research-archive-source-changed');
        if (receipts.length !== found.receiptCount)
          throw new Error('research-archive-source-mutated');
        if (context.contextSha256 !== found.contextSha)
          throw new Error('research-archive-scope-changed');
        if (found.projection.brief.entries.some((e) => e.kind === 'craft' || e.kind === 'summary'))
          throw new Error('research-archive-dependency-closure-unavailable');
      };
      return { ...structuredClone(found.projection), assertCurrent };
    },
  } as unknown as NativeDialoguePorts;
  let stored: ArchivedResearchBrief | undefined;
  const archiveIo: WriterArchiveIo = {
    read: async () => stored ?? null,
    write: async (_path, value) => {
      stored = structuredClone(value);
    },
  };
  const makeVerifier = (
    verdict: VerificationVerdict = defaultVerdict,
    opts?: { degraded?: boolean },
  ): WriterVerifier => {
    const v: WriterVerifier = async (verifyInput) => {
      if (opts?.degraded) {
        const degradedOutcome: WriterVerificationOutcome = { kind: 'pass', degraded: true };
        await currentNativeChapterOperation()?.completeResearchArchiveVerification(degradedOutcome);
        return degradedOutcome;
      }
      await currentNativeChapterOperation()?.prepareResearchArchiveAmmo(verifyInput, async () => ({
        intervals: [],
        stagnantArcs: [],
        degradedReasons: [],
      }));
      activeRecords.push({
        phaseOperation: {
          ...original,
          originalRequestId: `verify-phase-${activeRecords.length + 1}`,
        },
        invocationKey: `vk-${activeRecords.length + 1}`,
        purpose: 'verification',
        userContent: 'verify-user',
        systems: [
          {
            role: 'system',
            content: '',
            sections: { instructions: '<instructions>\nverify-sys\n</instructions>' },
          },
        ],
        model: {},
        controls: {},
        physicalOperands: [operands],
        inputEntryId: 99,
        answerText: JSON.stringify(verdict) + '\n<VERIFICATION_VERDICT_READY>',
      });
      const passOutcome: WriterVerificationOutcome = { kind: 'pass', verdict };
      await currentNativeChapterOperation()?.completeResearchArchiveVerification(passOutcome);
      return passOutcome;
    };
    if (!opts?.degraded) {
      v.prepareArchiveReuse = async (verifyInput, beforeAmmo) => {
        await beforeAmmo({ systemPrompt: 'verify-sys', tools: [] });
        const ammo = await currentNativeChapterOperation()!.prepareResearchArchiveAmmo(
          verifyInput,
          async () => ({ intervals: [], stagnantArcs: [], degradedReasons: [] }),
        );
        return { systemPrompt: 'verify-sys', userContent: 'verify-user', preparedResult: ammo };
      };
    }
    return v;
  };
  async function run(generate = generator(), verifier: WriterVerifier = makeVerifier()) {
    const liveBasis = currentBasis();
    const artifacts: Record<string, unknown> = {
      chapter_brief: { goal: 'write target' },
      chapter_brief_input: { episodeId: 'target' },
      settings_context: 'original',
      scene_graph: { nodes: [] },
      read_context: { context },
      [NATIVE_CHAPTER_OPERATION]: {
        source: 'chapter-chain',
        invocationKey: 'chapter:parent:leaf:m0:0:c0',
        attempt: 1,
        operation: original,
        local: true,
      },
    };
    const op = createNativeChapterOperation({
      ports,
      projectPath,
      parentSessionId: 'parent',
      artifacts,
      resuming: false,
      control: {
        original: {
          ...original,
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'm0',
            callId: 'c0',
            callIndex: 0,
            toolName: 'write_chapter',
          },
        },
        readContext: context,
        basis: liveBasis,
        abort: abort.signal,
      },
    });
    const origUnqualified = op.recordUnqualifiedResearchArchiveInput.bind(op);
    op.recordUnqualifiedResearchArchiveInput = () => {
      activeRunFailedClosure = true;
      origUnqualified();
    };
    const origObserve = op.observeResearchArchiveTool.bind(op);
    op.observeResearchArchiveTool = (toolId, params) => {
      if (!writerReadonlyIds.has(toolId)) activeRunFailedClosure = true;
      origObserve(toolId, params);
    };
    activeOperation = op;
    const baseLoop = scriptedNativeLoop(generate, projectPath, abort.signal);
    const capturingLoop: typeof baseLoop = async (loopCreateArgs) => {
      const inner = await baseLoop(loopCreateArgs);
      let first = true;
      return {
        loop: (args) => {
          const runTurn = inner.loop(args);
          return async (turnInput) => {
            const attempt = currentResearchArchiveAttempt();
            const userContent = first
              ? `${args.stablePrefix.map((m) => m.content).join('\n\n')}\n\n${turnInput.userPrompt}`
              : turnInput.userPrompt;
            first = false;
            const res = await runTurn(turnInput);
            if (args.role === 'writer-selfcheck') {
              activeRecords.push({
                phaseOperation: {
                  ...original,
                  originalRequestId: `phase-${activeRecords.length + 1}`,
                },
                invocationKey: `k-${activeRecords.length + 1}`,
                purpose: attempt?.purpose ?? 'research',
                userContent,
                systems: [
                  {
                    role: 'system',
                    content: '',
                    sections: {
                      instructions: `<instructions>\n${args.systemPrompt}\n</instructions>`,
                    },
                  },
                ],
                model: {},
                controls: {},
                physicalOperands: [operands],
                ...(attempt ? { attempt: structuredClone(attempt) } : {}),
                inputEntryId: activeRecords.length + 1,
                answerText: res.content,
              });
            }
            return res;
          };
        },
      };
    };
    const snapshot: RunSnapshot = {
      runId: 'run',
      projectPath,
      status: 'running',
      currentNodeId: null,
      completedNodes: [],
      pendingNodes: [],
      artifacts,
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };
    const node = createWriterNode({
      generate,
      archiveIo,
      verifier,
      signal: abort.signal,
      createNativeLoop: capturingLoop,
      resolveTool: (id) =>
        writerReadonlyIds.has(id)
          ? {
              id,
              description: id,
              parameters: z.object({}),
              execute: async () => ({ title: id, output: '' }),
            }
          : undefined,
    });
    const result = await runWithNativeChapterOperation(op, () =>
      node.run({ run: snapshot, requirement: '' }),
    );
    return { result, artifacts: snapshot.artifacts, generate };
  }
  return {
    projectPath,
    project,
    run,
    makeVerifier,
    cancel: () => abort.abort(),
    cancelOperation: () => activeOperation!.cancel('archive cancellation'),
    onReceipt: (hook: () => void | Promise<void>) => {
      onReceipt = hook;
    },
    stored: () => stored,
    setStored: (value: ArchivedResearchBrief) => {
      stored = value;
    },
    revoke: () => {
      archivedRevoked = true;
    },
    tamperManifestBrief: (nextBrief: ResearchBrief) => {
      for (const entry of manifests.values()) entry.projection.brief = structuredClone(nextBrief);
    },
    changeScope: () => {
      context.contextSha256 = hash({ context, selection: 'changed-read-scope' });
    },
    ownMutation: () => {
      const next = structuredClone(project);
      next.world_setting.premise = 'lawful own change';
      next.field_metadata.world_setting.version++;
      receipts.push({
        kind: 'native-chapter-source-mutation',
        version: 1,
        operation: original,
        occurrenceKey: 'own',
        toolId: 'story_sync_apply',
        paramsHash: hash('params'),
        manifestRevision: 'frozen',
        mutation: nativeChapterCreativeMutations('world_setting', project, next),
      });
      writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(next));
    },
  };
}
it('Q7 actual original source closure permits unchanged reuse and ignores an unconsumed chapter', async () => {
  const f = await fixture();
  await f.run();
  expect(f.stored()?.source?.operation.originalRequestId).toBe('original');
  writeFileSync(path.join(f.projectPath, 'chapters/unconsumed.md'), 'unrelated edit');
  const second = await f.run(generator(true));
  expect(second.artifacts.research_brief).toMatchObject({ reused: true, verified: true });
  expect(second.generate).toHaveBeenCalledTimes(2);
});
it('Q7 actual global/derived tool reads cannot be hidden by an empty prose dependency list', async () => {
  const f = await fixture();
  const first = await f.run(generator(false, 'query_craft'));
  expect(f.stored()?.source).toBeUndefined();
  expect(first.artifacts.research_archive_qualification).toMatchObject({
    status: 'unverified',
    tools: ['query_craft'],
  });
  const second = await f.run();
  expect(second.artifacts.research_brief).not.toMatchObject({ reused: true });
  expect(second.generate).toHaveBeenCalledTimes(3);
});
it.each([
  'changed',
  'deleted',
  'foreign',
  'revoked',
  'legacy',
  'scope',
  'own-mutation',
  'craft',
  'summary',
] as const)('Q7 %s evidence cannot reuse serialized verified:true', async (kind) => {
  const f = await fixture();
  await f.run();
  const old = f.stored()!;
  if (kind === 'changed')
    writeFileSync(path.join(f.projectPath, 'chapters/prior.md'), 'changed actual bytes');
  if (kind === 'deleted')
    renameSync(
      path.join(f.projectPath, 'chapters/prior.md'),
      path.join(f.projectPath, 'chapters/prior.retained'),
    );
  if (kind === 'foreign')
    f.setStored({
      ...old,
      source: {
        ...old.source!,
        operation: { ...old.source!.operation, projectPath: path.join(f.projectPath, 'foreign') },
      },
    });
  if (kind === 'revoked') f.revoke();
  if (kind === 'scope') f.changeScope();
  if (kind === 'own-mutation') f.ownMutation();
  if (kind === 'craft' || kind === 'summary') {
    const unprovedBrief = {
      ...brief,
      entries: [
        {
          kind,
          ref: 'unproved-dependency',
          key_facts: [{ fact: 'old prose', source: 'unproved-source' }],
        },
      ],
    };
    f.setStored({ ...old, brief: unprovedBrief });
    f.tamperManifestBrief(unprovedBrief);
  }
  if (kind === 'legacy') {
    const { source: _source, ...legacy } = old;
    f.setStored(legacy);
  }
  const next = await f.run();
  expect(next.artifacts.research_brief).not.toMatchObject({ reused: true });
  expect(next.artifacts.research_archive_qualification).toMatchObject({
    status: 'unverified',
    recovery: 'fresh-readonly-research',
  });
  expect(next.generate).toHaveBeenCalledTimes(3);
});

it('qualified unchanged archive restores its actual verdict and archive issue projection without reverification', async () => {
  const f = await fixture();
  const verdict = {
    checklist: {
      entities_checked: true,
      sources_grounded: true,
      gaps_cleared: true,
      contradictions_zero: true,
    },
    pass: true,
    gaps: [],
    suggestions: [],
    archive_issues: [{ card_ref: 'card', problem: 'retained archive issue' }],
  };
  await f.run(generator(), f.makeVerifier(verdict));
  const verify = vi.fn(f.makeVerifier(verdict));
  (verify as WriterVerifier).prepareArchiveReuse = f.makeVerifier(verdict).prepareArchiveReuse;
  const second = await f.run(generator(true), verify);
  expect(second.artifacts.research_brief).toMatchObject({ reused: true, verified: true, verdict });
  expect(second.generate).toHaveBeenCalledTimes(2);
  expect(verify).not.toHaveBeenCalled();
  const { summarizeRunSnapshot } = await import('../src/runtime/chainRunner');
  const summary = summarizeRunSnapshot({
    runId: 'run',
    projectPath: f.projectPath,
    status: 'running',
    currentNodeId: null,
    completedNodes: [],
    pendingNodes: [],
    artifacts: second.artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  });
  expect(summary.archiveIssues).toEqual(verdict.archive_issues);
});
it('qualified degraded archive reuses research but rechecks permission and clears degradation after real pass', async () => {
  const f = await fixture();
  await f.run(generator(), f.makeVerifier(undefined, { degraded: true }));
  const realPass = f.makeVerifier();
  const verify = vi.fn(realPass);
  (verify as WriterVerifier).prepareArchiveReuse = realPass.prepareArchiveReuse;
  const second = await f.run(generator(true), verify);
  expect(second.generate).toHaveBeenCalledTimes(2);
  expect(verify).toHaveBeenCalledOnce();
  expect(second.artifacts.research_brief).toMatchObject({ reused: true, verified: true });
  expect(f.stored()).toMatchObject({ verified: true });
  expect(f.stored()?.verifyDegraded).toBeUndefined();
});

it.each([
  'query_chapter_summary',
  'query_arc_summary',
  'query_story',
  'query_relations',
  'get_entry',
  'query_mentions',
])(
  'Q7 %s still refuses absent actual transitive producer proof even when prose omits the read',
  async (tool) => {
    const f = await fixture();
    await f.run(generator(false, tool));
    expect(f.stored()?.source).toBeUndefined();
    const second = await f.run();
    expect(second.artifacts.research_brief).not.toMatchObject({ reused: true });
  },
);
it('Q7 serialized v1 source locator cannot masquerade as a complete v2 dependency capture', async () => {
  const f = await fixture();
  await f.run();
  const stored = f.stored()!;
  f.setStored({
    ...stored,
    source: { ...stored.source!, version: 1 } as unknown as ArchivedResearchBrief['source'],
  });
  const next = await f.run();
  expect(next.artifacts.research_brief).not.toMatchObject({ reused: true });
});

it('Q7 cancellation during archive receipt requalification cannot restore the old answer or start fresh research', async () => {
  const f = await fixture();
  await f.run();
  f.onReceipt(f.cancel);
  const next = generator();
  await expect(f.run(next)).rejects.toMatchObject({ name: 'AbortError' });
  expect(next).not.toHaveBeenCalled();
});
it('Q7 revoked current read scope after archived receipt await refuses reuse', async () => {
  const f = await fixture();
  await f.run();
  f.onReceipt(f.revoke);
  const next = await f.run();
  expect(next.artifacts.research_brief).not.toMatchObject({ reused: true });
  expect(next.artifacts.research_archive_qualification).toMatchObject({ status: 'unverified' });
});

it('Q7 direct native operation cancellation during receipt await cannot restore archive authority', async () => {
  const f = await fixture();
  await f.run();
  f.onReceipt(f.cancelOperation);
  const next = generator();
  await expect(f.run(next)).rejects.toMatchObject({ name: 'AbortError' });
  expect(next).not.toHaveBeenCalled();
});
it('Q7 verifier-only derived reads remain dependencies even when writer prose and writer tool list omit them', async () => {
  const f = await fixture();
  const verdict = {
    checklist: {
      entities_checked: true,
      sources_grounded: true,
      gaps_cleared: true,
      contradictions_zero: true,
    },
    pass: true,
    gaps: [],
    suggestions: [],
    archive_issues: [],
  };
  const generate = vi
    .fn<GenerateFn>()
    .mockResolvedValueOnce({
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'verifier-summary', name: 'query_chapter_summary', arguments: '{}' }],
    })
    .mockResolvedValueOnce({
      content: JSON.stringify(verdict) + '\n<VERIFICATION_VERDICT_READY>',
      finishReason: 'stop',
    });
  const verifier = createResearchVerifier({
    generate,
    projectPath: f.projectPath,
    fetchAmmo: async () => ({ intervals: [], stagnantArcs: [], degradedReasons: [] }),
    resolveTool: (id) =>
      writerReadonlyIds.has(id)
        ? {
            id,
            description: id,
            parameters: z.object({}),
            execute: async () => ({ title: id, output: '' }),
          }
        : undefined,
  });
  await f.run(generator(), verifier);
  expect(generate).toHaveBeenCalledTimes(2);
  // Verifier-only unproved derived read cannot seal permanent verified permission (falls back to research-only, verified=false).
  expect(f.stored()?.verified).toBe(false);
  expect(f.stored()?.source?.disposition).toEqual({ coverage: 'research-only' });
});

it('Q7 returned material evidence is explicitly partial and cannot restore complete archive permission', async () => {
  const f = await fixture();
  await f.run();
  const stored = f.stored()!;
  const { manifest: _omitted, ...partialSource } = stored.source!;
  f.setStored({ ...stored, source: partialSource });
  const next = await f.run();
  expect(next.artifacts.research_brief).not.toMatchObject({ reused: true });
  expect(next.artifacts.research_archive_qualification).toMatchObject({
    status: 'unverified',
    reason: 'research-archive-native-manifest-unavailable',
  });
});

it('Q7 verifier prepared ammo without source closure cannot become permanent archive permission', async () => {
  const f = await fixture();
  const verdict = {
    checklist: {
      entities_checked: true,
      sources_grounded: true,
      gaps_cleared: true,
      contradictions_zero: true,
    },
    pass: true,
    gaps: [],
    suggestions: [],
    archive_issues: [],
  };
  const generate = vi.fn<GenerateFn>().mockResolvedValue({
    content: JSON.stringify(verdict) + '\n<VERIFICATION_VERDICT_READY>',
    finishReason: 'stop',
  });
  const verifier = createResearchVerifier({
    generate,
    projectPath: f.projectPath,
    fetchAmmo: async () => ({ intervals: [], stagnantArcs: [], degradedReasons: [] }),
    resolveTool: (id) =>
      writerReadonlyIds.has(id)
        ? {
            id,
            description: id,
            parameters: z.object({}),
            execute: async () => ({ title: id, output: '' }),
          }
        : undefined,
  });
  await f.run(generator(), verifier);
  expect(f.stored()?.verified).toBe(false);
  expect(f.stored()?.source?.disposition).toEqual({ coverage: 'research-only' });
  expect(generate).toHaveBeenCalledOnce();
});
