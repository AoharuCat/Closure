import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { PiNativeResearchPhaseAttempt } from '@closure/shared-contracts';
import { canonicalJsonString } from '../gateway/canonical';
import type { SessionMessage, ToolResult } from '../types';
import type { ResearchBrief } from '@closure/shared-contracts';
import type { WriterVerificationOutcome } from './writer-node';
import type { VerifierAmmo } from './research-verifier';

import {
  UNIFIED_RETRIEVAL_TOOL_IDS,
  type ResearchArchiveDependency,
} from '@closure/shared-contracts';
import {
  researchArchiveReadProofSchema,
  researchArchiveDependencySchema,
} from '@closure/shared-contracts/server';
export { type ResearchArchiveDependency } from '@closure/shared-contracts';
export {
  researchArchiveReadProofSchema,
  researchArchiveDependencySchema,
} from '@closure/shared-contracts/server';
export const archiveReadHash = (value: unknown) =>
  createHash('sha256').update(canonicalJsonString(value)).digest('hex');
export const ARCHIVE_QUERY_TOOLS = new Set([
  'query_craft',
  'query_chapter_summary',
  'query_arc_summary',
  'query_story',
  'query_relations',
  'query_promise',
  'query_cognition_graph',
  'catalog_entries',
  'get_entry',
  'query_mentions',
  'query_arc',
  'query_world_state',
  'query_world_slice',
]);
export const UNIFIED_FACADE_TOOLS = new Set<string>(UNIFIED_RETRIEVAL_TOOL_IDS);
export const FACADE_COMPOSITE_ARCHIVE_RECIPE = 'unified-facade-composite:v1';
// Supplemental readonly tools (no archive producer proof required; must still respect read-context scope when applicable).
export const ARCHIVE_SUPPLEMENTAL_READONLY_TOOLS = new Set([
  'find_world_refs',
  'build_world_snapshot',
  'query_cognition',
  'info_release_map_read',
  'feedback_ledger_read',
  'memory_query',
  'emotion_curve_read',
  'growth_curve_read',
  'pacing_curve_read',
  'craft_terms_read',
  'decon_canon_read',
  'diagnose_impacts',
  'atlas_capabilities',
  'atlas_read',
  'atlas_scene_readback',
  'atlas_route',
  'atlas_check',
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
]);
const BOUNDED_CHAPTER_SOURCE_TOOLS = new Set([
  'chapter_read',
  'chapter_list',
  'scene_graph_read',
  'outline_read',
]);
// Registered logical source reads on the writer's actual readonly tool face.
// Qualified only inside bounded chapter scope without authorPlans/planPreview/includePlans.
export const ARCHIVE_UNQUALIFIED_SOURCE_TOOLS = new Set([
  'chapter_read',
  'chapter_list',
  'scene_graph_read',
  'outline_read',
]);
function parseArchiveParamsRecord(params: unknown): Record<string, unknown> | undefined {
  let candidate = params;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return undefined;
    }
  }
  return candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    ? (candidate as Record<string, unknown>)
    : undefined;
}

export function isArchiveProofExpectedForFacade(toolId: string, params?: unknown): boolean {
  if (!UNIFIED_FACADE_TOOLS.has(toolId)) return false;
  const parsed = parseArchiveParamsRecord(params);
  if (parsed === undefined && params !== undefined) return true;
  const rawMode = typeof parsed?.mode === 'string' ? parsed.mode : undefined;
  switch (toolId) {
    case 'recall_story': {
      const mode = rawMode ?? 'search';
      return mode !== 'memory';
    }
    case 'read_chapters': {
      const mode = rawMode ?? 'full_text';
      return mode !== 'list' && mode !== 'full_text';
    }
    case 'inspect_world': {
      const mode = rawMode ?? 'bundle';
      return (
        mode !== 'snapshot' &&
        mode !== 'refs' &&
        mode !== 'cognition' &&
        mode !== 'info_release' &&
        mode !== 'impacts'
      );
    }
    case 'inspect_plot': {
      const mode = rawMode ?? 'scene_graph';
      return (
        mode !== 'outline' &&
        mode !== 'scene_graph' &&
        mode !== 'emotion_curve' &&
        mode !== 'growth_curve' &&
        mode !== 'pacing_curve' &&
        mode !== 'feedback_ledger'
      );
    }
    case 'inspect_atlas': {
      const mode = rawMode ?? 'scene_readback';
      return !(
        mode === 'capabilities' ||
        mode === 'read' ||
        mode === 'scene_readback' ||
        mode === 'route' ||
        mode === 'check'
      );
    }
    case 'search_craft': {
      const mode = rawMode ?? 'all';
      return mode !== 'terms' && mode !== 'canon';
    }
    default:
      return true;
  }
}

export function isUnprovedResearchArchiveTool(toolId: string, params?: unknown): boolean {
  if (['query_craft', 'query_chapter_summary', 'query_arc_summary'].includes(toolId)) return true;
  const parsed = parseArchiveParamsRecord(params);
  const mode = typeof parsed?.mode === 'string' ? parsed.mode : undefined;
  if (toolId === 'search_craft') {
    return mode === undefined || mode === 'all' || mode === 'craft';
  }
  if (toolId === 'read_chapters') {
    return mode === 'summaries';
  }
  if (toolId === 'inspect_plot') {
    return (
      mode === 'arc' ||
      mode === 'arcs' ||
      mode === 'arc_summary' ||
      mode === 'promise' ||
      mode === 'bundle'
    );
  }
  return false;
}

export function isUnqualifiedArchiveSourceCall(
  toolId: string,
  params?: unknown,
  readContext?: { h?: { kind?: string } },
): boolean {
  const parsed = parseArchiveParamsRecord(params);
  const hasPlan = (rec?: Record<string, unknown>) =>
    rec?.authorPlans === true || rec?.planPreview !== undefined;
  if (toolId === 'scene_graph_read' && hasPlan(parsed)) return true;
  if (toolId === 'inspect_plot') {
    if (hasPlan(parsed) || hasPlan(parseArchiveParamsRecord(parsed?.params))) return true;
    const mode = typeof parsed?.mode === 'string' ? parsed.mode : 'scene_graph';
    return (
      (mode === 'scene_graph' || mode === 'outline' || mode === 'bundle') &&
      readContext?.h?.kind !== 'chapter-bounded'
    );
  }
  if (toolId === 'read_chapters') {
    const mode = typeof parsed?.mode === 'string' ? parsed.mode : 'full_text';
    return mode !== 'summaries' && readContext?.h?.kind !== 'chapter-bounded';
  }
  if (
    (toolId.startsWith('atlas_') || toolId === 'inspect_atlas') &&
    parsed?.view &&
    typeof parsed.view === 'object' &&
    !Array.isArray(parsed.view) &&
    (parsed.view as Record<string, unknown>).includePlans === true
  ) {
    return true;
  }
  if (!ARCHIVE_UNQUALIFIED_SOURCE_TOOLS.has(toolId)) return false;
  if (readContext?.h?.kind === 'chapter-bounded' && BOUNDED_CHAPTER_SOURCE_TOOLS.has(toolId))
    return false;
  return true;
}
const adaptedResults = new WeakMap<
  object,
  { toolId: string; params: string; source: ToolResult; sourceHash: string; resultHash: string }
>();
const resultHash = (value: unknown) => archiveReadHash(value);
function sameReadPayload(
  source: Pick<ToolResult, 'output' | 'metadata'>,
  result: Pick<ToolResult, 'output' | 'metadata'>,
): boolean {
  if (source.output !== result.output) return false;
  const metadata = { ...result.metadata };
  if (source.metadata?.nativeLeafDisposition === undefined) {
    if (
      metadata.nativeLeafDisposition !== undefined &&
      archiveReadHash(metadata.nativeLeafDisposition) !==
        archiveReadHash({ status: 'failed-no-effect' })
    )
      return false;
    delete metadata.nativeLeafDisposition;
  }
  return archiveReadHash(source.metadata ?? {}) === archiveReadHash(metadata);
}
/** An adaptation edge is no producer proof. Main must still find the original
 * object in its own capture-local producer map and run its actual source guard. */
export function linkResearchArchiveDispatchResult(
  toolId: string,
  params: unknown,
  source: ToolResult,
  result: {
    output: string;
    metadata?: Record<string, unknown>;
    isError?: boolean;
    terminal?: boolean;
  },
): void {
  if (!sameReadPayload(source, result) || result.isError === true || result.terminal === true)
    return;
  adaptedResults.set(result, {
    toolId,
    params: archiveReadHash(params),
    source,
    sourceHash: resultHash(source),
    resultHash: resultHash(result),
  });
}
export function researchArchiveDispatchSource(
  toolId: string,
  params: unknown,
  result: object,
): ToolResult | undefined {
  const edge = adaptedResults.get(result);
  if (!edge) return undefined;
  if (
    edge.toolId === toolId &&
    edge.params === archiveReadHash(params) &&
    edge.sourceHash === resultHash(edge.source) &&
    edge.resultHash === resultHash(result)
  )
    return edge.source;
  return unavailable();
}
const unavailable = (): never => {
  throw new Error('research-archive-dependency-closure-unavailable');
};
const phaseAttempt = new AsyncLocalStorage<PiNativeResearchPhaseAttempt>();
export const currentResearchArchiveAttempt = () => phaseAttempt.getStore();
export const runResearchArchiveAttempt = <T>(
  attempt: PiNativeResearchPhaseAttempt,
  execute: () => Promise<T>,
): Promise<T> =>
  phaseAttempt.run(
    Object.freeze({
      ...attempt,
      ...(attempt.missingSpecs
        ? {
            missingSpecs: Object.freeze([
              ...attempt.missingSpecs,
            ]) as PiNativeResearchPhaseAttempt['missingSpecs'],
          }
        : {}),
    }),
    execute,
  );

export type ResearchArchivePhase = 'research' | 'verification';
export interface ResearchArchiveProducedRead {
  dependency: ResearchArchiveDependency;
  /** The actual final returned object, including its locator metadata. */
  result: ToolResult;
  assertCurrent: () => void;
}
export type ResearchArchiveDomainCompletion = {
  phase: ResearchArchivePhase;
  input: unknown;
  output: ResearchBrief | WriterVerificationOutcome;
  reads: readonly ResearchArchiveProducedRead[];
  preparedAmmo?: { input: unknown; result: VerifierAmmo };
  assertCurrent: () => void;
};

const responseHash = (result: Pick<ToolResult, 'output' | 'metadata'>) =>
  archiveReadHash({ output: result.output, metadata: result.metadata ?? {} });

/** Lives only in the existing native chapter operation. Persisted locators and
 * hashes never create a producer guard or a current reading grant. */
export function createResearchArchiveDependencyCapture(readContext?: { h?: { kind?: string } }) {
  let active = false,
    incomplete = false;
  let generation = 0;
  let phase: { kind: ResearchArchivePhase; input: unknown } | undefined;
  let ammo: { input: unknown; result?: VerifierAmmo } | undefined;
  const pending = new Set<object>();
  const completions = new Map<ResearchArchivePhase, ResearchArchiveDomainCompletion>();
  const reads = new Map<string, ResearchArchiveProducedRead & { responseSha256: string }>();
  const facadeReads = new Map<string, ResearchArchiveProducedRead & { responseSha256: string }>();
  const expected = new Map<string, number>(),
    delivered = new Map<string, number>();
  const key = (read: ResearchArchiveDependency) => archiveReadHash([read.toolId, read.params]);
  const findProducedLeafRead = (proof: { toolId: string }) => {
    const targetHash = archiveReadHash(proof);
    for (const produced of reads.values()) {
      if (
        produced.dependency.toolId === proof.toolId &&
        archiveReadHash(produced.dependency.proof) === targetHash
      ) {
        return produced;
      }
    }
    return undefined;
  };
  return {
    begin() {
      active = true;
      incomplete = false;
      generation++;
      phase = undefined;
      ammo = undefined;
      pending.clear();
      completions.clear();
      reads.clear();
      facadeReads.clear();
      expected.clear();
      delivered.clear();
    },
    get active() {
      return active;
    },
    beginPhase(kind: ResearchArchivePhase, input: unknown) {
      if (!active) return;
      if (phase || pending.size) incomplete = true;
      phase = { kind, input: structuredClone(input) };
      ammo = undefined;
      completions.delete(kind);
      if (kind === 'research') completions.delete('verification');
    },
    beginPreparedAmmo(input: unknown) {
      if (!active) return undefined;
      const currentGeneration = generation;
      const currentPhase = phase;
      if (currentPhase?.kind !== 'verification' || ammo) incomplete = true;
      const prepared = {
        input: structuredClone(input),
        result: undefined as VerifierAmmo | undefined,
      };
      ammo = prepared;
      return (result: VerifierAmmo) => {
        if (
          generation !== currentGeneration ||
          phase !== currentPhase ||
          ammo !== prepared ||
          prepared.result
        )
          return unavailable();
        prepared.result = result;
      };
    },
    beginPreparedRead(toolId: string, params: Record<string, unknown>) {
      if (!active) return undefined;
      const currentGeneration = generation;
      const currentPhase = phase;
      const token = {};
      const actualParams = structuredClone(params);
      if (!ARCHIVE_QUERY_TOOLS.has(toolId)) incomplete = true;
      pending.add(token);
      this.observe(toolId);
      return (result: ToolResult) => {
        if (generation !== currentGeneration || phase !== currentPhase || !pending.delete(token))
          return unavailable();
        this.result(toolId, actualParams, result);
      };
    },
    completePhase(output: ResearchBrief | WriterVerificationOutcome) {
      if (!active || !phase) return;
      const completed = phase;
      phase = undefined;
      const produced = [...reads.values()];
      const producedFacades = [...facadeReads.values()];
      const prepared = ammo;
      const closedOutput = structuredClone(output);
      const outputSha256 = archiveReadHash(output);
      const ammoSha256 = prepared?.result ? archiveReadHash(prepared.result) : undefined;
      const complete =
        !incomplete &&
        !pending.size &&
        [...expected].every(([tool, count]) => (delivered.get(tool) ?? 0) >= count) &&
        (completed.kind === 'research' || prepared?.result !== undefined);
      const assertCurrent = () => {
        if (
          !complete ||
          archiveReadHash(output) !== outputSha256 ||
          archiveReadHash(closedOutput) !== outputSha256 ||
          (prepared?.result && archiveReadHash(prepared.result) !== ammoSha256)
        )
          return unavailable();
        for (const read of produced) {
          read.assertCurrent();
          if (responseHash(read.result) !== read.responseSha256) return unavailable();
        }
        for (const read of producedFacades) {
          read.assertCurrent();
          if (responseHash(read.result) !== read.responseSha256) return unavailable();
        }
      };
      completions.set(completed.kind, {
        phase: completed.kind,
        input: completed.input,
        output: closedOutput,
        reads: produced,
        ...(prepared?.result
          ? { preparedAmmo: { input: prepared.input, result: prepared.result } }
          : {}),
        assertCurrent,
      });
    },
    domainCompletion(kind: ResearchArchivePhase) {
      const completion = completions.get(kind);
      completion?.assertCurrent();
      return completion;
    },
    unqualifiedInput() {
      if (active) incomplete = true;
    },
    observe(toolId: string, params?: unknown) {
      if (active && isUnqualifiedArchiveSourceCall(toolId, params, readContext)) incomplete = true;
      if (!active) return;
      if (
        ARCHIVE_QUERY_TOOLS.has(toolId) ||
        (UNIFIED_FACADE_TOOLS.has(toolId) && isArchiveProofExpectedForFacade(toolId, params))
      ) {
        expected.set(toolId, (expected.get(toolId) ?? 0) + 1);
      }
    },
    produce(raw: ResearchArchiveDependency, assertCurrent: () => void, response: ToolResult) {
      if (!active) return;
      const dependency = researchArchiveDependencySchema.parse(raw);
      if (ARCHIVE_QUERY_TOOLS.has(dependency.toolId)) {
        if (
          dependency.proof.toolId !== dependency.toolId ||
          archiveReadHash(dependency.params) !== dependency.proof.paramsSha256
        )
          return unavailable();
        assertCurrent();
        const id = key(dependency),
          previous = reads.get(id);
        if (previous && archiveReadHash(previous.dependency) !== archiveReadHash(dependency))
          incomplete = true;
        reads.set(id, {
          dependency: structuredClone(dependency),
          assertCurrent,
          result: response,
          responseSha256: responseHash(response),
        });
        return;
      }
      if (
        !UNIFIED_FACADE_TOOLS.has(dependency.toolId) ||
        !isArchiveProofExpectedForFacade(dependency.toolId, dependency.params) ||
        dependency.proof.toolId !== dependency.toolId ||
        dependency.proof.recipe !== FACADE_COMPOSITE_ARCHIVE_RECIPE ||
        archiveReadHash(dependency.params) !== dependency.proof.paramsSha256 ||
        archiveReadHash(response.output) !== dependency.proof.responseSha256
      ) {
        return unavailable();
      }
      const delegatedRaw = response.metadata?.delegatedArchiveProofs;
      let subProofs: Array<ReturnType<typeof researchArchiveReadProofSchema.parse>> = [];
      if (Array.isArray(delegatedRaw)) {
        try {
          subProofs = delegatedRaw.map((entry) => researchArchiveReadProofSchema.parse(entry));
        } catch {
          return unavailable();
        }
      } else {
        const allProduced = [...reads.values()].map((r) => r.dependency.proof);
        const single = allProduced.find(
          (p) => archiveReadHash([p]) === dependency.proof.basisSha256,
        );
        if (single) subProofs = [single];
        else if (
          allProduced.length > 0 &&
          archiveReadHash(allProduced) === dependency.proof.basisSha256
        )
          subProofs = allProduced;
      }
      if (
        subProofs.length === 0 ||
        archiveReadHash(subProofs) !== dependency.proof.basisSha256 ||
        subProofs.some((proof) => {
          if (!ARCHIVE_QUERY_TOOLS.has(proof.toolId)) return true;
          const produced = findProducedLeafRead(proof);
          return !produced || responseHash(produced.result) !== produced.responseSha256;
        })
      ) {
        return unavailable();
      }
      assertCurrent();
      const id = key(dependency),
        previous = facadeReads.get(id);
      if (previous && archiveReadHash(previous.dependency) !== archiveReadHash(dependency))
        incomplete = true;
      facadeReads.set(id, {
        dependency: structuredClone(dependency),
        assertCurrent,
        result: response,
        responseSha256: responseHash(response),
      });
    },
    result(toolId: string, params: unknown, result: Pick<ToolResult, 'output' | 'metadata'>) {
      if (!active) return;
      if (ARCHIVE_QUERY_TOOLS.has(toolId)) {
        try {
          const proof = researchArchiveReadProofSchema.parse(result.metadata?.researchArchiveRead);
          const read = researchArchiveDependencySchema.parse({ toolId, params, proof });
          const actual = reads.get(key(read));
          if (
            !actual ||
            archiveReadHash(actual.dependency) !== archiveReadHash(read) ||
            proof.responseSha256 !== archiveReadHash(result.output)
          ) {
            incomplete = true;
            return;
          }
          if (!sameReadPayload(actual.result, result)) {
            incomplete = true;
            return;
          }
          delivered.set(toolId, (delivered.get(toolId) ?? 0) + 1);
        } catch {
          incomplete = true;
        }
        return;
      }
      if (!UNIFIED_FACADE_TOOLS.has(toolId)) return;
      if (isUnqualifiedArchiveSourceCall(toolId, params, readContext)) {
        incomplete = true;
        return;
      }
      const meta = result.metadata;
      const outerProofRaw = meta?.researchArchiveRead;
      const delegatedProofsRaw = meta?.delegatedArchiveProofs;
      const hasOuterProof = outerProofRaw !== undefined;
      const hasDelegatedProofs = Array.isArray(delegatedProofsRaw) && delegatedProofsRaw.length > 0;
      const expectProof = isArchiveProofExpectedForFacade(toolId, params);
      if (!expectProof && !hasOuterProof && !hasDelegatedProofs) return;
      try {
        if (meta?.ok === false || result.output.startsWith('Error:')) {
          incomplete = true;
          return;
        }
        const isComposite =
          hasOuterProof &&
          typeof outerProofRaw === 'object' &&
          outerProofRaw !== null &&
          (outerProofRaw as Record<string, unknown>).recipe === FACADE_COMPOSITE_ARCHIVE_RECIPE;
        const outerProof = hasOuterProof
          ? researchArchiveReadProofSchema.parse(outerProofRaw)
          : undefined;
        if (isComposite && outerProof) {
          if (
            outerProof.toolId !== toolId ||
            outerProof.paramsSha256 !== archiveReadHash(params) ||
            outerProof.responseSha256 !== archiveReadHash(result.output)
          ) {
            incomplete = true;
            return;
          }
          const producedFacade = facadeReads.get(
            key(researchArchiveDependencySchema.parse({ toolId, params, proof: outerProof })),
          );
          if (
            producedFacade &&
            (archiveReadHash(producedFacade.dependency.proof) !== archiveReadHash(outerProof) ||
              !sameReadPayload(producedFacade.result, result))
          ) {
            incomplete = true;
            return;
          }
        }
        let leafProofs: Array<ReturnType<typeof researchArchiveReadProofSchema.parse>> = [];
        if (Array.isArray(delegatedProofsRaw)) {
          leafProofs = delegatedProofsRaw.map((entry) =>
            researchArchiveReadProofSchema.parse(entry),
          );
        } else if (outerProof && !isComposite) {
          leafProofs = [outerProof];
        } else if (
          meta?.researchArchiveReads &&
          typeof meta.researchArchiveReads === 'object' &&
          !Array.isArray(meta.researchArchiveReads)
        ) {
          leafProofs = Object.values(meta.researchArchiveReads).map((entry) =>
            researchArchiveReadProofSchema.parse(entry),
          );
        } else if (isComposite && outerProof) {
          const allProduced = [...reads.values()].map((r) => r.dependency.proof);
          const singleMatch = allProduced.find(
            (p) => archiveReadHash([p]) === outerProof.basisSha256,
          );
          if (singleMatch) leafProofs = [singleMatch];
          else if (
            allProduced.length > 0 &&
            archiveReadHash(allProduced) === outerProof.basisSha256
          )
            leafProofs = allProduced;
        }
        if (leafProofs.length === 0) {
          incomplete = true;
          return;
        }
        if (isComposite && outerProof && outerProof.basisSha256 !== archiveReadHash(leafProofs)) {
          incomplete = true;
          return;
        }
        if (Array.isArray(meta?.delegatedToolIds)) {
          const expectedSub = new Map<string, number>();
          for (const rawId of meta.delegatedToolIds) {
            const id = String(rawId);
            if (ARCHIVE_QUERY_TOOLS.has(id)) expectedSub.set(id, (expectedSub.get(id) ?? 0) + 1);
          }
          const actualSub = new Map<string, number>();
          for (const proof of leafProofs)
            actualSub.set(proof.toolId, (actualSub.get(proof.toolId) ?? 0) + 1);
          for (const [id, count] of expectedSub) {
            if ((actualSub.get(id) ?? 0) < count) {
              incomplete = true;
              return;
            }
          }
        }
        for (const leafProof of leafProofs) {
          if (!ARCHIVE_QUERY_TOOLS.has(leafProof.toolId)) {
            incomplete = true;
            return;
          }
          const produced = findProducedLeafRead(leafProof);
          if (!produced || responseHash(produced.result) !== produced.responseSha256) {
            incomplete = true;
            return;
          }
          if (!isComposite && hasOuterProof) {
            if (
              typeof meta?.delegatedToolId === 'string' &&
              meta.delegatedToolId !== leafProof.toolId
            ) {
              incomplete = true;
              return;
            }
            if (
              leafProof.responseSha256 !== archiveReadHash(result.output) ||
              produced.result.output !== result.output
            ) {
              incomplete = true;
              return;
            }
          }
        }
        delivered.set(toolId, (delivered.get(toolId) ?? 0) + 1);
      } catch {
        incomplete = true;
      }
    },
    record(messages: readonly SessionMessage[]) {
      if (!active) return;
      for (const message of messages)
        for (const call of message.role === 'assistant' ? (message.toolCalls ?? []) : []) {
          let parsedArgs: unknown;
          let argsValid = true;
          try {
            parsedArgs = JSON.parse(call.arguments);
          } catch {
            parsedArgs = undefined;
            argsValid = false;
          }
          if (isUnqualifiedArchiveSourceCall(call.name, parsedArgs, readContext)) {
            incomplete = true;
            continue;
          }
          const isDirectArchive = ARCHIVE_QUERY_TOOLS.has(call.name);
          const isFacade = UNIFIED_FACADE_TOOLS.has(call.name);
          if (!isDirectArchive && !isFacade) continue;
          if (!argsValid) {
            incomplete = true;
            continue;
          }
          const results = messages
            .flatMap((m) => (m.role === 'tool' ? (m.toolResults ?? []) : []))
            .filter((r) => r.toolCallId === call.id && r.toolName === call.name);
          if (isDirectArchive) {
            if (results.length !== 1) {
              incomplete = true;
              continue;
            }
            this.result(call.name, parsedArgs, results[0]!);
            continue;
          }
          const expectFacadeProof = isArchiveProofExpectedForFacade(call.name, parsedArgs);
          if (expectFacadeProof && results.length !== 1) {
            incomplete = true;
            continue;
          }
          if (results.length === 1) {
            this.result(call.name, parsedArgs, results[0]!);
          } else if (results.length > 1) {
            incomplete = true;
          }
        }
    },
    assertCurrent() {
      if (incomplete) return unavailable();
      for (const read of reads.values()) {
        read.assertCurrent();
        if (responseHash(read.result) !== read.responseSha256) return unavailable();
      }
      for (const read of facadeReads.values()) {
        read.assertCurrent();
        if (responseHash(read.result) !== read.responseSha256) return unavailable();
      }
    },
    snapshot() {
      if (
        incomplete ||
        pending.size ||
        [...expected].some(([tool, count]) => (delivered.get(tool) ?? 0) < count)
      )
        return unavailable();
      this.assertCurrent();
      return [...reads.values()].map((read) => structuredClone(read.dependency));
    },
  };
}
